import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { NGINX_CONF_D, NGINX_SNIPPETS } from './paths.js';
import { docker, PROXY_CONTAINER } from './dockerctl.js';
import { htpasswdLine } from './auth.js';
import { ensureCert } from './origin-cert.js';
import { ports } from './kaspad-args.js';
import { APPS, KACHAT_TESTNET_PUBLISH, KACHAT_NAMES_PUBLISH, KACHAT_NAMES_TESTNET_PUBLISH, NAMES_ROUTES } from './apps.js';

/** How a published app kind is served: its hostname, port, routes, blocks, CORS. */
const OWN_PUBLISH = {
    'kachat-testnet': KACHAT_TESTNET_PUBLISH,
    'kachat-names': KACHAT_NAMES_PUBLISH,
    'kachat-names-testnet': KACHAT_NAMES_TESTNET_PUBLISH,
};
const publishOf = (kind) => OWN_PUBLISH[kind] ?? APPS[kind]?.publish;
/** The Usernames server that takes the names paths on each indexer's name. */
const NAMES_FOR_INDEXER = { kachat: KACHAT_NAMES_PUBLISH, 'kachat-testnet': KACHAT_NAMES_TESTNET_PUBLISH };
import { DASHBOARD_PORT } from './bridge.js';
import { readEnvFile, updateEnvFile, writeFileAtomic } from './store.js';

const DOMAIN_RE = /^(?!-)[A-Za-z0-9-]{1,63}(?<!-)(\.(?!-)[A-Za-z0-9-]{1,63}(?<!-))*$/;
// A path is a location prefix, so it has to be safe to paste into the nginx
// grammar and into a rewrite. No spaces, no traversal, no regex metacharacters.
const PATH_RE = /^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*)?$/;

/** '/', '/borsh', '/borsh/' and 'borsh' all mean the same location. */
export function normalizePath(value) {
    const raw = String(value ?? '/').trim();
    if (!raw || raw === '/') return '/';
    const withSlash = raw.startsWith('/') ? raw : `/${raw}`;
    return withSlash.replace(/\/+$/, '') || '/';
}

/**
 * PATH_RE allows dots, because a path like /v1.2 is legitimate, which means it
 * also allows `..`. A traversal segment in a location prefix is not an nginx
 * escape on its own, but it is never what someone meant, and letting it through
 * puts a `..` into a rewrite regex. Rejected separately rather than by making
 * the character class hostile to ordinary names.
 */
const hasTraversal = (path) => path.split('/').some((segment) => segment === '..' || segment === '.');
const ID_RE = /^[a-f0-9]{12}$/;

export const newId = () => crypto.randomBytes(6).toString('hex');

export const TARGET_KINDS = {
    borsh: { label: 'Kaspad wRPC Borsh', websocket: true, grpc: false },
    json: { label: 'Kaspad wRPC JSON', websocket: true, grpc: false },
    grpc: { label: 'Kaspad gRPC (experimental)', websocket: false, grpc: true },
    manager: { label: 'This control panel', websocket: false, grpc: false, httpsOnly: true },
    bridge: { label: 'Stratum bridge dashboard', websocket: false, grpc: false },
    kachat: { label: 'K-Digital-Freedom-Indexer API', websocket: true, grpc: false },
    'kachat-testnet': { label: 'K-Digital-Freedom-Indexer API (testnet-10)', websocket: true, grpc: false },
    'kachat-names': { label: 'Usernames API', websocket: false, grpc: false },
    'kachat-names-testnet': { label: 'Usernames API (testnet-10)', websocket: false, grpc: false },
    desktop: { label: 'K-Desktop', websocket: true, grpc: false },
    custom: { label: 'Custom host:port', websocket: false, grpc: false },
};
// httpsOnly: a sign-in page. Reached as http://, its password and cookie would cross from
// Cloudflare's edge to the visitor in clear text, so it redirects to https and sends HSTS
// (httpsBlock). Left off the APIs: a wallet or script given ws:// or http:// follows no
// redirect, and would simply stop working.


/**
 * Checks a bare domain name, for the places that hold one without a proxy host
 * around it. Returns the normalised name so callers store the same form the
 * validator accepted rather than whatever case it was typed in.
 */
export function validateDomainName(name) {
    const domain = String(name || '').trim().toLowerCase();
    if (!domain) return { domain, error: 'Domain is required.' };
    if (domain.length > 253 || !DOMAIN_RE.test(domain)) return { domain, error: `"${domain}" is not a valid domain name.` };
    return { domain, error: null };
}

/** No rate limit: what the form and the defaults store for "none". */
const rateLimitOff = (value) => value === null || value === undefined || value === '' || value === 0 || value === false;
const MAX_RATE_LIMIT = 100_000;

/**
 * The rate limit to render, as a whole number of requests a second, or null for none.
 * Rendering goes through this too, so a value saved before validation checked it (2.5,
 * -1, "abc") is left out of the file instead of making nginx refuse it.
 */
export function rateLimitOf(proxy) {
    const raw = proxy?.rateLimit;
    if (rateLimitOff(raw) || !['number', 'string'].includes(typeof raw)) return null;
    const n = typeof raw === 'string' ? (/^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN) : raw;
    return Number.isInteger(n) && n >= 1 && n <= MAX_RATE_LIMIT ? n : null;
}

// Target kinds that never share a name with anything, by the label used in errors.
const OWN_NAME = { grpc: 'Kaspad gRPC', manager: 'This control panel' };

// The group nginx's workers run as in nginx:alpine (user nginx, 101:101).
const NGINX_GID = 101;

/** An allow entry nginx takes: an IPv4 or IPv6 address, with a prefix that fits it. */
function allowEntryOk(entry) {
    const [addr, prefix, extra] = String(entry).trim().split('/');
    if (extra !== undefined) return false;
    const family = net.isIP(addr);
    if (!family) return false;
    if (prefix === undefined) return true;
    if (!/^\d{1,3}$/.test(prefix)) return false;
    return Number(prefix) <= (family === 4 ? 32 : 128);
}

