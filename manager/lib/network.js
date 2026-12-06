import dns from 'node:dns/promises';
import net from 'node:net';
import { docker } from './dockerctl.js';

/**
 * Host addressing and LAN discovery.
 *
 * The manager runs in a bridge-network container, so os.networkInterfaces()
 * here reports the container's 172.x address -- useless for telling someone
 * where to point a miner. The host's real LAN address is obtained by asking the
 * Docker daemon to run a throwaway container in the host's own network
 * namespace, which is the only way to see the host's interfaces from in here.
 *
 * Outbound connections to the LAN do work from a bridge container (they route
 * through the host), which is what makes the scanner below possible.
 */

const IP_SERVICES = ['https://api.ipify.org', 'https://ifconfig.me/ip', 'https://icanhazip.com'];

/**
 * This connection's public address, as the internet sees it: what kaspad
 * advertises to peers, and what a miner outside the network dials. Asked of
 * whichever of a few services answers first.
 */
export async function publicIp() {
    for (const url of IP_SERVICES) {
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
            if (!res.ok) continue;
            const ip = (await res.text()).trim();
            if (/^[0-9a-fA-F.:]+$/.test(ip)) return ip;
        } catch {
            /* try the next one */
        }
    }
    return null;
}

let cache = { at: 0, addresses: [], all: [] };
const CACHE_MS = 60_000;

const PRIVATE_RE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

export async function hostAddresses({ force = false } = {}) {
    return (await readHostAddresses({ force })).addresses;
}

/**
 * Every IPv4 address the host has, Docker's own bridges included (docker0's 172.17.0.1 and
 * the like). Those are where a container reaches the host, and so a port published on it.
 */
export async function allHostAddresses({ force = false } = {}) {
    return (await readHostAddresses({ force })).all;
}

async function readHostAddresses({ force = false } = {}) {
    if (!force && Date.now() - cache.at < CACHE_MS && cache.all.length) return cache;

    let all = [];
    try {
        const { stdout } = await docker(
            ['run', '--rm', '--network', 'host', 'alpine:3.21', 'ip', '-4', '-o', 'addr', 'show', 'scope', 'global'],
            { timeoutMs: 30_000 },
        );
        all = stdout
            .split('\n')
            .map((line) => /^\d+:\s+(\S+)\s+inet\s+(\d+\.\d+\.\d+\.\d+)\/(\d+)/.exec(line))
            .filter(Boolean)
            .map((m) => ({ iface: m[1], ip: m[2], prefix: Number(m[3]) }));
    } catch {
        all = [];
    }

    // Docker's own bridges are not where a miner lives.
    cache = { at: Date.now(), all, addresses: all.filter((a) => !/^(docker|br-|veth|lo)/.test(a.iface)) };
    return cache;
}

/**
 * Every address a name resolves to here, IPv4 and IPv6, or [] when it does not resolve. An
 * address is returned as itself. Asked of the same Docker DNS the proxy uses, so a stack
 * container's name resolves the way nginx would see it.
 */
export async function resolveHost(name) {
    if (net.isIP(name)) return [name];
    try {
        const found = await Promise.race([
            dns.lookup(name, { all: true, verbatim: true }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000).unref?.()),
        ]);
        return found.map((a) => a.address);
    } catch {
        return [];
    }
}

/** The address to hand out on the LAN: a private one if there is one. */
export async function primaryLanAddress() {
    const addresses = await hostAddresses();
    return addresses.find((a) => PRIVATE_RE.test(a.ip)) ?? addresses[0] ?? null;
}

// ------------------------------------------------------------------- scan --

const probe = (host, port, timeout) =>
    new Promise((resolve) => {
        const socket = net.connect({ host, port, timeout });
        const done = (open) => {
            socket.destroy();
            resolve(open);
        };
        socket.once('connect', () => done(true));
        socket.once('timeout', () => done(false));
        socket.once('error', () => done(false));
    });

/** Runs `limit` promises at a time over `items`. */
async function pool(items, limit, worker) {
    const results = [];
    let index = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
        for (;;) {
            const i = index++;
            if (i >= items.length) return;
            results[i] = await worker(items[i]);
        }
    });
    await Promise.all(runners);
    return results;
}

/**
 * Reads whatever the device says about itself over HTTP. Deliberately shallow:
 * this labels what it can prove and leaves everything else as unidentified,
 * rather than guessing a vendor from an open port.
 */
async function identify(ip) {
    try {
        // Most LAN devices redirect straight to a login page, and refusing to
        // follow that leaves nothing identifiable but the status line.
        const res = await fetch(`http://${ip}/`, {
            signal: AbortSignal.timeout(2500),
            redirect: 'follow',
            headers: { 'User-Agent': 'kaspa-one-click-panel' },
        });
        const server = res.headers.get('server');
        let title = null;
        let sample = '';
        const type = res.headers.get('content-type') || '';
        if (type.includes('text/html') || type.includes('text/plain') || !type) {
            const body = (await res.text()).slice(0, 6000);
            title = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(body)?.[1]?.trim() ?? null;
            sample = body;
        }
        const haystack = `${server ?? ''} ${title ?? ''} ${sample}`.toLowerCase();
        let vendor = /iceriver/.test(haystack)
            ? 'IceRiver'
            : /bitmain|antminer/.test(haystack)
              ? 'Bitmain'
              : /goldshell/.test(haystack)
                ? 'Goldshell'
                : null;

        // IceRiver's firmware names itself nowhere: no Server header, no vendor
        // string in the markup. What it does have is a /user/login page and
        // Chinese UI titles, checked against a real KS-series unit. Both
        // together are specific enough; either alone is not.
        if (!vendor && (title?.includes('用户界面') || title?.includes('登录界面'))) {
            vendor = (await probeIceRiverLogin(ip)) ? 'IceRiver' : vendor;
        }

        return { http: true, status: res.status, server, title, vendor };
    } catch {
        return { http: false, status: null, server: null, title: null, vendor: null };
    }
}