/** Throws on anything that would let a value escape into the nginx grammar. */
export function validateProxy(proxy, { existing = [], panelHasPassword = true, names = null } = {}) {
    const errors = [];
    const domain = String(proxy.domain || '').trim().toLowerCase();
    // What is checked is what gets saved and rendered: a value checked trimmed but written as
    // sent (a host of "lan-box ") produced a file nginx refused, and every name went down.
    proxy.domain = domain;
    if (proxy.target?.kind === 'custom') proxy.target.host = String(proxy.target.host || '').trim();
    if (Array.isArray(proxy.allowlist)) proxy.allowlist = proxy.allowlist.map((e) => String(e).trim()).filter(Boolean);

    // Publishing the panel is the one way to undo the "it is only on loopback"
    // assumption that lets it run without a password. nginx reaches the manager
    // over the internal network no matter what the panel is bound to, so this
    // has to be caught here rather than by the port binding.
    if (proxy.target?.kind === 'manager' && !panelHasPassword && !proxy.auth?.enabled) {
        errors.push(
            'This panel has no admin password, so it cannot be put on a domain. ' +
                'Set one under Global settings, or tick "Require a username and password" for this host.',
        );
    }

    if (!domain) errors.push('Domain is required.');
    else if (domain.length > 253 || !DOMAIN_RE.test(domain)) errors.push(`"${domain}" is not a valid domain name.`);
    // Only a name on the tunnel ever reaches this proxy, so a host for any other
    // name would be configured and never answer.
    else if (names && !names.includes(domain)) {
        errors.push(`${domain} is not one of your names. Add it from a service's Set up first, under Tunnel & domains.`);
    }
    // A domain can carry several services now, each on its own path, so what
    // has to be unique is the pair. Two things answering the same URL is the
    // only arrangement nginx cannot resolve.
    const path = normalizePath(proxy.path);
    if (!PATH_RE.test(path) || hasTraversal(path)) {
        errors.push(`"${proxy.path}" is not a valid path. Use something like /borsh.`);
    }
    else if (existing.some((p) => p.id !== proxy.id && p.domain === domain && normalizePath(p.path) === path)) {
        const clash = existing.find((p) => p.id !== proxy.id && p.domain === domain && normalizePath(p.path) === path);
        errors.push(
            path === '/'
                ? `${domain} already serves ${TARGET_KINDS[clash.target?.kind]?.label ?? 'something'} at its root. Give this one a path of its own.`
                : `${domain}${path} is already taken by ${TARGET_KINDS[clash.target?.kind]?.label ?? 'another host'}.`,
        );
    }

    if (!TARGET_KINDS[proxy.target?.kind]) errors.push('Unknown target type.');
    // Two kinds need a name to themselves. gRPC is served on a listener of its own
    // (GRPC_PORT), and the tunnel route for its name points there rather than at
    // TUNNEL_PORT. The panel holds the keys to the Docker daemon: anything else on its
    // name shares its origin, so a script injected there (a chat client showing
    // strangers' messages, a LAN page) could call /api with the panel's cookie.
    if (domain && !errors.length) {
        const sameName = existing.filter((p) => p.id !== proxy.id && p.domain === domain);
        const loner = OWN_NAME[proxy.target?.kind];
        const holder = sameName.find((p) => OWN_NAME[p.target?.kind]);
        if (loner && path !== '/') errors.push(`${loner} has to be at the root of its name.`);
        if (loner && sameName.length) {
            errors.push(`${loner} needs a name of its own, and ${domain} already serves something else.`);
        } else if (holder) {
            errors.push(`${domain} carries ${OWN_NAME[holder.target.kind]}, which needs the name to itself. Use another name.`);
        }
    }

    if (proxy.target?.kind === 'custom') {
        const host = String(proxy.target.host || '').trim();
        if (!host || !/^[A-Za-z0-9._-]{1,253}$/.test(host)) errors.push('Custom target host is invalid.');
        // Inside the proxy's container, localhost is nginx itself.
        else if (['localhost', '127.0.0.1', '::1'].includes(host.toLowerCase())) {
            errors.push("Use the machine's network address, like 192.168.1.20, not localhost. The proxy runs in its own container, where localhost is the proxy.");
        }
        const port = Number(proxy.target.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push('Custom target port must be 1-65535.');
        if (!['http', 'https'].includes(proxy.target.scheme || 'http')) errors.push('Custom scheme must be http or https.');
    }

    // The gRPC listener has no place for either (renderGrpcDomain): a password would be
    // accepted here and then published without one. gRPC clients cannot answer a browser's
    // basic-auth prompt anyway, so it is refused rather than rendered.
    if (proxy.target?.kind === 'grpc') {
        if (proxy.auth?.enabled) {
            errors.push('Kaspad gRPC cannot ask for a username and password: gRPC apps have no way to send one. Untick it, and use an IP allowlist to limit who can connect.');
        }
        if (String(proxy.customSnippet ?? '').trim()) errors.push('Kaspad gRPC does not take a custom nginx snippet.');
    }

    // Off is null, '' or 0 (what the form sends for an empty box). Anything else has to be a
    // whole number of requests a second: nginx refuses `rate=2.5r/s`, and a file it refuses
    // takes every public name down with it on the next proxy start.
    if (!rateLimitOff(proxy.rateLimit) && rateLimitOf(proxy) === null) {
        errors.push(`Rate limit must be a whole number of requests per second, from 1 to ${MAX_RATE_LIMIT}, or empty for none.`);
    }

    if (proxy.auth?.enabled) {
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(String(proxy.auth.user || ''))) errors.push('Basic-auth user is invalid.');
        const hasStored = Boolean(proxy.auth.htpasswd);
        if (!hasStored && String(proxy.auth.password || '').length < 6) {
            errors.push('Basic-auth password must be at least 6 characters.');
        }
    }

    for (const entry of proxy.allowlist ?? []) {
        if (!allowEntryOk(entry)) errors.push(`"${entry}" is not a valid IP or CIDR.`);
    }

    if (proxy.id && !ID_RE.test(proxy.id)) errors.push('Invalid proxy id.');

    return errors;
}

/** Resolves a proxy target to the upstream nginx should talk to. */
export function upstreamFor(proxy, nodeConfig) {
    const p = ports(nodeConfig);
    switch (proxy.target.kind) {
        case 'borsh':
            return { scheme: 'http', host: 'kaspad', port: p.borsh, websocket: true, grpc: false };
        case 'json':
            return { scheme: 'http', host: 'kaspad', port: p.json, websocket: true, grpc: false };
        case 'grpc':
            return { scheme: 'grpc', host: 'kaspad', port: p.grpc, websocket: false, grpc: true };
        case 'manager':
            return { scheme: 'http', host: 'manager', port: 8080, websocket: true, grpc: false };
        // The optional apps, each reached by the hostname compose gives it on
        // the internal network, so proxying one never depends on its port being
        // published to the host as well.
        case 'bridge':
            return { scheme: 'http', host: 'bridge', port: DASHBOARD_PORT, websocket: false, grpc: false };
        case 'kachat':
        case 'kachat-testnet':
        case 'kachat-names':
        case 'kachat-names-testnet':
        case 'desktop': {
            const publish = publishOf(proxy.target.kind);
            return {
                scheme: 'http',
                host: publish.hostname,
                port: publish.port,
                websocket: publish.websocket,
                grpc: false,
                maxBodySize: publish.maxBodySize ?? null,
            };
        }
        default:
            return {
                scheme: proxy.target.scheme || 'http',
                host: String(proxy.target.host ?? '').trim(),
                port: Number(proxy.target.port),
                websocket: Boolean(proxy.websocket),
                grpc: false,
            };
    }
}


// ------------------------------------------------------------- rendering ----

// Docker's embedded DNS, which every container on a user-defined network can
// reach. It is what resolves the upstream variables above, per request.
const RESOLVER = ['    resolver 127.0.0.11 valid=10s ipv6=off;', '    resolver_timeout 5s;'];

/**
 * The one port nginx listens on: where Cloudflare Tunnel traffic arrives
 * (lib/cloudflare.js).
 *
 * Plain HTTP and never published to the host, so the only things that can
 * reach it are containers on the stack's own network, cloudflared among them.
 * That is what makes CF-Connecting-IP safe to believe here: only cloudflared
 * sends it, and it carries the visitor's real address. Without it every request
 * would come from cloudflared, and the indexer, which rate-limits per address,
 * would put every visitor in one bucket. HTTPS is Cloudflare's, at its edge.
 */
export const TUNNEL_PORT = 8081;

/**
 * Whose CF-Connecting-IP nginx believes: an include in every tunnel and gRPC server block,
 * kept apart from them so it can follow the containers without rewriting every vhost.
 *
 * Every container on the stack network can reach the proxy, so believing the header from
 * anyone let any app pose as any number of visitors to the sign-in throttle (audit X6). The
 * proxy and cloudflared now share a network of their own (docker-compose.yml, tunnel), and
 * cloudflared reaches the proxy over it, so the header is believed from that subnet only.
 *
 * A proxy or connector created before that network existed is not on it, and cloudflared then
 * reaches the proxy over the stack network like everything else. Believing only the tunnel
 * subnet then would put every visitor behind cloudflared's one address (one throttle bucket,
 * and allowlists refusing everybody), so until both are on it the old trust-everyone rule stays.
 * syncTunnelTrust decides, from what Docker says, whenever nginx reloads and once a minute.
 */
const TRUST_SNIPPET = 'tunnel-trust.conf';
const TRUST_FILE = path.join(NGINX_SNIPPETS, TRUST_SNIPPET);
const TUNNEL_NETWORK = 'kaspa-node-tunnel';
const CLOUDFLARED_CONTAINER = 'kaspa-node-cloudflared';
// The defaults docker-compose.yml uses when .env sets neither.
const DEFAULT_TUNNEL_SUBNET = '10.213.47.0/28';
const DEFAULT_TUNNEL_PROXY_IP = '10.213.47.2';
const IPV4_CIDR_RE = /^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/;
const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;

const TRUST_HEADER = '# Generated by the Kaspa Node Control panel - edits here are overwritten.\n';
const trustSubnets = (subnets) =>
    `${TRUST_HEADER}# Only cloudflared, over the network it alone shares with the proxy, sets the visitor's address.\n` +
    subnets.map((net) => `set_real_ip_from ${net};`).join('\n') +
    '\n';
const TRUST_EVERYONE =
    `${TRUST_HEADER}# The proxy or the tunnel connector predates the tunnel network, so cloudflared reaches the\n` +
    '# proxy over the stack network: the old rule until both are recreated (Tunnel & domains, off and on).\n' +
    'set_real_ip_from 0.0.0.0/0;\nset_real_ip_from ::/0;\n';

const DEFAULT_TUNNEL_CONNECTOR_IP = '10.213.47.3';

function configuredSubnet() {
    const value = String(readEnvFile().KQS_TUNNEL_SUBNET ?? '').trim();
    return IPV4_CIDR_RE.test(value) ? value : DEFAULT_TUNNEL_SUBNET;
}

function configuredProxyIp(env = readEnvFile()) {
    const value = String(env.KQS_TUNNEL_PROXY_IP ?? '').trim();
    return IPV4_RE.test(value) ? value : DEFAULT_TUNNEL_PROXY_IP;
}