/** Confirms the /user/login page an IceRiver serves. */
async function probeIceRiverLogin(ip) {
    try {
        const res = await fetch(`http://${ip}/user/login`, {
            signal: AbortSignal.timeout(2500),
            headers: { 'User-Agent': 'kaspa-one-click-panel' },
        });
        if (!res.ok) return false;
        const body = (await res.text()).slice(0, 4000);
        return /登录界面|iceriver/i.test(body);
    } catch {
        return false;
    }
}

// 80 is the ASIC web interface; 4028 is the cgminer-style API most of them also
// expose, and is the better signal that a responder is a miner and not a
// printer or a NAS.
export const SCAN_PORTS = [80, 4028];

// Enough for a handful of /24s without the sweep taking minutes.
const MAX_HOSTS = 4096;

const ipToInt = (ip) => ip.split('.').reduce((acc, o) => acc * 256 + Number(o), 0);
const intToIp = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');

/**
 * Expands user-supplied targets into addresses.
 *
 * Accepts `192.168.3.0/24`, the shorthand `192.168.3.*` / `192.168.3.`, and a
 * single address. A machine can only auto-discover the subnets it is attached
 * to; anything reached through a router -- which is where a lot of miners sit --
 * has to be named.
 */
export function parseTargets(input) {
    const targets = [];
    const problems = [];

    for (const raw of String(input || '').split(/[\s,]+/).filter(Boolean)) {
        const shorthand = /^(\d{1,3}\.\d{1,3}\.\d{1,3})(\.\*|\.|\*)?$/.exec(raw);
        const cidr = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\/(\d{1,2})$/.exec(raw);
        const single = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(raw);

        if (cidr) {
            const prefix = Number(cidr[2]);
            if (prefix < 20 || prefix > 32) {
                problems.push(`${raw}: only /20 to /32 are supported (a /${prefix} is too large to sweep).`);
                continue;
            }
            const size = 2 ** (32 - prefix);
            const base = ipToInt(cidr[1]) & (size === 2 ** 32 ? 0 : ~(size - 1) >>> 0);
            for (let i = prefix === 32 ? 0 : 1; i < (prefix === 32 ? 1 : size - 1); i++) targets.push(intToIp(base + i));
        } else if (shorthand) {
            for (let i = 1; i <= 254; i++) targets.push(`${shorthand[1]}.${i}`);
        } else if (single) {
            targets.push(single[1]);
        } else {
            problems.push(`${raw}: not an address, a /24 like 192.168.3.0/24, or a prefix like 192.168.3.*`);
        }
    }

    return { targets: [...new Set(targets)], problems };
}

/**
 * Sweeps the /24 the host sits on. Anything that answers is reported with what
 * it disclosed about itself -- no claim is made that a responder is a miner
 * unless it says so or is already talking to the bridge.
 */
export async function scanLan({ base, extra = '', knownMinerIps = [], timeout = 400, concurrency = 128 } = {}) {
    const address = base ?? (await primaryLanAddress());
    if (!address && !extra) throw new Error('Could not work out this machine\'s LAN address.');

    const scanned = [];
    let hosts = [];

    // The subnet this machine is actually on, always.
    if (address) {
        const prefix = address.ip.split('.').slice(0, 3).join('.');
        hosts = Array.from({ length: 254 }, (_, i) => `${prefix}.${i + 1}`);
        scanned.push(`${prefix}.0/24`);
    }

    // Anything else the user named. Miners often live on a different subnet
    // behind the router, which this machine can route to but cannot enumerate.
    const { targets, problems } = parseTargets(extra);
    for (const t of targets) if (!hosts.includes(t)) hosts.push(t);
    for (const raw of String(extra || '').split(/[\s,]+/).filter(Boolean)) scanned.push(raw);

    if (hosts.length > MAX_HOSTS) {
        throw new Error(`That would sweep ${hosts.length.toLocaleString()} addresses; keep it under ${MAX_HOSTS.toLocaleString()}.`);
    }

    const open = await pool(hosts, concurrency, async (ip) => {
        const results = await Promise.all(SCAN_PORTS.map((port) => probe(ip, port, timeout)));
        const ports = SCAN_PORTS.filter((_, i) => results[i]);
        return ports.length ? { ip, ports } : null;
    });

    const found = open.filter(Boolean);
    const detailed = await pool(found, 16, async (entry) => {
        const info = entry.ports.includes(80) ? await identify(entry.ip) : { http: false, vendor: null };
        return {
            ...entry,
            ...info,
            self: entry.ip === address?.ip,
            // IceRiver's landing page is the login form.
            path: info.vendor === 'IceRiver' ? '/user/login' : '/',
            connectedToBridge: knownMinerIps.includes(entry.ip),
            // Only 4028 or an outright vendor string is treated as evidence.
            likelyMiner: entry.ports.includes(4028) || Boolean(info.vendor) || knownMinerIps.includes(entry.ip),
        };
    });

    return {
        subnets: scanned,
        problems,
        scannedFrom: address?.ip ?? null,
        scanned: hosts.length,
        devices: detailed.sort((a, b) => Number(b.likelyMiner) - Number(a.likelyMiner) || ipToInt(a.ip) - ipToInt(b.ip)),
    };
}