const ipToInt = (ip) => ip.split('.').reduce((n, part) => n * 256 + Number(part), 0);
const intToIp = (n) => [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join('.');

/**
 * cloudflared's own tunnel address (docker-compose.yml KQS_TUNNEL_CONNECTOR_IP) for a subnet or
 * proxy address set in .env, where the compose default may be outside the subnet or be the
 * proxy's: the address after the proxy's, or the one before it at the top of the subnet. Never
 * the network's own, its gateway (the first after it) or its broadcast. Null when none fits.
 */
export function connectorIpFor(subnet, proxyIp) {
    const m = /^([\d.]+)\/(\d+)$/.exec(String(subnet));
    if (!m || !IPV4_RE.test(proxyIp)) return null;
    const bits = Number(m[2]);
    if (bits < 8 || bits > 29) return null;
    const size = 2 ** (32 - bits);
    const base = Math.floor(ipToInt(m[1]) / size) * size;
    const proxy = ipToInt(proxyIp);
    const usable = (n) => n > base + 1 && n < base + size - 1 && n !== proxy;
    if (proxy < base || proxy >= base + size) return null;
    if (usable(proxy + 1)) return intToIp(proxy + 1);
    if (usable(proxy - 1)) return intToIp(proxy - 1);
    return null;
}

/**
 * With the tunnel subnet or the proxy's address changed in .env and no connector address set,
 * writes one that fits (connectorIpFor), so cloudflared can be created at all. The defaults need
 * nothing: 10.213.47.3 is inside 10.213.47.0/28 and is not the proxy's 10.213.47.2.
 */
function ensureConnectorIp() {
    const env = readEnvFile();
    if (String(env.KQS_TUNNEL_CONNECTOR_IP ?? '').trim()) return;
    const subnet = configuredSubnet();
    const proxyIp = configuredProxyIp(env);
    if (subnet === DEFAULT_TUNNEL_SUBNET && proxyIp === DEFAULT_TUNNEL_PROXY_IP) return;
    const ip = connectorIpFor(subnet, proxyIp);
    if (ip) {
        try {
            updateEnvFile({ KQS_TUNNEL_CONNECTOR_IP: ip });
        } catch {
            /* no .env to write (dev.sh on another machine): compose keeps its default */
        }
    }
}

/**
 * The 2026-12-25 outage, healed: a cloudflared created before it had a fixed address of its own
 * (docker-compose.yml) can start first after a reboot and be handed the proxy's, and the proxy
 * then stays down with "Address already in use", taking every public name with it. When that
 * is what Docker reports, the connector is stopped, the proxy started on its address, and the
 * connector started again on another. Tunnel & domains switched off is left alone: a stopped
 * connector holds no address. Returns whether it acted.
 */
async function healTunnelAddressClash() {
    const { stdout: proxyState } = await docker(['inspect', '--format', '{{.State.Running}}|{{.State.Error}}', PROXY_CONTAINER], {
        timeoutMs: 15_000,
    });
    const [running, error = ''] = proxyState.trim().split('|');
    if (running === 'true' || !/address already in use/i.test(error)) return false;
    const { stdout: held } = await docker(
        ['inspect', '--format', `{{with index .NetworkSettings.Networks "${TUNNEL_NETWORK}"}}{{.IPAddress}}{{end}}`, CLOUDFLARED_CONTAINER],
        { timeoutMs: 15_000 },
    );
    if (held.trim() !== configuredProxyIp()) return false;
    console.log('Tunnel & domains: cloudflared holds the proxy\'s address; restarting both in order so the proxy gets it back');
    await docker(['stop', CLOUDFLARED_CONTAINER], { timeoutMs: 60_000 });
    try {
        await docker(['start', PROXY_CONTAINER], { timeoutMs: 60_000 });
    } finally {
        await docker(['start', CLOUDFLARED_CONTAINER], { timeoutMs: 60_000 }).catch(() => {});
    }
    return true;
}

/** A container's running state and the networks it is on, or null when Docker has no such container. */
async function attachment(container) {
    try {
        const { stdout } = await docker(
            ['inspect', '--format', '{{.State.Running}}|{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}', container],
            { timeoutMs: 15_000 },
        );
        const [running, nets = ''] = stdout.trim().split('|');
        return { running: running === 'true', networks: nets.split(' ').filter(Boolean) };
    } catch (err) {
        if (/no such (object|container)/i.test(`${err.stderr || ''} ${err.message || ''}`)) return null;
        throw err;
    }
}

let trustSync = null;
let trustTimer = null;

/**
 * Brings tunnel-trust.conf in line with the containers (see TRUST_SNIPPET). Returns whether
 * the file changed. With `reload`, a running proxy is reloaded when it did; reload() passes
 * false, since it reloads anyway. Docker not answering leaves the file as it is.
 */
export function syncTunnelTrust({ reload: andReload = true } = {}) {
    trustSync ??= (async () => {
        try {
            // First, the proxy kept off its own address by the connector (healTunnelAddressClash),
            // and a connector address for a tunnel subnet changed in .env (ensureConnectorIp).
            ensureConnectorIp();
            await healTunnelAddressClash().catch(() => false);
            const proxy = await attachment(PROXY_CONTAINER);
            if (!proxy) return false; // not installed: nothing reads the file
            const connector = await attachment(CLOUDFLARED_CONTAINER);
            let proxyOn = proxy.networks.includes(TUNNEL_NETWORK);
            const connectorOn = connector?.networks.includes(TUNNEL_NETWORK) ?? false;
            // A connector created from the new compose file points "proxy" at the tunnel address
            // (extra_hosts), so a proxy still from before it cannot be reached at all until it
            // is on that network too. Put it there rather than leave every public name down.
            if (connectorOn && !proxyOn && proxy.running) {
                await docker(['network', 'connect', '--ip', configuredProxyIp(), TUNNEL_NETWORK, PROXY_CONTAINER], { timeoutMs: 30_000 })
                    .then(() => {
                        proxyOn = true;
                    })
                    .catch(() => {});
            }
            let body = TRUST_EVERYONE;
            if (proxyOn && (connectorOn || !connector)) {
                const { stdout } = await docker(['network', 'inspect', '--format', '{{range .IPAM.Config}}{{.Subnet}} {{end}}', TUNNEL_NETWORK], {
                    timeoutMs: 15_000,
                });
                const subnets = stdout.split(/\s+/).filter((net) => IPV4_CIDR_RE.test(net));
                if (!subnets.length) return false;
                body = trustSubnets(subnets);
            }
            let current = null;
            try {
                current = fs.readFileSync(TRUST_FILE, 'utf8');
            } catch {
                /* first write */
            }
            if (current === body) return false;
            fs.mkdirSync(NGINX_SNIPPETS, { recursive: true });
            writeFileAtomic(TRUST_FILE, body);
            if (andReload && proxy.running) {
                await testConfig();
                await docker(['exec', PROXY_CONTAINER, 'nginx', '-s', 'reload']);
            }
            return true;
        } catch {
            return false;
        } finally {
            trustSync = null;
        }
    })();
    return trustSync;
}

/** The trust file has to exist before nginx loads a vhost that includes it. */
function ensureTrustFile() {
    if (!fs.existsSync(TRUST_FILE)) writeFileAtomic(TRUST_FILE, trustSubnets([configuredSubnet()]));
    ensureConnectorIp();
    if (!trustTimer) {
        trustTimer = setInterval(() => syncTunnelTrust().catch(() => {}), 60_000);
        trustTimer.unref?.();
    }
}

/**
 * The listener for Kaspad gRPC (experimental), on a name of its own.
 *
 * gRPC needs HTTP/2 end to end, and cloudflared speaks HTTP/2 to an origin only
 * over TLS (http2Origin on the route, lib/cloudflare.js). So this one is TLS,
 * with a self-signed certificate the route does not check (lib/origin-cert.js),
 * and like TUNNEL_PORT it is never published: only cloudflared reaches it.
 * Cloudflare does not support gRPC on a tunnel's public names, so this may stop
 * working on their side at any time; nothing else depends on it.
 */
export const GRPC_PORT = 8443;
const GRPC_CERT = 'grpc-origin.crt';
const GRPC_KEY = 'grpc-origin.key';

/** Whether any enabled host publishes gRPC: what the tunnel route and transport follow. */
export const grpcNames = (proxies) =>
    [...new Set(proxies.filter((p) => p.enabled !== false && p.target?.kind === 'grpc').map((p) => p.domain))];

const BASE_CONF = `# Generated by the Kaspa Node Control panel - edits here are overwritten.
#
# The map below turns a websocket upgrade request into the right Connection
# header; kaspad's wRPC endpoints are websockets, so proxying them needs it.
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

# What the visitor used to reach Cloudflare. The tunnel listener itself is plain
# http, so $scheme would tell every app it was reached insecurely and some
# would redirect to fix it.
map $http_x_forwarded_proto $tunnel_proto {
    default https;
    http    http;
}

# A name the tunnel carries but nothing here serves.
server {
    listen ${TUNNEL_PORT} default_server;
    server_name _;

    location / {
        return 404 "Nothing is published on this name. Put a service on it under Tunnel & domains.\\n";
    }
}
`;

/**
 * The upstream address, held in a variable rather than written straight into
 * proxy_pass.
 *
 * With a literal address nginx resolves the container name when it loads the
 * configuration, and refuses to start at all if the container is not running.
 * That makes every vhost hostage to every service it points at: switch KaChat
 * off, and nginx will not reload for the node either. A variable defers the
 * lookup to the request, so a name can be published before its service exists
 * and answers 502 until it does, which is the honest failure.
 *
 * `strip` is the location prefix to take off the front of the URI, for a
 * service sharing a name. The order matters and is easy to get wrong: `set` is
 * a rewrite-module directive, and `rewrite ... break` stops that module dead,
 * so a `set` written after the rewrite never runs and nginx passes to an empty
 * upstream. Both live here so they cannot drift apart again.
 */
function passTo(up, proxy, i, strip) {
    const variable = `$up_${proxy.id}`;
    const lines = [`${i}set ${variable} ${up.host}:${up.port};`];
    if (strip) lines.push(`${i}rewrite ^${strip}/?(.*)$ /$1 break;`);
    // With a variable in proxy_pass, nginx stops appending the URI itself. A
    // stripped location has already rewritten $uri; an unstripped one should
    // forward exactly what arrived.
    const uri = strip ? '$uri$is_args$args' : '$request_uri';
    lines.push(`${i}proxy_pass ${up.scheme}://${variable}${uri};`);
    return lines;
}

/**
 * CORS headers for a browser app on another origin, plus the preflight answer.
 *
 * Two things this gets right that a hand-written block usually does not:
 *
 *  - `always`, so the header rides on 4xx/5xx too. The indexer answers 400 to a
 *    malformed query and 429 when rate-limited; without `always` those come back
 *    headerless and the browser reports them as CORS failures, not as the errors
 *    they are.
 *  - The OPTIONS branch returns 204 *before* passTo()'s `set`/`rewrite ... break`
 *    and `proxy_pass`, so a preflight never reaches the app (which would 404 or
 *    405 it) and never gets rewritten. It is emitted at the top of the location
 *    for exactly this reason -- `rewrite ... break` stops the rewrite module, and
 *    an `if` placed after it would not run.
 */
function corsBlock(cors, i) {
    if (!cors) return [];
    const methods = cors.methods || 'GET, POST, OPTIONS';
    const headers = cors.headers || 'Content-Type, Accept';
    const maxAge = cors.maxAge ?? 86400;
    const common = [
        `${i}    add_header Access-Control-Allow-Origin $http_origin always;`,
        `${i}    add_header Access-Control-Allow-Methods "${methods}" always;`,
        `${i}    add_header Access-Control-Allow-Headers "${headers}" always;`,
        `${i}    add_header Vary Origin always;`,
    ];
    const lines = [];
    lines.push(`${i}if ($request_method = OPTIONS) {`);
    lines.push(...common);
    lines.push(`${i}    add_header Access-Control-Max-Age ${maxAge} always;`);
    lines.push(`${i}    add_header Content-Type text/plain always;`);
    lines.push(`${i}    add_header Content-Length 0 always;`);
    lines.push(`${i}    return 204;`);
    lines.push(`${i}}`);
    // Strip anything the upstream sent for itself first. The Posts API answers
    // with its own `Access-Control-Allow-Origin: *`, and a response carrying two
    // Allow-Origin headers (its `*` and ours) is rejected by every browser as
    // surely as one carrying none -- so hide the upstream's and let the ones
    // below be the only set. Harmless where the upstream sends nothing.
    for (const header of [
        'Access-Control-Allow-Origin',
        'Access-Control-Allow-Methods',
        'Access-Control-Allow-Headers',
        'Access-Control-Allow-Credentials',
        'Access-Control-Expose-Headers',
        'Access-Control-Max-Age',
    ]) {
        lines.push(`${i}proxy_hide_header ${header};`);
    }
    // Same four headers, one indent level out, for the real request.
    for (const line of common) lines.push(line.replace(`${i}    `, `${i}`));
    return lines;
}

/*
 * CORS for named origins only, unlike corsBlock(), which answers any origin
 * and suits a public API. A service holding someone's files is not one:
 * this sends nothing at all to an origin that is not on the list, and leaves
 * Allow-Credentials out.
 *
 * nginx has no `if (a && b)`, so the decisions are maps (browserCorsMaps(),
 * at the top of the file), named per proxy so two names publishing one service
 * do not define the same variable twice. An empty value means add_header
 * sends nothing. The origin is matched as a case-sensitive regex: a plain map
 * string would match ignoring case.
 */
const corsVar = (name, proxy) => `$kcors_${name}_${proxy.id}`;
const originRegex = (origins) => `~^(${origins.map((o) => o.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})$`;

function browserCorsMaps(cors, proxy) {
    const match = originRegex(cors.origins);
    const map = (name, source, value) => [`map ${source} ${corsVar(name, proxy)} {`, '    default "";', `    "${match}" ${value};`, '}'];
    return [
        ...map('origin', '$http_origin', '$http_origin'),
        ...map('expose', '$http_origin', `"${cors.expose}"`),
        ...map('vary', '$http_origin', 'Origin'),
        // The preflight: an OPTIONS from a listed origin.
        `map "$request_method $http_origin" ${corsVar('preflight', proxy)} {`,
        '    default "";',
        `    "~^OPTIONS ${match.slice(2)}" 1;`,
        '}',
    ];
}

function browserCorsBlock(cors, proxy, i) {
    const lines = [];
    // Before passTo(), for the same reason as in corsBlock().
    lines.push(`${i}if (${corsVar('preflight', proxy)}) {`);
    lines.push(`${i}    add_header Access-Control-Allow-Origin ${corsVar('origin', proxy)} always;`);
    lines.push(`${i}    add_header Access-Control-Allow-Methods "${cors.methods}" always;`);
    lines.push(`${i}    add_header Access-Control-Allow-Headers "${cors.headers}" always;`);
    lines.push(`${i}    add_header Access-Control-Max-Age ${cors.maxAge} always;`);
    lines.push(`${i}    add_header Vary Origin always;`);
    lines.push(`${i}    return 204;`);
    lines.push(`${i}}`);
    // Ours are the only ones: two Allow-Origin headers fail as surely as none.
    for (const header of ['Access-Control-Allow-Origin', 'Access-Control-Allow-Credentials', 'Access-Control-Expose-Headers']) {
        lines.push(`${i}proxy_hide_header ${header};`);
    }
    lines.push(`${i}add_header Access-Control-Allow-Origin ${corsVar('origin', proxy)} always;`);
    lines.push(`${i}add_header Access-Control-Expose-Headers ${corsVar('expose', proxy)} always;`);
    lines.push(`${i}add_header Vary ${corsVar('vary', proxy)} always;`);
    return lines;
}

/**
 * Sends a visitor who came in over http:// back to https://, and tells the browser to
 * stay there (HSTS), for a target marked httpsOnly.
 *
 * Decided by $tunnel_proto, the scheme the visitor used at Cloudflare's edge: the tunnel
 * listener itself is plain http, so $scheme would redirect every request, forever. A
 * request with no X-Forwarded-Proto counts as https (see BASE_CONF), so this can never
 * loop. 308 rather than 301 so a POST or a WebDAV PUT keeps its method and body.
 *
 * At the top of the location, for the reason corsBlock() is: it has to run before
 * passTo()'s `rewrite ... break`. No includeSubDomains: other names in the zone may be
 * served elsewhere, and this one cannot speak for them.
 */
function httpsBlock(proxy, i) {
    if (!TARGET_KINDS[proxy.target?.kind]?.httpsOnly) return [];
    return [
        `${i}if ($tunnel_proto = http) {`,
        `${i}    return 308 https://$host$request_uri;`,
        `${i}}`,
        // Ours is the only one, like the CORS headers: two HSTS headers are one too many.
        `${i}proxy_hide_header Strict-Transport-Security;`,
        `${i}add_header Strict-Transport-Security "max-age=31536000" always;`,
    ];
}

function locationBlock(up, proxy, indent = '        ', { strip = null, cors = null } = {}) {
    const i = indent;
    const lines = [];
    lines.push(...httpsBlock(proxy, i));
    // CORS first: the preflight short-circuit has to precede passTo()'s rewrite.
    lines.push(...corsBlock(cors, i));
    lines.push(...passTo(up, proxy, i, strip));
    lines.push(`${i}proxy_http_version 1.1;`);
    // $http_host, not $host: the same name the visitor asked Cloudflare for,
    // which is what every absolute URL an app builds should carry.
    lines.push(`${i}proxy_set_header Host $http_host;`);
    lines.push(`${i}proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`);
    lines.push(`${i}proxy_set_header X-Forwarded-Proto $tunnel_proto;`);
    // X-Real-IP set to the real peer (kachat-audits IDX-021). Unset, nginx passes along
    // whatever X-Real-IP the client sent, and the indexer, which trusts this proxy, took that
    // as the client: a random value per request walked past every per-IP limit.
    lines.push(`${i}proxy_set_header X-Real-IP $remote_addr;`);
    // An app that stores files wants no limit of its own here; nginx's 1m
    // default rejects anything worth uploading.
    if (up.maxBodySize != null) lines.push(`${i}client_max_body_size ${up.maxBodySize};`);
    if (up.websocket) {
        lines.push(`${i}proxy_set_header Upgrade $http_upgrade;`);
        lines.push(`${i}proxy_set_header Connection $connection_upgrade;`);
        // wRPC connections are long lived and mostly idle between notifications.
        lines.push(`${i}proxy_read_timeout 3600s;`);
        lines.push(`${i}proxy_send_timeout 3600s;`);
    } else {
        // Long enough for a big upload or a server-side file operation to
        // finish. A file server routinely holds a request open for minutes, and
        // 300s cut those off mid-transfer.
        lines.push(`${i}proxy_read_timeout 3600s;`);
        lines.push(`${i}proxy_send_timeout 3600s;`);
        lines.push(`${i}proxy_request_buffering off;`);
    }
    lines.push(`${i}proxy_buffering off;`);
    if (proxy.auth?.enabled) {
        lines.push(`${i}auth_basic "Restricted";`);
        lines.push(`${i}auth_basic_user_file /etc/nginx/snippets/${proxy.id}.htpasswd;`);
    }
    for (const entry of proxy.allowlist ?? []) lines.push(`${i}allow ${String(entry).trim()};`);
    if ((proxy.allowlist ?? []).length) lines.push(`${i}deny all;`);
    if (rateLimitOf(proxy)) lines.push(`${i}limit_req zone=kz_${proxy.id} burst=${rateLimitOf(proxy) * 2} nodelay;`);
    return lines.join('\n');
}

/**
 * The locations a target needs besides `/`, and the ones that must never
 * answer. Everything here comes from the app's own declaration in apps.js, so
 * the knowledge of which port serves what stays with the app.
 */
function extraLocations(proxy, { namesOn = {} } = {}) {
    const publish = publishOf(proxy.target?.kind);
    if (!publish) return [];

    const cors = publish.cors ?? null;
    const lines = [];
    for (const location of publish.deny ?? []) {
        lines.push(`    location ^~ ${location} {`);
        lines.push('        return 404;');
        lines.push('    }');
        lines.push('');
    }
    for (const route of publish.routes ?? []) {
        const up = {
            scheme: 'http',
            host: publish.hostname,
            port: route.port,
            websocket: Boolean(route.websocket ?? publish.websocket),
            grpc: false,
            maxBodySize: route.maxBodySize ?? publish.maxBodySize ?? null,
        };
        lines.push(`    location ^~ ${route.location} {`);
        lines.push(locationBlock(up, proxy, '        ', { cors }));
        lines.push('    }');
        lines.push('');
    }
    // .kachat names run in their own server (Usernames). On an indexer's name, its paths
    // go there once that network has it installed, so the apps keep one indexer URL.
    const names = NAMES_FOR_INDEXER[proxy.target?.kind];
    if (names && namesOn[proxy.target.kind]) {
        const up = { scheme: 'http', host: names.hostname, port: names.port, websocket: false, grpc: false, maxBodySize: null };
        for (const location of NAMES_ROUTES) {
            lines.push(`    location ^~ ${location} {`);
            lines.push(locationBlock(up, proxy, '        ', { cors }));
            lines.push('    }');
            lines.push('');
        }
    }
    return lines;
}

/** Every service on a name, as location blocks, longest path first. */
function renderLocations(ordered, nodeConfig, { namesOn = {} } = {}) {
    const lines = [];
    for (const proxy of ordered) {
        const up = upstreamFor(proxy, nodeConfig);
        const path = normalizePath(proxy.path);
        const cors = publishOf(proxy.target?.kind)?.cors ?? null;
        const only = publishOf(proxy.target?.kind)?.onlyPaths;
        if (path === '/' && only) {
            // A service that only lets some paths through: those
            // go to it, and the rest of the name answers 404. A regex location wins
            // over the `/` prefix whenever it matches.
            lines.push(...extraLocations(proxy, { namesOn }));
            // The paths a browser app on another origin may call, first: the
            // first regex location that matches is the one nginx uses.
            const browserCors = publishOf(proxy.target?.kind)?.browserCors;
            if (browserCors) {
                lines.push(`    location ~ "${browserCors.paths}" {`);
                lines.push(...browserCorsBlock(browserCors, proxy, '        '));
                lines.push(locationBlock(up, proxy, '        ', { cors }));
                lines.push('    }');
            }
            lines.push(`    location ~ "${only}" {`);
            lines.push(locationBlock(up, proxy, '        ', { cors }));
            lines.push('    }');
            lines.push('    location / {');
            lines.push('        return 404;');
            lines.push('    }');
        } else if (only) {
            // Published on a path by an older version, before it was root-only: its
            // filter is written for the root, so nothing of it answers here.
            for (const loc of [`= ${path}`, `^~ ${path}/`]) {
                lines.push(`    location ${loc} {`);
                lines.push('        return 404;');
                lines.push('    }');
            }
        } else if (path === '/') {
            lines.push(...extraLocations(proxy, { namesOn }));
            lines.push('    location / {');
            lines.push(locationBlock(up, proxy, '        ', { cors }));
            lines.push('    }');
        } else {
            // The rewrite is what makes the prefix invisible to the service:
            // /borsh and /borsh/anything both arrive as / and /anything. A
            // proxy_pass with a URI cannot do both without doubling slashes.
            // Two locations, the path itself and everything under path/, because
            // a bare prefix also takes /app.js and /apple-touch-icon.png from
            // whatever serves the root of the name.
            for (const loc of [`= ${path}`, `^~ ${path}/`]) {
                lines.push(`    location ${loc} {`);
                lines.push(locationBlock(up, proxy, '        ', { strip: path, cors }));
                lines.push('    }');
            }
        }
        lines.push('');
    }
    return lines;
}

/**
 * One server block for one public name, serving every service published on it.
 *
 * A name can carry several services, each on its own path: whoever holds `/`
 * gets the root, everyone else gets a prefix that is stripped before the
 * request reaches them, so the service behind it needs to know nothing about
 * being proxied.
 *
 * A name with Kaspad gRPC on it is served by renderGrpcDomain instead, on its
 * own listener: validateProxy keeps anything else off that name.
 */
export function renderDomain(domain, hosts, nodeConfig, { namesOn = {} } = {}) {
    const grpcHost = hosts.find((p) => p.enabled !== false && upstreamFor(p, nodeConfig).grpc);
    if (grpcHost) return renderGrpcDomain(domain, grpcHost, nodeConfig);
    const live = hosts.filter((p) => p.enabled !== false);
    // A name whose every service is disabled still needs a file, or nginx would
    // fall through to the catch-all and answer for it by accident.
    if (!live.length) return `# Every service on ${domain} is disabled in the control panel.\n`;

    // Longest path first: nginx picks the longest matching prefix anyway, and
    // reading the file top to bottom should agree with what it does.
    const ordered = [...live].sort((a, b) => normalizePath(b.path).length - normalizePath(a.path).length);

    const out = ['# Generated by the Kaspa Node Control panel - edits here are overwritten.'];
    for (const proxy of live) {
        if (rateLimitOf(proxy)) {
            out.push(`limit_req_zone $binary_remote_addr zone=kz_${proxy.id}:10m rate=${rateLimitOf(proxy)}r/s;`);
        }
        const browserCors = publishOf(proxy.target?.kind)?.browserCors;
        if (browserCors && publishOf(proxy.target?.kind)?.onlyPaths && normalizePath(proxy.path) === '/') {
            out.push(...browserCorsMaps(browserCors, proxy));
        }
    }

    out.push('');
    out.push('server {');
    out.push(`    listen ${TUNNEL_PORT};`);
    out.push(`    server_name ${domain};`);
    out.push('');
    // The header cloudflared sets is the visitor's address, believed only from
    // cloudflared (TRUST_SNIPPET). Allowlists and rate limits read
    // $remote_addr, so they apply to the visitor too.
    out.push(`    include /etc/nginx/snippets/${TRUST_SNIPPET};`);
    out.push('    real_ip_header CF-Connecting-IP;');
    out.push('');
    // The ceiling for anything that does not set its own. 32m turned away
    // a phone video, which is the ordinary thing to send to a file server.
    out.push('    client_max_body_size 512m;');
    out.push('');
    out.push(...RESOLVER);
    out.push('');
    out.push(...renderLocations(ordered, nodeConfig, { namesOn }));
    out.push('}');

    for (const proxy of live) {
        if (proxy.customSnippet?.trim()) {
            out.push('');
            out.push(`# --- custom snippet: ${normalizePath(proxy.path)} ---`);
            out.push(proxy.customSnippet.trim());
        }
    }

    return `${out.join('\n')}\n`;
}

/**
 * Kaspad gRPC on its own name: TLS with HTTP/2 on GRPC_PORT, passed to kaspad
 * with grpc_pass. The phone keeps UTXO and block streams open for as long as it
 * is connected, so the timeouts are an hour, like the wRPC websockets.
 */
function renderGrpcDomain(domain, proxy, nodeConfig) {
    const up = upstreamFor(proxy, nodeConfig);
    const variable = `$up_${proxy.id}`;
    const out = ['# Generated by the Kaspa Node Control panel - edits here are overwritten.'];
    out.push('# Kaspad gRPC (experimental): its tunnel route points at this listener, over HTTP/2.');
    if (rateLimitOf(proxy)) {
        out.push(`limit_req_zone $binary_remote_addr zone=kz_${proxy.id}:10m rate=${rateLimitOf(proxy)}r/s;`);
    }
    out.push('');
    out.push('server {');
    out.push(`    listen ${GRPC_PORT} ssl;`);
    out.push('    http2 on;');
    out.push(`    server_name ${domain};`);
    out.push('');
    out.push(`    ssl_certificate /etc/nginx/snippets/${GRPC_CERT};`);
    out.push(`    ssl_certificate_key /etc/nginx/snippets/${GRPC_KEY};`);
    out.push('');
    // The visitor's address, from cloudflared only, as on the tunnel port.
    out.push(`    include /etc/nginx/snippets/${TRUST_SNIPPET};`);
    out.push('    real_ip_header CF-Connecting-IP;');
    out.push('');
    out.push(...RESOLVER);
    out.push('');
    out.push('    location / {');
    out.push(`        set ${variable} ${up.host}:${up.port};`);
    out.push(`        grpc_pass grpc://${variable};`);
    out.push('        grpc_set_header X-Real-IP $remote_addr;');
    out.push('        grpc_read_timeout 3600s;');
    out.push('        grpc_send_timeout 3600s;');
    out.push('        client_body_timeout 3600s;');
    // Block templates and UTXO sets come back large; kaspad sets its own limits.
    out.push('        client_max_body_size 0;');
    for (const entry of proxy.allowlist ?? []) out.push(`        allow ${String(entry).trim()};`);
    if ((proxy.allowlist ?? []).length) out.push('        deny all;');
    if (rateLimitOf(proxy)) out.push(`        limit_req zone=kz_${proxy.id} burst=${rateLimitOf(proxy) * 2} nodelay;`);
    out.push('    }');
    out.push('}');
    return `${out.join('\n')}\n`;
}

export function writeAll(proxies, nodeConfig, options = {}) {
    fs.mkdirSync(NGINX_CONF_D, { recursive: true });
    fs.mkdirSync(NGINX_SNIPPETS, { recursive: true });
    ensureTrustFile();

    // The gRPC listener's certificate, before any file that names it, and a catch-all on that
    // listener so only a gRPC name ever reaches kaspad through it.
    const grpcOn = grpcNames(proxies).length > 0;
    if (grpcOn) ensureCert(path.join(NGINX_SNIPPETS, GRPC_CERT), path.join(NGINX_SNIPPETS, GRPC_KEY), 'kaspa-node-grpc-origin');
    const grpcDefault = `
# The gRPC listener, for a name that is not a gRPC one.
server {
    listen ${GRPC_PORT} ssl default_server;
    http2 on;
    server_name _;
    ssl_certificate /etc/nginx/snippets/${GRPC_CERT};
    ssl_certificate_key /etc/nginx/snippets/${GRPC_KEY};

    location / {
        return 404;
    }
}
`;
    writeFileAtomic(path.join(NGINX_CONF_D, '00-default.conf'), grpcOn ? BASE_CONF + grpcDefault : BASE_CONF);

    // Grouped by name: several services can share one, and nginx wants them in
    // one server block rather than in competing ones.
    const byDomain = new Map();
    for (const proxy of proxies) {
        if (!byDomain.has(proxy.domain)) byDomain.set(proxy.domain, []);
        byDomain.get(proxy.domain).push(proxy);
    }

    const keep = new Set(['00-default.conf']);
    for (const [domain, hosts] of byDomain) {
        const file = `10-${domain}.conf`;
        keep.add(file);
        writeFileAtomic(path.join(NGINX_CONF_D, file), renderDomain(domain, hosts, nodeConfig, options));
    }

    // htpasswd files stay per host: two services on one name can have different
    // passwords, or one and not the other.
    for (const proxy of proxies) {
        const htpasswd = path.join(NGINX_SNIPPETS, `${proxy.id}.htpasswd`);
        if (proxy.auth?.enabled && proxy.auth.htpasswd) {
            // 0640 and nginx's group (101 in nginx:alpine): its workers read the file themselves,
            // and nobody else on the host needs these hashes, which are quick to crack.
            writeFileAtomic(htpasswd, `${proxy.auth.htpasswd}\n`, { mode: 0o640 });
            try {
                fs.chownSync(htpasswd, 0, NGINX_GID);
            } catch {
                // Not root, or a filesystem without owners: nginx could not read a 0640 file
                // there, and a password it cannot read answers every visitor with an error.
                fs.chmodSync(htpasswd, 0o644);
            }
        } else if (fs.existsSync(htpasswd)) {
            fs.rmSync(htpasswd);
        }
    }

    // Anything else is a file this panel wrote before and no longer wants --
    // the old per-name 80/443 vhosts and the separate tunnel file among them.
    for (const file of fs.readdirSync(NGINX_CONF_D)) {
        if (file.endsWith('.conf') && !keep.has(file)) fs.rmSync(path.join(NGINX_CONF_D, file));
    }
}

export function storeBasicAuth(proxy) {
    if (proxy.auth?.enabled && proxy.auth.password) {
        proxy.auth.htpasswd = htpasswdLine(proxy.auth.user, proxy.auth.password);
    }
    if (proxy.auth) delete proxy.auth.password;
    return proxy;
}

// ------------------------------------------------------------ nginx control --

export async function testConfig() {
    const { stdout, stderr } = await docker(['exec', PROXY_CONTAINER, 'nginx', '-t']);
    return `${stdout}${stderr}`.trim();
}

export async function reload() {
    // Whose CF-Connecting-IP to believe follows the containers, which a reload may come after.
    await syncTunnelTrust({ reload: false });
    await testConfig();
    await docker(['exec', PROXY_CONTAINER, 'nginx', '-s', 'reload']);
}
