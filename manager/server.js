import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { COMPOSE_FILE, CONF_DIR, DOMAINS_FILE, ensureDirs, KASPAD_ARGS_FILE, NAMES_DIR, NODE_CONFIG_FILE, PROXIES_FILE, STACK_HOST } from './lib/paths.js';
import {
    DEFAULT_NODE_CONFIG,
    NETWORKS,
    TESTNETS,
    loadDomains,
    loadManagerConfig,
    loadNodeConfig,
    loadProxies,
    loadTestnetNodeConfig,
    protectManagerConfig,
    readEnvFile,
    updateEnvFile,
    saveDomains,
    saveManagerConfig,
    saveNodeConfig,
    saveProxies,
    saveTestnetNodeConfig,
    writeFileAtomic,
    writeJson,
} from './lib/store.js';
import {
    buildArgs,
    NODE_OPTION_MIN,
    pinnedNodeVersion,
    portMatrix,
    ports,
    publicPorts,
    renderPortsOverride,
    renderTestnetPortsOverride,
    setPortState,
    unsupportedOptions,
    writeArgsFile,
    writeTestnetArgsFile,
} from './lib/kaspad-args.js';
import * as dockerctl from './lib/dockerctl.js';
import * as nginx from './lib/nginx.js';
import * as updater from './lib/updater.js';
import * as bridge from './lib/bridge.js';
import * as price from './lib/price.js';
import * as geoip from './lib/geoip.js';
import * as apps from './lib/apps.js';
import * as kachatProxy from './lib/kachat-proxy.js';
import * as syncProgress from './lib/sync-progress.js';
import { createSyncTracker, rebuildingInTail } from './lib/sync-progress.js';
import { createRebuildMonitor } from './lib/index-rebuild.js';
import * as network from './lib/network.js';
import * as emission from './lib/emission.js';
import * as pruning from './lib/pruning.js';
import * as kassigner from './lib/kassigner.js';
import { removeNfcLeftovers } from './lib/nfc-cleanup.js';
import * as extension from './lib/extension.js';
import * as selfservice from './lib/selfservice.js';
import * as kachatDomains from './lib/kachat-domains.js';
import * as refundKeeper from './lib/refund-keeper.js';
import * as logexport from './lib/logexport.js';
import * as cpuminer from './lib/cpuminer.js';
import * as testnetWallet from './lib/testnet-wallet.js';
import * as publish from './lib/publish.js';
import * as portcheck from './lib/portcheck.js';
import * as push from './lib/push.js';
import * as lifecycle from './lib/lifecycle.js';
import { removeNextcloudLeftovers } from './lib/nextcloud-cleanup.js';
import * as testnetChain from './lib/testnet-chain.js';
import { allTestnets, chainParam, isTestnetChain, testnetSpec } from './lib/testnets.js';
import * as cloudflare from './lib/cloudflare.js';
import * as host from './lib/host.js';
import * as bot from './lib/bot.js';
import * as bots from './lib/bots.js';
import * as backup from './lib/backup.js';
import { nodeSnapshot, rpc, rpcTestnet } from './lib/rpc.js';
import { jobs, requestContext } from './lib/jobs.js';
import {
    authConfigured,
    authRequired,
    clearCookie,
    hashPassword,
    passwordUnusable,
    isAuthenticated,
    refreshedCookie,
    requestToken,
    revokeSession,
    validateSession,
    issueSession,
    revokeAllSessions,
    sessionCookie,
    clientKey,
    loginBlockedFor,
    attemptPassword,
    attemptSecret,
} from './lib/auth.js';

// Identifies this manager process, and nothing more. The panel reads it on
// every status poll and reloads itself when it changes, so a tab left open
// overnight is never running the code of a build that has already been
// replaced -- after the panel updates itself, and after every restart while
// `dev.sh watch` is rebuilding it.
const BOOT_ID = crypto.randomUUID();

// This panel's own version, not the node's. kaspad's version is reported
// separately on the Kaspad page, where it belongs.
const PANEL_VERSION = (() => {
    try {
        return JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'package.json'), 'utf8')).version;
    } catch {
        return '1.0.0';
    }
})();

const PORT = Number(process.env.PORT || 8080);
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const KASPAD_SERVICE = process.env.KASPAD_SERVICE || 'kaspad';

const log = (...args) => console.log(new Date().toISOString(), ...args);

// The stack folder as its own computer writes it. install.ps1 sets STACK_DIR with forward
// slashes (C:/Users/...), which Windows people do not recognise or paste into Explorer (I5).
const WINDOWS_STACK = /^[A-Za-z]:[\\/]/.test(STACK_HOST) || STACK_HOST.includes('\\');
const STACK_HOST_SHOWN = WINDOWS_STACK ? STACK_HOST.replace(/\//g, '\\') : STACK_HOST;

// ------------------------------------------------------------- http helpers --

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.png': 'image/png',
    '.webmanifest': 'application/manifest+json',
    '.json': 'application/json; charset=utf-8',
};

function sendJson(res, status, body, headers = {}) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...headers,
    });
    res.end(payload);
}

const fail = (res, status, message, extra = {}) => sendJson(res, status, { error: message, ...extra });

async function readBody(req, limit = 512 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) throw new Error('Request body too large.');
        chunks.push(chunk);
    }
    if (!chunks.length) return {};
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw new Error('Request body is not valid JSON.');
    }
}

// No other page may frame the panel. A same-site one (another port on this host, a sibling
// name on its domain) could otherwise lay it under its own and steer clicks onto its
// confirm dialogs. On every static answer, the index.html fallback included.
const STATIC_HEADERS = {
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "frame-ancestors 'none'",
};

function serveStatic(req, res, urlPath) {
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const file = path.resolve(PUBLIC_DIR, rel);
    // Path traversal guard: the resolved file must stay inside PUBLIC_DIR.
    if (!file.startsWith(`${PUBLIC_DIR}${path.sep}`) && file !== path.join(PUBLIC_DIR, 'index.html')) {
        return fail(res, 403, 'Forbidden');
    }
    fs.readFile(file, (err, data) => {
        if (err) {
            // Unknown paths fall back to the single page app entry point.
            return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err2, html) => {
                if (err2) return fail(res, 404, 'Not found');
                res.writeHead(200, { 'Content-Type': MIME['.html'], ...STATIC_HEADERS });
                res.end(html);
            });
        }
        res.writeHead(200, {
            'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
            ...STATIC_HEADERS,
        });
        res.end(data);
    });
}

function sse(req, res) {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    const send = (event, data) => {
        if (res.writableEnded) return;
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    // A stream outlives the request that opened it, so its session is checked again on every
    // ping: Sign out everywhere or a new password ends open log and job streams too.
    // Every 4 seconds, not 20: when Firefox sees the network change it closes any connection
    // that carries nothing in the next 5 seconds, and it does not reopen an event stream it
    // closed that way. A ping inside that window keeps the stream, at a few bytes a time.
    const token = requestToken(req);
    const keepAlive = setInterval(() => {
        if (res.writableEnded) return;
        if (authRequired() && !validateSession(token)) return res.end();
        res.write(': ping\n\n');
    }, 4_000);
    const close = () => clearInterval(keepAlive);
    req.on('close', close);
    res.on('close', close);
    // A caller that awaited something first may register after the browser already left;
    // 'close' has fired by then and would never fire again, so run it at once.
    return { send, onClose: (fn) => (req.destroyed || res.destroyed ? fn() : req.on('close', fn)) };
}

// -------------------------------------------------------------- apply logic --

/**
 * Writes the generated kaspad args + published-port override and restarts the
 * node so both take effect. Everything the UI changes about the node funnels
 * through here so the on-disk state and the running container cannot drift.
 */
/**
 * What in the stack is currently asking the node for a listener. The gRPC and
 * wRPC-Borsh listeners follow these, so every path that writes the node's args
 * reads them from here rather than from a stored switch.
 */
function nodeSiblings() {
    const appsCfg = apps.loadAppsConfig();
    return {
        mining: bridge.loadBridgeConfig().enabled === true,
        indexer: Boolean(appsCfg.kachat?.enabled),
        bot: Boolean(appsCfg.bot?.enabled),
        // The mainnet Usernames server, from install to uninstall (KQS-016).
        names: readEnvFile().KACHAT_NAMES_NEEDS_NODE === '1',
        // Kaspad gRPC published on a name (experimental): nginx dials the gRPC listener.
        grpcPublished: nginx.grpcNames(loadProxies()).length > 0,
    };
}

/**
 * Bring the node's in-container listeners in line with what the enabled
 * services need, restarting it only if that actually changed the args. This is
 * how switching on the miner, indexer or bot turns its gRPC / wRPC-Borsh
 * listener on -- and how doing so touches the node only when the listener was
 * not already there.
 */
async function ensureNodeListeners(onLine = () => {}) {
    const cfg = loadNodeConfig();
    writeArgsFile(cfg, nodeSiblings());
    if (argsDrifted()) {
        onLine("Bringing the node's listeners in line with the services that need them.");
        await applyNodeConfig(cfg, onLine);
    }
}

/**
 * Whether `container`'s kaspad is rebuilding its UTXO index (sync-progress.js
 * INDEX_REBUILD_LINE): read from the log itself rather than the trackers, which may
 * not have caught up yet just after the panel starts.
 */
async function rebuildingIndex(container) {
    const state = await dockerctl.containerState(container).catch(() => null);
    if (!state?.running) return false;
    return rebuildingInTail(await dockerctl.logs(container, 5));
}

// Node restarts held back while that node rebuilds its index: container -> { title, run }.
// Only the newest per node: each run reads the saved settings when it starts.
const heldNodeApply = new Map();
let heldNodeTimer = null;

/**
 * Saves the restart a settings change needs for when the rebuild is over, then starts it
 * as a job of its own. In memory: a panel restart meanwhile finds the args drifted at
 * boot and comes back through here.
 */
function holdUntilRebuilt(container, title, run, onLine = () => {}) {
    heldNodeApply.set(container, { title, run });
    onLine(
        'The node is rebuilding its UTXO index, which the first start on kaspad v2.3.0 does once. ' +
            'Restarting it now would start that over, so the new settings are saved and applied by themselves when it finishes.',
    );
    if (heldNodeTimer) return;
    heldNodeTimer = setInterval(async () => {
        if (jobs.busy || replacing) return;
        for (const [held, { title: t, run: r }] of heldNodeApply) {
            if (await rebuildingIndex(held).catch(() => true)) continue;
            heldNodeApply.delete(held);
            startJob(t, r);
            break; // one job per tick
        }
        if (!heldNodeApply.size) {
            clearInterval(heldNodeTimer);
            heldNodeTimer = null;
        }
    }, 30_000);
    heldNodeTimer.unref?.();
}

async function applyNodeConfig(cfg, onLine = () => {}) {
    const args = writeArgsFile(cfg, nodeSiblings());
    // The mainnet Usernames server dials the node's own Borsh port, whatever the
    // indexer's settings say (KQS-016).
    if (String(readEnvFile().KACHAT_NAMES_NODE_PORT ?? '') !== String(ports(cfg).borsh)) {
        updateEnvFile({ KACHAT_NAMES_NODE_PORT: String(ports(cfg).borsh) });
    }
    const mappings = renderPortsOverride(cfg);
    rpc.setUrl(`ws://${KASPAD_SERVICE}:${ports(cfg).json}`);

    onLine(`kaspad arguments: ${args.join(' ')}`);
    onLine(`Published ports: ${mappings.length ? mappings.join(', ') : 'none (internal only)'}`);

    // Regenerate proxy configs too: they embed kaspad's port numbers, which
    // change when the network does.
    nginx.writeAll(loadProxies(), cfg, renderOptions());

    // A stopped node stays stopped. Everything above this point is on disk,
    // and kaspad reads it when it next boots, so changing settings is never a
    // back door that starts a node somebody switched off -- nor one that has
    // never been started at all, which is how every fresh install begins.
    const state = await dockerctl.containerState(dockerctl.KASPAD_CONTAINER);
    if (!state.running) {
        onLine(
            state.exists
                ? 'The node is stopped, so this is saved and applies the moment you start it.'
                : 'The node has not been started yet, so this applies the moment you start it.',
        );
        await reloadProxyIfRunning(onLine);
        return { args, mappings };
    }
    // Recreating the node mid-rebuild would throw the rebuild away.
    if (await rebuildingIndex(dockerctl.KASPAD_CONTAINER)) {
        holdUntilRebuilt(
            dockerctl.KASPAD_CONTAINER,
            'Apply the node settings saved during the UTXO index rebuild',
            (line) => applyNodeConfig(loadNodeConfig(), line),
            onLine,
        );
        await reloadProxyIfRunning(onLine);
        return { args, mappings, held: true };
    }

    onLine('Recreating the kaspad container...');
    await dockerctl.compose(['up', '-d', '--force-recreate', KASPAD_SERVICE], { onLine, timeoutMs: 10 * 60_000 });
    // The container now matches the file; remember that so a manager restart
    // does not decide the node needs recreating again.
    recordAppliedArgs();
    syncProgress.reset();

    await reloadProxyIfRunning(onLine);

    // The bridge's config embeds kaspad's gRPC port, which moves when the
    // network changes, and it holds a gRPC connection that a kaspad restart
    // breaks. Rewrite and bounce it whenever the node is reconfigured.
    const miningCfg = bridge.loadBridgeConfig();
    bridge.writeBridgeFiles(miningCfg, cfg);
    // Only if it is actually running. The saved 'enabled' flag survives the
    // switch being turned off -- that is the point of it -- so restarting on
    // the flag would start a bridge somebody had stopped, as a side effect of
    // editing an unrelated node setting.
    if ((await dockerctl.containerState(dockerctl.BRIDGE_CONTAINER)).running) {
        onLine('Restarting the stratum bridge against the reconfigured node...');
        await dockerctl
            .compose(['up', '-d', '--no-deps', '--force-recreate', 'bridge'], {
                onLine,
                profile: 'mining',
                timeoutMs: 10 * 60_000,
            })
            .catch((err) => onLine(`Bridge restart failed: ${err.message}`));
    } else if (miningCfg.enabled) {
        onLine('The stratum bridge is stopped, so it picks up the new node settings when you start it.');
    }

    return { args, mappings };
}

const APPLIED_ARGS_FILE = path.join(CONF_DIR, 'kaspad-applied.json');

const argsHash = () =>
    crypto.createHash('sha256').update(fs.readFileSync(KASPAD_ARGS_FILE, 'utf8')).digest('hex');

/** True when the args on disk are not what the running container was built with. */
function argsDrifted() {
    try {
        const applied = JSON.parse(fs.readFileSync(APPLIED_ARGS_FILE, 'utf8'));
        return applied.hash !== argsHash();
    } catch {
        // No record at all: either a fresh install or an older one. Treat as
        // drifted so the node is brought in line exactly once.
        return true;
    }
}

function recordAppliedArgs() {
    try {
        writeFileAtomic(APPLIED_ARGS_FILE, `${JSON.stringify({ hash: argsHash(), at: new Date().toISOString() }, null, 2)}\n`);
    } catch (err) {
        log(`could not record applied kaspad arguments: ${err.message}`);
    }
}

/**
 * Whether the node is far enough along for the services that depend on it.
 *
 * The stratum bridge and the K-Digital-Freedom-Indexer both read live chain data: started
 * against a syncing node they either serve stale work to miners or index a
 * chain that is not there yet. The panel greys them out for the same reason,
 * but the check lives here too -- the UI is a courtesy, this is the rule.
 */
async function nodeReadiness() {
    const [state, snapshot] = await Promise.all([
        dockerctl.containerState(dockerctl.KASPAD_CONTAINER),
        nodeSnapshot(),
    ]);
    const synced = Boolean(snapshot.sync?.isSynced ?? snapshot.info?.isSynced ?? false);
    const running = Boolean(state.running);

    let reason = null;
    if (!running) reason = 'The node is not running.';
    else if (!snapshot.reachable) reason = 'The node is still starting up and is not answering yet.';
    else if (!synced) reason = 'The node is still syncing with the network.';

    return { running, rpcReachable: snapshot.reachable, synced, ready: running && snapshot.reachable && synced, reason };
}

// Sentences for the settings this node's kaspad cannot start with (kaspad-args NODE_OPTION_MIN).
const optionVersionErrors = (cfg, version) =>
    unsupportedOptions(cfg, version).map(
        ({ what, min }) => `${what} needs kaspad ${min} or newer, and this node is on ${version}. Update the node first (Updates tab).`,
    );

function sanitizeNodeConfig(input) {
    const errors = [];
    const cfg = structuredClone(DEFAULT_NODE_CONFIG);

    if (!NETWORKS[input.network]) errors.push(`Unknown network "${input.network}".`);
    else cfg.network = input.network;

    for (const key of Object.keys(cfg.flags)) cfg.flags[key] = Boolean(input.flags?.[key]);
    if (cfg.flags.covenantIndex && !cfg.flags.utxoindex) errors.push('The covenant index needs the UTXO index on.');

    // Each port is one level: off / local / public. P2P and wRPC-JSON cannot be
    // off (the node and this panel need them), so they settle at local instead.
    const LEVELS = new Set(['off', 'local', 'public']);
    const PINNED = new Set(['p2p', 'json']);
    for (const key of Object.keys(cfg.expose)) {
        let want = String(input.expose?.[key] ?? cfg.expose[key]).trim();
        if (!LEVELS.has(want)) {
            errors.push(`Port ${key} must be off, local or public.`);
            want = cfg.expose[key];
        }
        if (PINNED.has(key) && want === 'off') want = 'local';
        cfg.expose[key] = want;
    }

    const t = input.tuning ?? {};
    const intField = (name, value, min, max, fallback) => {
        if (value === null || value === undefined || `${value}`.trim() === '') return fallback;
        const n = Number(value);
        if (!Number.isInteger(n) || n < min || n > max) {
            errors.push(`${name} must be a whole number between ${min} and ${max}.`);
            return fallback;
        }
        return n;
    };
    cfg.tuning.logLevel = ['off', 'error', 'warn', 'info', 'debug', 'trace'].includes(t.logLevel) ? t.logLevel : 'info';
    cfg.tuning.outpeers = intField('Outbound peers', t.outpeers, 1, 1000, 8);
    cfg.tuning.maxinpeers = intField('Max inbound peers', t.maxinpeers, 0, 10_000, 128);
    cfg.tuning.rpcmaxclients = intField('Max RPC clients', t.rpcmaxclients, 1, 10_000, 128);
    cfg.tuning.maxTrackedAddresses = intField('Max tracked addresses', t.maxTrackedAddresses, 0, 100_000_000, 0);
    cfg.tuning.asyncThreads = t.asyncThreads ? intField('Async threads', t.asyncThreads, 1, 512, null) : null;

    const ramScale = Number(t.ramScale ?? 1);
    if (!Number.isFinite(ramScale) || ramScale < 0.1 || ramScale > 10) errors.push('RAM scale must be between 0.1 and 10.');
    else cfg.tuning.ramScale = ramScale;

    if (t.retentionPeriodDays === null || t.retentionPeriodDays === undefined || `${t.retentionPeriodDays}`.trim() === '') {
        cfg.tuning.retentionPeriodDays = null;
    } else {
        const days = Number(t.retentionPeriodDays);
        if (!Number.isFinite(days) || days < 1) errors.push('Retention period must be at least 1 day.');
        else cfg.tuning.retentionPeriodDays = days;
    }

    const preset = String(t.rocksdbPreset || '').trim();
    if (preset && !['default', 'hdd', 'lowio'].includes(preset)) errors.push(`"${preset}" is not a database disk mode kaspad knows.`);
    cfg.tuning.rocksdbPreset = preset;

    const p = input.peering ?? {};
    const ip = String(p.externalip || '').trim();
    if (ip && !/^[0-9a-fA-F.:]+(:\d{1,5})?$/.test(ip)) errors.push('External IP is not a valid address.');
    cfg.peering.externalip = ip;
    cfg.peering.externalipAuto = Boolean(p.externalipAuto);

    const ua = String(p.uacomment || '').trim();
    if (ua && !/^[\w .:/+-]{1,64}$/.test(ua)) errors.push('User agent comment may only contain letters, digits and . : / + - _');
    cfg.peering.uacomment = ua;

    const peerList = (list, label) =>
        (Array.isArray(list) ? list : [])
            .map((v) => String(v).trim())
            .filter(Boolean)
            .filter((v) => {
                if (/^[0-9a-zA-Z.:\[\]-]{1,64}(:\d{1,5})?$/.test(v)) return true;
                errors.push(`${label} entry "${v}" is not a valid address.`);
                return false;
            });
    cfg.peering.connectPeers = peerList(p.connectPeers, 'Connect-only peer');
    cfg.peering.addPeers = peerList(p.addPeers, 'Additional peer');

    cfg.extraArgs = (Array.isArray(input.extraArgs) ? input.extraArgs : [])
        .map((v) => String(v).trim())
        .filter(Boolean)
        .filter((v) => {
            // Extra args are appended verbatim to the args file. Requiring the
            // `--flag` / `--flag=value` shape keeps a stray value from being
            // read as a positional argument.
            if (/^--[a-z0-9-]+(=[^\s]*)?$/i.test(v)) return true;
            errors.push(`Extra argument "${v}" must look like --flag or --flag=value.`);
            return false;
        });

    return { cfg, errors };
}

// ------------------------------------------------------------------ routes --

const routes = [];
const route = (method, pattern, handler, { auth = true } = {}) =>
    routes.push({ method, pattern, handler, auth });

route(
    'GET',
    /^\/healthz$/,
    async (req, res) => {
        sendJson(res, 200, { ok: true });
        healthzAnswered(req);
    },
    { auth: false },
);

// True when this request reached the panel through a reverse proxy rather than
// on the panel's own port. Our nginx vhost sets X-Forwarded-* headers on the way
// through; a browser hitting http://localhost:GUI_PORT directly sets none. It
// matters for one thing: stopping the proxy from a request that arrived through
// it tears down the route carrying the reply, so the page hangs on "Stopping..."
// forever. The panel warns first, and needs to know when to.
const reachedViaProxy = (req) =>
    Boolean(req.headers['x-forwarded-for'] || req.headers['x-forwarded-proto'] || req.headers['x-forwarded-host']);

// The panel's own address, bypassing any proxy -- where to send someone so they
// can turn the proxy back on after stopping it. GUI_PORT is the port compose
// published this container on.
const panelDirectUrl = () => `http://localhost:${process.env.GUI_PORT || '8080'}`;

route(
    'GET',
    /^\/api\/session$/,
    async (req, res) => {
        // Opening the panel renews the sign-in cookie, so the browser never drops it.
        const secure = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
        const cookie = authConfigured() ? refreshedCookie(req, { secure }) : null;
        sendJson(
            res,
            200,
            {
                // A password is always required (KQS-001). `needsSetup`: none is set
                // yet, so the panel shows only its set-password screen.
                required: true,
                needsSetup: !authConfigured(),
                // Docker Desktop: where the one-time code for the first password is (setupCode).
                setupCodeFile: (await setupCodeNeeded()) ? (setupCode(), SETUP_CODE_HOST) : null,
                authenticated: Boolean(cookie),
                // A stored hash that cannot be verified would otherwise present as
                // "your password is wrong", forever.
                passwordUnusable: passwordUnusable(),
                panelVersion: PANEL_VERSION,
                // So the UI can warn before stopping the proxy would disconnect it.
                viaProxy: reachedViaProxy(req),
                directUrl: panelDirectUrl(),
            },
            cookie ? { 'Set-Cookie': cookie } : {},
        );
    },
    { auth: false },
);

route(
    'POST',
    /^\/api\/login$/,
    async (req, res) => {
        const body = await readBody(req);
        if (!authConfigured()) return fail(res, 409, 'No password is set yet. Set one first.');
        // Throttled (KQS-005): 5 wrong tries lock this client out for a minute.
        const key = clientKey(req);
        const wait = loginBlockedFor(key);
        if (wait) return fail(res, 429, `Too many wrong passwords. Try again in ${wait} s.`);
        // The lock-out is checked again inside the slot, so parallel requests are counted too.
        const r = await attemptPassword(key, String(body.password ?? ''));
        if (r.busy) return fail(res, 429, 'Busy checking other sign-ins. Try again in a moment.');
        if (r.wait) return fail(res, 429, `Too many wrong passwords. Try again in ${r.wait} s.`);
        if (!r.ok) {
            // Held back so the endpoint is not a fast password oracle, longer while the panel
            // as a whole is seeing a burst of wrong answers (KQS-017).
            await new Promise((done) => setTimeout(done, r.hold));
            return fail(res, 401, 'Incorrect password.');
        }
        const { token } = issueSession();
        const secure = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(token, { secure }) });
    },
    { auth: false },
);

/**
 * The password asked for again, checked the way sign-in checks it: the same per-client
 * lock-out, the same queue and the same held-back wrong answer (KQS-005, KQS-017), so a
 * session cannot be turned into a fast way to guess it. Answers the request itself and
 * returns false when it is not the password.
 */
async function confirmPassword(req, res, password) {
    return confirmSecret(req, res, (key) => attemptPassword(key, String(password ?? '')), 'That is not the current password.');
}

/**
 * confirmPassword for any secret: `attempt(key)` is auth's attemptPassword or attemptSecret
 * for it, `wrong` is what a wrong one is told (with 403). The first password's setup code
 * comes here too (audit X3).
 */
async function confirmSecret(req, res, attempt, wrong) {
    const key = clientKey(req);
    const wait = loginBlockedFor(key);
    if (wait) {
        fail(res, 429, `Too many wrong passwords. Try again in ${wait} s.`);
        return false;
    }
    const r = await attempt(key);
    if (r.busy) {
        fail(res, 429, 'Busy checking other sign-ins. Try again in a moment.');
        return false;
    }
    if (r.wait) {
        fail(res, 429, `Too many wrong passwords. Try again in ${r.wait} s.`);
        return false;
    }
    if (!r.ok) {
        await new Promise((done) => setTimeout(done, r.hold));
        // 403, not 401: 401 means "signed out" to the page, and this session is still good.
        fail(res, 403, wrong);
        return false;
    }
    return true;
}

route(
    'POST',
    /^\/api\/logout$/,
    async (req, res) => {
        revokeSession(requestToken(req));
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookie() });
    },
    { auth: false },
);

// Ends every session on every browser, then signs this one back in (KQS-018). Changing the
// password does the same by itself: sessions are bound to the stored hash.
route('POST', /^\/api\/auth\/signout-all$/, async (req, res) => {
    revokeAllSessions();
    const { token } = issueSession();
    const secure = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(token, { secure }) });
});

// The machine, not the node: disk, memory, and which containers are up. Kept
// off /api/status because that one is polled constantly by every screen, and
// this walks the filesystem and shells out to the daemon. The Overview page
// polls it on its own, only while it is on screen.
// --- BlockDAG view (Overview) ---------------------------------------------------------------
// The newest blocks, for Overview's live BlockDAG picture: each block's hash, direct parents,
// selected parent, blue score and the reds it merged. Only while the node is running and fully
// synced (a syncing node's tips are history, and asking it for blocks only slows it down);
// otherwise { available: false, reason }. `since` is where the last answer left off (`next`).
const dagReadyCache = new Map();

async function dagReady(client) {
    const hit = dagReadyCache.get(client);
    if (hit && Date.now() - hit.at < 5000) return hit;
    let out;
    try {
        const s = await client.call('getSyncStatus', {}, 3000);
        out = s?.isSynced ? { ok: true } : { ok: false, reason: 'syncing' };
    } catch {
        out = { ok: false, reason: 'down' };
    }
    out.at = Date.now();
    dagReadyCache.set(client, out);
    return out;
}

/** One block as the browser draws it; wRPC (parentsByLevel) and gRPC-style (parents) headers both. */
function dagBlock(b) {
    const h = b?.header ?? {};
    const v = b?.verboseData ?? {};
    const hash = v.hash ?? h.hash;
    if (!hash) return null;
    const parents = Array.isArray(h.parentsByLevel)
        ? (h.parentsByLevel[0] ?? [])
        : (h.parents?.[0]?.parentHashes ?? []);
    return {
        h: hash,
        p: parents,
        s: v.selectedParentHash ?? null,
        b: Number(h.blueScore ?? v.blueScore ?? 0),
        r: v.mergeSetRedsHashes ?? [],
    };
}

route('GET', /^\/api\/dag\/blocks$/, async (req, res, match, url) => {
    // ?net=testnet reads the testnet node the Testnet view shows (?chain=testnet-10|testnet-14).
    const client = url.searchParams.get('net') === 'testnet' ? testnetChain.rpcFor(chainFrom(url)) : rpc;
    const ready = await dagReady(client);
    if (!ready.ok) return sendJson(res, 200, { available: false, reason: ready.reason });
    let since = url.searchParams.get('since') || '';
    try {
        if (!/^[0-9a-f]{64}$/.test(since)) {
            // First call: start from the sink; the next poll brings what came after it.
            const info = await client.call('getBlockDagInfo', {}, 4000);
            since = info?.sink ?? info?.virtualParentHashes?.[0] ?? info?.tipHashes?.[0] ?? '';
            return sendJson(res, 200, { available: true, blocks: [], next: since || null });
        }
        const r = await client.call('getBlocks', { lowHash: since, includeBlocks: true, includeTransactions: false }, 6000);
        const blocks = (r?.blocks ?? []).map(dagBlock).filter(Boolean).slice(-400);
        // Carry on from a block a few blue scores behind the newest, so blocks mined beside the
        // newest ones still come in next time (the browser drops the repeats).
        const top = Math.max(0, ...blocks.map((b) => b.b));
        const back = blocks.filter((b) => b.b <= top - 5).reduce((best, b) => (!best || b.b > best.b ? b : best), null);
        const newest = back ?? blocks.reduce((best, b) => (!best || b.b > best.b ? b : best), null);
        sendJson(res, 200, { available: true, blocks, next: newest?.h ?? since });
    } catch {
        // A starting point the node no longer knows (pruned, reorged away): start over.
        sendJson(res, 200, { available: true, blocks: [], next: null });
    }
});

route('GET', /^\/api\/host$/, async (req, res) => {
    sendJson(res, 200, await host.snapshot());
});

/**
 * The node's RPC snapshot for the status poll, without waiting out a node that cannot answer:
 * a stopped container or one that started seconds ago answers "not reachable" at once, and a
 * failed getInfo is remembered for 5 s instead of reconnecting on every poll (each try could
 * hold the request for a 6 s connect plus an 8 s call while the node restarts).
 */
const snapshotDown = new Map(); // client -> { until, snap }
const STARTUP_GRACE_MS = 10_000;
async function statusSnapshot(state, client = rpc) {
    const blank = (error) => ({ reachable: false, info: null, dag: null, sync: null, peers: null, error });
    if (!state.running) return blank('The node is not running.');
    const started = Date.parse(state.startedAt || '');
    if (Number.isFinite(started) && Date.now() - started < STARTUP_GRACE_MS) return blank('The node is starting.');
    const down = snapshotDown.get(client);
    if (down && Date.now() < down.until) return down.snap;
    const snap = await nodeSnapshot(client);
    if (snap.reachable) snapshotDown.delete(client);
    else snapshotDown.set(client, { until: Date.now() + 5000, snap });
    return snap;
}

// Signs of life during a UTXO index rebuild, when kaspad itself logs and answers nothing
// (lib/index-rebuild.js): the index's size over time, the node's CPU and disk writes.
const mainnetRebuild = createRebuildMonitor(dockerctl.KASPAD_CONTAINER, 'mainnet');

/** The sync snapshot, its `indexRebuild` filled in with what the monitor sees. */
function withRebuildProgress(sync, monitor, { running, bytes, synced, version }) {
    const progress = monitor.observe({
        rebuild: running ? (sync?.indexRebuild ?? null) : null,
        bytes: Number.isFinite(bytes) ? bytes : null,
        synced,
        version,
    });
    if (!progress || !sync?.indexRebuild) return sync;
    return { ...sync, indexRebuild: { ...sync.indexRebuild, ...progress } };
}

route('GET', /^\/api\/status$/, async (req, res) => {
    const cfg = loadNodeConfig();
    const state = await dockerctl.containerState(dockerctl.KASPAD_CONTAINER);
    const [snapshot, version, published] = await Promise.all([
        statusSnapshot(state),
        updater.runningVersion(),
        dockerctl.publishedPorts(dockerctl.KASPAD_CONTAINER),
    ]);
    // Both slow (seconds to tens of seconds); answered from the last value, refreshed behind.
    const disk = dockerctl.diskUsageCached();
    // Exact bytes, split into the part pruning drops and the part it does not.
    const breakdown = dockerctl.dataBreakdownCached();

    const peers = Array.isArray(snapshot.peers?.peerInfo) ? snapshot.peers.peerInfo : [];
    const inbound = peers.filter((p) => p.isOutbound === false).length;
    const synced = Boolean(snapshot.sync?.isSynced ?? snapshot.info?.isSynced ?? false);
    const sync = withRebuildProgress(syncProgress.snapshot({ synced }), mainnetRebuild, {
        running: state.running,
        bytes: breakdown?.utxoindex,
        synced,
        version: version?.version,
    });

    sendJson(res, 200, {
        container: state,
        rpc: {
            reachable: snapshot.reachable,
            error: snapshot.error,
            info: snapshot.info,
            dag: snapshot.dag,
            synced: snapshot.sync?.isSynced ?? snapshot.info?.isSynced ?? null,
        },
        // Reconstructed from kaspad's log: RPC reports blockCount 0 for the
        // whole header and UTXO-set phases, so it cannot answer "how far along".
        sync,
        peers: { total: peers.length, inbound, outbound: peers.length - inbound },
        // Inbound peers are the honest signal that the P2P port is reachable
        // from the internet: nobody can dial in if it is closed.
        p2pReachable: peers.length ? inbound > 0 : null,
        // Drives whether the panel unlocks Mining and KaChat.
        ready: state.running && snapshot.reachable && Boolean(snapshot.sync?.isSynced ?? snapshot.info?.isSynced ?? false),
        bootId: BOOT_ID,
        version,
        network: cfg.network,
        ports: ports(cfg),
        publicPorts: publicPorts(cfg),
        portMatrix: portMatrix(cfg, nodeSiblings()),
        published,
        disk,
        // The volume split by what is in it. The UTXO index is worth showing on
        // its own because it is the part pruning never touches, so it explains
        // why the total does not drop as far as someone might expect.
        dataSplit: breakdown && {
            consensusBytes: breakdown.consensus ?? null,
            utxoindexBytes: breakdown.utxoindex ?? null,
        },
        // When the node next throws away old block data, and what the last one
        // did to the volume.
        pruning: pruning.pruningStatus({
            network: cfg.network,
            sinkBlueScore: Number(snapshot.sinkBlueScore?.blueScore ?? NaN),
            pruningPointHash: snapshot.dag?.pruningPointHash ?? null,
            pruningPointBlueScore: Number(snapshot.pruningPointBlueScore ?? NaN),
            consensusBytes: breakdown?.consensus ?? null,
            blockCount: Number(snapshot.dag?.blockCount ?? NaN),
            synced: Boolean(snapshot.sync?.isSynced ?? snapshot.info?.isSynced ?? false),
        }),
        job: jobs.snapshot(),
    });
});

route('GET', /^\/api\/update\/releases$/, async (req, res, match, url) => {
    try {
        sendJson(res, 200, { releases: await updater.listReleases({ force: url.searchParams.get('force') === '1' }) });
    } catch (err) {
        fail(res, 502, err.message);
    }
});

route('GET', /^\/api\/config$/, async (req, res) => {
    const cfg = loadNodeConfig();
    sendJson(res, 200, {
        config: cfg,
        networks: Object.fromEntries(Object.entries(NETWORKS).map(([k, v]) => [k, { ...v }])),
        argsPreview: ['--appdir=/data', '--yes', '--utxoindex', ...buildArgs(cfg)],
        nodeVersion: pinnedNodeVersion(readEnvFile()),
        optionMin: NODE_OPTION_MIN,
        locked: {
            utxoindex: 'Always enabled by the container entrypoint.',
            json: 'wRPC JSON always listens inside the stack; the toggle only publishes it to the host.',
        },
    });
});

route('PUT', /^\/api\/config$/, async (req, res) => {
    const body = await readBody(req);
    const { cfg, errors } = sanitizeNodeConfig(body.config ?? {});
    // Testnet-10 has its own node on the Testnet view. Running this one on it too clashes
    // with that node's ports; a node already on testnet-10 from before may stay there.
    if (cfg.network === 'testnet-10' && loadNodeConfig().network !== 'testnet-10') {
        errors.push('Testnet 10 runs on its own node now. Use the Testnet view for it.');
    }
    // Testnet 14 was only ever the testnet node's, on kaspad builds of its own.
    if (cfg.network === 'testnet-14') errors.push('Testnet 14 runs on the testnet node. Use the Testnet view for it.');
    errors.push(...optionVersionErrors(cfg, pinnedNodeVersion(readEnvFile())));
    if (errors.length) return fail(res, 400, 'The configuration has problems.', { details: errors });

    saveNodeConfig(cfg);
    const job = startJob('Apply node configuration', (onLine) => applyNodeConfig(cfg, onLine));
    // The auto-follow flag may have just changed; (re)arm the watcher to match.
    scheduleExternalIpWatch(log);
    sendJson(res, 202, { ok: true, jobId: job.id, config: cfg });
});

// ---- KaChat automatic backup (Export/Import tab) --------------------------------
// One combined, importable file per run (Posts DB + full chat store), written nightly at
// 00:00 server time to an operator-chosen host path via a docker helper (see lib/backup.js).
route('GET', /^\/api\/kachat\/backup$/, async (req, res) => {
    sendJson(res, 200, backup.status());
});

// Mounted drives/folders on the host, so the UI can offer a pick-list (no manual path typing).
route('GET', /^\/api\/kachat\/backup\/drives$/, async (req, res) => {
    sendJson(res, 200, { drives: await backup.listDrives() });
});

route('PUT', /^\/api\/kachat\/backup$/, async (req, res) => {
    const body = await readBody(req);
    const enabled = !!body.enabled;
    const dest = typeof body.dest === 'string' ? body.dest.trim() : '';
    const keep = Math.max(1, Math.min(365, Number(body.keep) || 14));
    if (enabled && !dest) return fail(res, 400, 'Choose a destination folder for the backups.');
    if (dest && !dest.startsWith('/')) {
        return fail(res, 400, 'Destination must be an absolute host path, e.g. /media/you/drive/kachat-backups.');
    }
    if (dest && backup.destProblem(dest)) return fail(res, 400, backup.destProblem(dest));
    backup.saveConfig({ enabled, dest, keep });
    backup.scheduleBackup(log, { deferWhile: () => jobs.busy || Boolean(replacing) });
    sendJson(res, 200, backup.status());
});

route('POST', /^\/api\/kachat\/backup\/run$/, async (req, res) => {
    const cfg = backup.loadConfig();
    if (!cfg.dest) return fail(res, 400, 'Set and save a destination folder first.');
    if (backup.busy()) return fail(res, 409, `${backup.status().restoring ? 'A restore' : 'A backup'} is already running.`);
    // An update or stop in the queue could take the database away mid-dump.
    if (jobs.busy || jobs.pending.length) {
        return fail(res, 409, 'The Update Queue is busy. Back up once it has finished (System, Update Queue).');
    }
    // Fire-and-forget: a full backup can take a while; the UI polls GET /api/kachat/backup.
    backup.runBackup(log).catch((e) => log(`[backup] ${e.message}`));
    sendJson(res, 202, { started: true });
});

route('POST', /^\/api\/kachat\/backup\/restore$/, async (req, res) => {
    const body = await readBody(req);
    const filePath = typeof body.path === 'string' ? body.path.trim() : '';
    if (backup.fileProblem(filePath)) return fail(res, 400, backup.fileProblem(filePath));
    const [db, chat] = await Promise.all([
        dockerctl.containerState('kaspa-node-kachat-db'),
        dockerctl.containerState('kaspa-node-kachat'),
    ]);
    if (!db.running || !chat.running) return fail(res, 409, 'Start KaChat first. A restore writes into its database and chat store.');
    if (backup.busy()) return fail(res, 409, `${backup.status().restoring ? 'A restore' : 'A backup'} is already running.`);
    // A restore stops and restarts the indexer; an update or rebuild in the queue could
    // recreate its database container in the middle of it (audit #4).
    const queued = [...(jobs.busy ? [jobs.snapshot()] : []), ...jobs.pending].map((j) => j.name);
    if (queued.length) {
        return fail(res, 409, 'The Update Queue is busy. A restore stops and restarts the indexer, so wait for it to finish first (System, Update Queue).', { details: queued });
    }
    try {
        const result = await backup.restoreBackup(filePath, log);
        sendJson(res, 200, result);
    } catch (e) {
        // The page says "Restore failed:" itself.
        fail(res, 500, e.message);
    }
});

/** This connection's public address, for the "Use current IP" button. */
route('GET', /^\/api\/node\/external-ip$/, async (req, res) => {
    const ip = await network.publicIp();
    if (!ip) return fail(res, 502, 'Could not work out this connection\'s public address.');
    sendJson(res, 200, { ip });
});

/** The handful of settings the "How to go public" wizard switches on. */
route('GET', /^\/api\/node\/go-public$/, async (req, res) => {
    const cfg = loadNodeConfig();
    const lan = await network.primaryLanAddress().catch(() => null);
    sendJson(res, 200, {
        port: ports(cfg).p2p,
        p2pPublic: cfg.expose.p2p === 'public',
        externalip: cfg.peering.externalip || '',
        externalipAuto: Boolean(cfg.peering.externalipAuto),
        lan: lan?.ip ?? null,
    });
});

/**
 * Keeps the address kaspad advertises to peers in step with a changing
 * connection -- dynamic DNS for --externalip.
 *
 * Off unless the node asks for it. When on, it rechecks the public address on a
 * timer and, only when it has actually changed, rewrites externalip and
 * restarts the node. The restart is real work, so it runs through the job
 * console like any other node change, and the "only on change" guard is what
 * stops it bouncing the node every quarter hour for nothing.
 */
let externalIpTimer = null;
const EXTERNAL_IP_INTERVAL_MS = 15 * 60_000;

function scheduleExternalIpWatch(log = () => {}) {
    if (externalIpTimer) clearInterval(externalIpTimer);
    externalIpTimer = null;
    if (!loadNodeConfig().peering?.externalipAuto) return;

    const tick = async () => {
        const cfg = loadNodeConfig();
        if (!cfg.peering?.externalipAuto) return;
        const ip = await network.publicIp().catch(() => null);
        if (!ip || ip === cfg.peering.externalip) return;
        // Something else is mid-job, a backup or restore runs, or the panel is being replaced.
        // Persist nothing and leave the difference in place, so the next tick sees it still
        // needs doing and retries.
        if (jobs.busy || replacing || backup.busy()) return;

        const was = cfg.peering.externalip || '(none)';
        cfg.peering.externalip = ip;
        saveNodeConfig(cfg);
        startJob(`External IP changed (${was} → ${ip}): updating the node`, (onLine) => applyNodeConfig(cfg, onLine));
        log(`external-ip: ${was} -> ${ip}`);
    };

    externalIpTimer = setInterval(() => tick().catch(() => {}), EXTERNAL_IP_INTERVAL_MS);
    externalIpTimer.unref?.();
    tick().catch(() => {}); // once now, so enabling it takes effect immediately
}

route('POST', /^\/api\/ports\/(p2p|grpc|borsh|json)$/, async (req, res, match) => {
    const key = match[1];
    const body = await readBody(req);
    const wanted = {
        local: typeof body.local === 'boolean' ? body.local : undefined,
        public: typeof body.public === 'boolean' ? body.public : undefined,
    };
    if (wanted.local === undefined && wanted.public === undefined) {
        return fail(res, 400, 'Send local and/or public as booleans.');
    }

    const cfg = loadNodeConfig();
    const before = portMatrix(cfg).find((e) => e.key === key);

    // No refusal needed for a port a sibling depends on: turning it off here
    // only unpublishes the host mapping. The in-container listener the bridge
    // or indexer speaks to follows what needs it, so it stays bound regardless.
    const changes = setPortState(cfg, key, wanted);
    if (!changes.length) return sendJson(res, 200, { ok: true, unchanged: true });

    saveNodeConfig(cfg);
    const job = startJob(`${before.name} (${before.port})`, (onLine) => {
        for (const change of changes) onLine(change);
        return applyNodeConfig(cfg, onLine);
    });
    sendJson(res, 202, { ok: true, jobId: job.id, changes });
});

// The testnet nodes, one per chain (lib/testnets.js): Testnet 10's kaspad-testnet and Testnet
// 14's kaspad-testnet14, side by side. Every testnet route takes ?chain=testnet-10|testnet-14
// (the Testnet view's chain buttons), Testnet 10 when it names none. Each node has its own
// config (conf/node-testnet.json, node-testnet14.json) and ports override, so the Testnet view
// never touches -- or restarts -- the mainnet node, nor the other testnet's.
const KASPAD_TESTNET_CONTAINER = testnetSpec('testnet-10').container;
/** The testnet chain a request is about. */
const chainFrom = (url) => chainParam(url.searchParams.get('chain'));
// The Testnet 10 node's wRPC address (the testnet bot reads it too).
const testnetRpcUrl = (cfg = loadTestnetNodeConfig()) => `ws://kaspad-testnet:${ports(cfg).json}`;
// Per node: its own log-reconstructed sync progress (RPC reports blockCount 0 for the whole
// header and UTXO-set phases, so blocks/headers would sit at 0%), and its index rebuild (the
// testnet volume has no size breakdown: a rebuild shows CPU and disk writes only).
const testnetNodes = Object.fromEntries(
    allTestnets().map((t) => [t.chain, { spec: t, sync: createSyncTracker(t.container), rebuild: createRebuildMonitor(t.container, t.chain), startedAt: null }]),
);

route('GET', /^\/api\/status-testnet$/, async (req, res, match, url) => {
    const chain = chainFrom(url);
    const node = testnetNodes[chain];
    const cfg = loadTestnetNodeConfig(chain);
    const client = testnetChain.rpcFor(chain);
    const state = await dockerctl.containerState(node.spec.container);
    const [snapshot, published] = await Promise.all([
        statusSnapshot(state, client),
        dockerctl.publishedPorts(node.spec.container).catch(() => []),
    ]);
    const synced = Boolean(snapshot.sync?.isSynced ?? snapshot.info?.isSynced ?? false);
    const dag = snapshot.dag;
    // A recreated testnet node starts a fresh sync session.
    if (state.startedAt && state.startedAt !== node.startedAt) {
        if (node.startedAt !== null) node.sync.reset();
        node.startedAt = state.startedAt;
    }
    const peers = Array.isArray(snapshot.peers?.peerInfo) ? snapshot.peers.peerInfo : [];
    const inbound = peers.filter((p) => p.isOutbound === false).length;
    sendJson(res, 200, {
        testnet: true,
        chain,
        container: state,
        rpc: { reachable: snapshot.reachable, error: snapshot.error, info: snapshot.info, dag, synced },
        sync: withRebuildProgress(node.sync.snapshot({ synced }), node.rebuild, {
            running: state.running,
            bytes: null,
            synced,
            version: snapshot.info?.serverVersion ?? null,
        }),
        peers: { total: peers.length, inbound, outbound: peers.length - inbound },
        p2pReachable: peers.length ? inbound > 0 : null,
        ready: state.running && snapshot.reachable && synced,
        bootId: BOOT_ID,
        version: { version: snapshot.info?.serverVersion ?? null },
        network: cfg.network,
        ports: ports(cfg),
        portMatrix: portMatrix(cfg, { indexer: true }),
        published,
        disk: null,
        dataSplit: null,
        pruning: null,
    });
});

route('GET', /^\/api\/config-testnet$/, async (req, res, match, url) => {
    const chain = chainFrom(url);
    const cfg = loadTestnetNodeConfig(chain);
    sendJson(res, 200, {
        config: cfg,
        chain,
        // Every testnet, each on its own node (the chain buttons pick which one shows).
        networks: Object.fromEntries(TESTNETS.map((k) => [k, { ...NETWORKS[k] }])),
        argsPreview: ['--appdir=/data', '--yes', '--utxoindex', ...buildArgs(cfg, { indexer: true })],
        nodeVersion: pinnedNodeVersion(readEnvFile(), { testnet: chain }),
        optionMin: NODE_OPTION_MIN,
        testnet: true,
    });
});

route('PUT', /^\/api\/config-testnet$/, async (req, res, match, url) => {
    const chain = chainFrom(url);
    const spec = testnetSpec(chain);
    const body = await readBody(req);
    // Same validation as mainnet, on this node's chain whatever the form sent.
    const { cfg, errors } = sanitizeNodeConfig({ ...(body.config ?? {}), network: chain });
    errors.push(...optionVersionErrors(cfg, pinnedNodeVersion(readEnvFile(), { testnet: chain })));
    if (errors.length) return fail(res, 400, 'The configuration has problems.', { details: errors });
    // Published ports are managed from the Ports table; keep them.
    cfg.expose = loadTestnetNodeConfig(chain).expose ?? cfg.expose;
    saveTestnetNodeConfig(cfg);
    const job = startJob(`Apply ${spec.label} node configuration`, async (onLine) => {
        const args = writeTestnetArgsFile(cfg);
        renderTestnetPortsOverride(cfg);
        onLine(`kaspad (${chain}) arguments: ${args.join(' ')}`);
        const recreate = async (line) => {
            const state = await lifecycle.status(spec.nodeUnit).catch(() => null);
            if (state?.running) {
                line(`Recreating the ${spec.label} node with the new settings.`);
                await lifecycle.setRunning(spec.nodeUnit, true, line);
            } else {
                line(`The ${spec.label} node is not running; the settings apply when it starts.`);
            }
        };
        if (await rebuildingIndex(spec.container)) {
            holdUntilRebuilt(spec.container, `Apply the ${spec.label} node settings saved during the UTXO index rebuild`, recreate, onLine);
        } else {
            await recreate(onLine);
        }
    });
    sendJson(res, 202, { ok: true, jobId: job.id, config: cfg });
});

route('GET', /^\/api\/ports-testnet$/, async (req, res, match, url) => {
    const chain = chainFrom(url);
    const cfg = loadTestnetNodeConfig(chain);
    const published = await dockerctl.publishedPorts(testnetSpec(chain).container).catch(() => []);
    // The testnet indexer always dials wRPC Borsh, so that listener stays bound.
    sendJson(res, 200, { network: cfg.network, chain, portMatrix: portMatrix(cfg, { indexer: true }), published });
});

route('POST', /^\/api\/ports-testnet\/(p2p|grpc|borsh|json)$/, async (req, res, match, url) => {
    const chain = chainFrom(url);
    const spec = testnetSpec(chain);
    const key = match[1];
    const body = await readBody(req);
    const wanted = {
        local: typeof body.local === 'boolean' ? body.local : undefined,
        public: typeof body.public === 'boolean' ? body.public : undefined,
    };
    if (wanted.local === undefined && wanted.public === undefined) {
        return fail(res, 400, 'Send local and/or public as booleans.');
    }
    const cfg = loadTestnetNodeConfig(chain);
    const before = portMatrix(cfg).find((e) => e.key === key);
    const changes = setPortState(cfg, key, wanted);
    if (!changes.length) return sendJson(res, 200, { ok: true, unchanged: true });

    saveTestnetNodeConfig(cfg);
    const job = startJob(`${spec.label} ${before.name} (${before.port})`, async (onLine) => {
        for (const change of changes) onLine(change);
        renderTestnetPortsOverride(cfg);
        const recreate = async (line) => {
            const state = await lifecycle.status(spec.nodeUnit).catch(() => null);
            if (state?.running) {
                line(`Recreating the ${spec.label} node with the new ports.`);
                await lifecycle.setRunning(spec.nodeUnit, true, line);
            } else {
                line(`The ${spec.label} node is not running; the ports apply when it starts.`);
            }
        };
        // As for its settings (and mainnet's): recreating it mid-rebuild would throw the rebuild away.
        if (await rebuildingIndex(spec.container)) {
            holdUntilRebuilt(spec.container, `Apply the ${spec.label} node ports saved during the UTXO index rebuild`, recreate, onLine);
        } else {
            await recreate(onLine);
        }
    });
    sendJson(res, 202, { ok: true, jobId: job.id, changes });
});

route('POST', /^\/api\/node\/(start|stop|restart)$/, async (req, res, match) => {
    const action = match[1];
    const job = startJob(`${action} node`, async (onLine) => {
        if (action === 'start') {
            await dockerctl.compose(['up', '-d', KASPAD_SERVICE], { onLine });
            // It has just been created from the arguments file as it stands, so
            // record that. Otherwise the next manager restart reads drift that
            // is not there and recreates a node the user only just started.
            recordAppliedArgs();
            syncProgress.reset();
        } else if (action === 'stop') await dockerctl.compose(['stop', KASPAD_SERVICE], { onLine, timeoutMs: 5 * 60_000 });
        else {
            // Restart = stop + start, so it also records the applied args and starts a fresh
            // sync estimate, exactly as Start does (docs/HANDOFF-PANEL-STATUS-SPEED.md).
            await dockerctl.compose(['stop', KASPAD_SERVICE], { onLine, timeoutMs: 5 * 60_000 });
            await dockerctl.compose(['up', '-d', KASPAD_SERVICE], { onLine });
            recordAppliedArgs();
            syncProgress.reset();
        }
    });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

/**
 * The log source `?container=` names: any key from dockerctl.LOG_SOURCES (a
 * container, or a container plus a line filter), or the panel-update sidecar.
 * Anything else is kaspad, as it always was.
 */
const KASPAD_SOURCE = { key: 'kaspad', label: 'kaspad', name: dockerctl.KASPAD_CONTAINER };
const sourceFor = (url) => {
    const key = url.searchParams.get('container');
    // The detached sidecar that rebuilds the panel, so its progress can be
    // streamed into the update overlay while it runs.
    if (key === 'panel-update') return { key, label: 'panel update', name: 'kaspa-node-panel-update' };
    return dockerctl.logSource(key) ?? KASPAD_SOURCE;
};

route('GET', /^\/api\/logs$/, async (req, res, match, url) => {
    const tail = Math.min(Number(url.searchParams.get('tail')) || 300, 5000);
    const source = sourceFor(url);
    if (source.match) return sendJson(res, 200, { text: await dockerctl.filteredLogs(source, tail) });
    sendJson(res, 200, { text: await dockerctl.logs(source.name, tail) });
});

route('GET', /^\/api\/logs\/stream$/, async (req, res, match, url) => {
    const { send, onClose } = sse(req, res);
    const source = sourceFor(url);
    // A source whose container is not there says so, instead of an empty box.
    // (The sidecar is exempt: the update overlay opens this just before it starts.)
    if (source.key !== 'panel-update' && !(await dockerctl.containerState(source.name)).exists) {
        send('line', { line: `[panel] ${source.label} is not installed on this machine, so it has no log yet.` });
        return onClose(() => {});
    }
    // A filtered source reads a deep backlog: its lines are a small share of the container's
    // (push is only tens/hour), so tail far more raw lines than an unfiltered view to open with a
    // meaningful history rather than a near-empty box.
    const stop = dockerctl.streamLogs(source.name, dockerctl.filterFor(source, (line) => send('line', { line })), {
        ...(source.match ? { tail: 20000 } : {}),
    });
    onClose(stop);
});

/**
 * Download logs (handoff docs/DOWNLOAD-LOGS.md): one redacted plain-text file of a preset's
 * sources over a real time window, to hand to a session without access to this machine.
 */
route('GET', /^\/api\/logs\/download$/, async (req, res, match, url) => {
    const preset = url.searchParams.get('preset') || 'push';
    const window = url.searchParams.get('since') || '6h';
    if (!logexport.PRESETS[preset] || !logexport.WINDOWS[window]) return fail(res, 400, 'Unknown preset or window.');
    try {
        const { filename, text } = await logexport.build({
            preset,
            window,
            panelVersion: PANEL_VERSION,
            allKeys: dockerctl.LOG_SOURCES.map((s) => s.key),
        });
        res.writeHead(200, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Disposition': `attachment; filename="${filename}"`,
            'Cache-Control': 'no-store',
        });
        res.end(text);
    } catch (err) {
        fail(res, 500, err.message);
    }
});

route('GET', /^\/api\/logs\/containers$/, async (req, res) => {
    const rows = await Promise.all(
        dockerctl.LOG_SOURCES.map(async (c) => ({ ...c, state: await dockerctl.containerState(c.name) })),
    );
    sendJson(res, 200, { containers: rows.filter((c) => c.state.exists) });
});

/**
 * One stream carrying every container's log, tagged by container.
 *
 * Deliberately multiplexed rather than one EventSource per tile: browsers allow
 * only about six concurrent HTTP/1.1 connections per origin, so a tile each
 * would consume the entire budget and stall the status polling that drives the
 * rest of the panel.
 */
/**
 * Every container's log at once, and it keeps up with the stack.
 *
 * What is on the machine changes while somebody is watching this page:
 * installing creates a container, a switch starts one, uninstalling takes one
 * away. The set used to be read once, when the page connected -- so a container
 * that appeared afterwards never got a tile, and one that restarted went quiet
 * for good, because `docker logs --follow` ends when its container does and
 * nothing reattached. Rescanned every few seconds instead.
 */
route('GET', /^\/api\/logs\/stream-all$/, async (req, res) => {
    const { send, onClose } = sse(req, res);

    // Keyed by source, not container: one container can feed two tiles (the full
    // testnet indexer log and its filtered .kachat names lines).
    const followers = new Map(); // source key -> { stop, startedAt }
    let listed = null;
    let closed = false;

    const detach = (key) => {
        const follower = followers.get(key);
        if (!follower) return;
        followers.delete(key);
        try {
            follower.stop();
        } catch {
            /* already exited */
        }
    };

    const scan = async () => {
        if (closed) return;

        const present = [];
        for (const c of dockerctl.LOG_SOURCES) {
            const state = await dockerctl.containerState(c.name);
            if (state.exists) present.push({ ...c, state });
        }
        // The browser may have left during those awaits; onClose has already stopped the
        // followers, and any started now would run until their container stops.
        if (closed) return;

        // The browser rebuilds every tile when this arrives, losing what is in
        // them, so it is sent when the set itself changed and not on every scan.
        const signature = present.map((c) => `${c.key}:${c.state.running ? 1 : 0}`).join(',');
        if (signature !== listed) {
            listed = signature;
            send('containers', {
                containers: present.map(({ key, label, name, state }) => ({
                    key,
                    label,
                    name,
                    running: state.running,
                })),
            });
        }

        const keys = new Set(present.map((c) => c.key));
        for (const key of [...followers.keys()]) if (!keys.has(key)) detach(key);

        for (const c of present) {
            const follower = followers.get(c.key);
            // startedAt is what tells one run of a container from the next, and
            // a new run means the old `docker logs` has already exited.
            if (follower && follower.startedAt === c.state.startedAt) continue;
            detach(c.key);
            followers.set(c.key, {
                startedAt: c.state.startedAt,
                // A filtered source reads deeper: its lines are a small share of the container's.
                stop: dockerctl.streamLogs(c.name, dockerctl.filterFor(c, (line) => send('line', { key: c.key, line })), {
                    tail: c.match ? 3000 : 60,
                }),
            });
        }
    };

    await scan();
    const timer = setInterval(() => scan().catch(() => {}), 5000);
    onClose(() => {
        closed = true;
        clearInterval(timer);
        for (const key of [...followers.keys()]) detach(key);
    });
});

route('GET', /^\/api\/jobs\/stream$/, async (req, res) => {
    const { send, onClose } = sse(req, res);
    const snapshot = jobs.snapshot();
    if (snapshot) send('snapshot', snapshot);
    const onLine = (e) => send('line', e);
    const onStart = (job) => send('start', { id: job.id, name: job.name, queued: job.queued, startedAt: job.startedAt, pending: jobs.pending });
    const onEnd = (job) =>
        send('end', { id: job.id, name: job.name, queued: job.queued, status: job.status, error: job.error, pending: jobs.pending });
    // Asked for but not started. Without this the browser has no way to show
    // that a second request was accepted rather than swallowed.
    const onQueued = (job) => send('queued', job);
    jobs.on('line', onLine);
    jobs.on('start', onStart);
    jobs.on('end', onEnd);
    jobs.on('queued', onQueued);
    onClose(() => {
        jobs.off('line', onLine);
        jobs.off('start', onStart);
        jobs.off('end', onEnd);
        jobs.off('queued', onQueued);
    });
});

route('GET', /^\/api\/jobs\/current$/, async (req, res) => sendJson(res, 200, { job: jobs.snapshot(), busy: jobs.busy }));

// System, Update Queue: the job running now (with its log), what waits behind it, and the last ten.
route('GET', /^\/api\/jobs\/queue$/, async (req, res) => sendJson(res, 200, jobs.view()));

/**
 * Stop a job. What it had already done stays done -- the overlay says so before
 * it asks -- and the next job in the queue starts as soon as this one lets go.
 */
route('POST', /^\/api\/jobs\/([a-z0-9-]+)\/cancel$/, async (req, res, match) => {
    const result = jobs.cancel(match[1]);
    if (!result.cancelled) return fail(res, 409, result.reason ?? 'That job cannot be cancelled.');
    sendJson(res, 202, { ok: true, ...result });
});

// ------------------------------------------------------------------ updates --

route('GET', /^\/api\/update\/check$/, async (req, res, match, url) => {
    const includePrereleases = url.searchParams.get('prereleases') === '1';
    // ?net=testnet compares against that testnet node's own version (?chain=, Testnet 10 by default).
    const testnet = url.searchParams.get('net') === 'testnet' ? chainFrom(url) : false;
    try {
        sendJson(res, 200, await updater.checkLatest({ includePrereleases, testnet }));
    } catch (err) {
        fail(res, 502, err.message);
    }
});

route('POST', /^\/api\/update\/apply$/, async (req, res, match, url) => {
    const body = await readBody(req);
    let version = String(body.version || '').trim();
    // `testnet: true` updates only one testnet node (its own version pin): the chain the body
    // or ?chain= names, Testnet 10 when neither does.
    const testnet = body.testnet === true ? (isTestnetChain(body.chain) ? body.chain : chainFrom(url)) : false;

    // Never install a version the user pasted without confirming it exists
    // upstream; this is the one place the stack pulls code from the internet.
    let info;
    let releases;
    try {
        info = await updater.checkLatest({ includePrereleases: Boolean(body.includePrereleases), testnet });
        releases = await updater.listReleases();
    } catch (err) {
        return fail(res, 502, `Cannot reach GitHub to verify the release: ${err.message}`);
    }
    if (!version) version = info.latest;
    // Any published release may be installed -- newer, older (pinning back) or a
    // prerelease (testnet runs Toccata builds) -- but only one that exists upstream.
    if (version !== info.latest && !releases.some((r) => r.tag === version)) {
        return fail(res, 400, `${version} is not a release of ${info.repo}.`);
    }
    // Testnet-14 has builds of its own, which run nothing else (updater.releaseFits).
    const chain = testnet || loadNodeConfig().network;
    if (!updater.releaseFits(version, chain)) {
        return fail(res, 400, `${version} is not a build for ${NETWORKS[chain]?.label ?? chain}. Choose one made for the chain this node is on.`);
    }
    if (info.current && version === info.latest && updater.compareVersions(info.current, version) >= 0) {
        return sendJson(res, 200, { ok: true, alreadyCurrent: true, version });
    }

    // Pinning back to a release older than a setting in use would leave a node that
    // refuses to start; say which setting to switch off first.
    const blocking = unsupportedOptions(testnet ? loadTestnetNodeConfig(testnet) : loadNodeConfig(), version);
    if (blocking.length) {
        return fail(
            res,
            400,
            `kaspad ${version} would not start with this node's settings. ` +
                blocking.map(({ what, min }) => `${what} needs ${min} or newer.`).join(' ') +
                ' Switch it off under Settings first.',
        );
    }

    const job = startJob(`Update ${testnet ? `the ${testnetSpec(testnet).label} kaspad` : 'kaspad'} to ${version}`, (onLine) =>
        updater.applyUpdate(version, onLine, { testnet }),
    );
    sendJson(res, 202, { ok: true, jobId: job.id, version });
});

// ------------------------------------------------------------------ proxies --

route('GET', /^\/api\/proxies$/, async (req, res) => {
    const list = loadProxies().map((p) => ({
        ...p,
        auth: p.auth ? { ...p.auth, htpasswd: undefined, hasPassword: Boolean(p.auth.htpasswd) } : undefined,
    }));
    sendJson(res, 200, {
        proxies: list,
        // The public names a host can be for: only those reach this proxy.
        names: loadDomains().map((d) => ({ domain: d.domain, tunnel: d.tunnel ?? 'pending' })),
        targets: nginx.TARGET_KINDS,
        enabled: proxyEnabled(),
        container: await dockerctl.containerState(dockerctl.PROXY_CONTAINER),
    });
});

/**
 * Saves the proxy hosts and brings everything that follows them in line. Throws when nginx
 * rejects the result, and the caller rolls back. What comes after nginx took it -- the
 * tunnel's gRPC route, the node's gRPC listener -- does not undo a save that is live, so a
 * failure there is returned as a warning: in the job log through onLine, and for the caller
 * to put in its answer (audit #12). It used to reach the server log only.
 */
async function saveProxyList(list, cfg, onLine, later) {
    const say = onLine ?? log;
    const warnings = [];
    const warn = (line) => {
        warnings.push(line);
        say(line);
    };
    const grpcBefore = nginx.grpcNames(loadProxies()).sort().join(',');
    saveProxies(list);
    nginx.writeAll(list, cfg, renderOptions());
    // With the proxy off the files are still written, so switching it on later
    // brings up everything that was configured meanwhile (applyProxyState syncs the tunnel).
    // Whether there is an nginx to reload is asked of Docker, not the flag: on with nginx
    // stopped (an install, a crash), every save failed its reload and was rolled back (audit #4).
    if (await proxyRunning()) {
        await nginx.reload();
        onLine?.('Reverse proxy reloaded.');
        // A name taking on or giving up Kaspad gRPC changes its tunnel route, after nginx serves it.
        await cloudflare
            .syncGrpc(say)
            .catch((err) => warn(`The tunnel route for gRPC was not updated: ${err.message} It is tried again on the next save and when the panel starts.`));
    }
    // The note that the panel was taken off a shared name goes once it has a name again.
    if (list.some((p) => p.target?.kind === 'manager')) {
        const mgr = loadManagerConfig();
        if (mgr.panelMovedOff) {
            delete mgr.panelMovedOff;
            saveManagerConfig(mgr);
        }
    }
    // Kaspad's gRPC listener follows the published gRPC hosts (nodeSiblings). Only the setup
    // wizard used to turn it on, so a gRPC host added here answered 502 (audit #13). Given
    // `later`, it is left there for the caller to run once the proxy-list lock is let go: in
    // a job it can recreate the node, minutes in which every other name change waited (S5).
    if (nginx.grpcNames(list).sort().join(',') !== grpcBefore) {
        if (later) later.push(() => followGrpcListener(onLine, warn));
        else await followGrpcListener(onLine, warn);
    }
    return warnings;
}

/**
 * Brings the node's listeners in line after the gRPC hosts changed. Inside a job it is done
 * there and then; from a plain request it is queued, because it can recreate the node.
 */
async function followGrpcListener(onLine, warn) {
    if (onLine) {
        await ensureNodeListeners(onLine).catch((err) => warn(`The node's gRPC listener was not brought in line: ${err.message}`));
        return;
    }
    writeArgsFile(loadNodeConfig(), nodeSiblings());
    if (!argsDrifted()) return;
    try {
        startJob("Bring the node's gRPC listener in line", (line) => ensureNodeListeners(line));
        warn('The node is being restarted so its gRPC listener matches the published names (System, Update Queue).');
    } catch (err) {
        warn(`The node's gRPC listener was not brought in line: ${err.message}`);
    }
}

/**
 * Changes to the proxy list, one at a time. Each one loads the list, then waits (a DNS lookup,
 * nginx), and saves what it loaded plus its change: two at once each saved their own list, and
 * the later one dropped the other's host.
 */
let proxyListQueue = Promise.resolve();
function withProxyList(fn) {
    const turn = proxyListQueue.then(fn, fn);
    proxyListQueue = turn.catch(() => {});
    return turn;
}

/** Puts a proxy list back after a save nginx refused, so what it rejected never stays on disk. */
function restoreProxyList(list) {
    saveProxies(list);
    nginx.writeAll(list, loadNodeConfig(), renderOptions());
}

/** The body of a successful proxy save, with what did not follow it when something did not. */
const withWarnings = (body, warnings) => (warnings?.length ? { ...body, warnings } : body);

route('POST', /^\/api\/proxies$/, async (req, res) => {
    const body = await readBody(req);
    await withProxyList(() => addProxy(req, res, body));
});

async function addProxy(req, res, body) {
    const list = loadProxies();
    const proxy = {
        enabled: true,
        websocket: true,
        allowlist: [],
        rateLimit: null,
        customSnippet: '',
        ...body.proxy,
        // Assigned after the spread so a client cannot choose its own id.
        id: nginx.newId(),
        domain: String(body.proxy?.domain || '').trim().toLowerCase(),
    };

    const errors = nginx.validateProxy(proxy, { existing: list, panelHasPassword: authConfigured(), names: domainNames() });
    if (proxy.target?.kind === 'custom') errors.push(...[await customTargetProblem(proxy.target.host, proxy.target.port)].filter(Boolean));
    if (errors.length) return fail(res, 400, 'The proxy host has problems.', { details: errors });

    nginx.storeBasicAuth(proxy);
    list.push(proxy);

    let warnings;
    try {
        warnings = await saveProxyList(list, loadNodeConfig());
    } catch (err) {
        // Roll back so a config nginx rejects never stays on disk.
        saveProxies(list.filter((p) => p.id !== proxy.id));
        nginx.writeAll(loadProxies(), loadNodeConfig(), renderOptions());
        return fail(res, 400, `nginx rejected the configuration: ${err.message}`);
    }
    sendJson(res, 201, withWarnings({ ok: true, proxy: { ...proxy, auth: undefined } }, warnings));
}

route('PUT', /^\/api\/proxies\/([a-f0-9]{12})$/, async (req, res, match) => {
    const body = await readBody(req);
    await withProxyList(() => changeProxy(req, res, match, body));
});

async function changeProxy(req, res, match, body) {
    const list = loadProxies();
    const index = list.findIndex((p) => p.id === match[1]);
    if (index < 0) return fail(res, 404, 'No such proxy host.');

    const previous = list[index];
    const proxy = {
        ...previous,
        ...body.proxy,
        id: previous.id,
        domain: String(body.proxy?.domain ?? previous.domain).trim().toLowerCase(),
        auth: { ...previous.auth, ...body.proxy?.auth },
    };

    const errors = nginx.validateProxy(proxy, { existing: list, panelHasPassword: authConfigured(), names: domainNames() });
    if (proxy.target?.kind === 'custom') errors.push(...[await customTargetProblem(proxy.target.host, proxy.target.port)].filter(Boolean));
    if (errors.length) return fail(res, 400, 'The proxy host has problems.', { details: errors });

    nginx.storeBasicAuth(proxy);
    // Switched back on, and checked again above: why it was switched off no longer applies.
    if (proxy.enabled !== false) delete proxy.disabledReason;
    list[index] = proxy;

    let warnings;
    try {
        warnings = await saveProxyList(list, loadNodeConfig());
    } catch (err) {
        list[index] = previous;
        saveProxies(list);
        nginx.writeAll(list, loadNodeConfig(), renderOptions());
        return fail(res, 400, `nginx rejected the configuration: ${err.message}`);
    }
    sendJson(res, 200, withWarnings({ ok: true, proxy: { ...proxy, auth: undefined } }, warnings));
}

route('DELETE', /^\/api\/proxies\/([a-f0-9]{12})$/, (req, res, match) =>
    withProxyList(async () => {
        const list = loadProxies();
        const next = list.filter((p) => p.id !== match[1]);
        if (next.length === list.length) return fail(res, 404, 'No such proxy host.');
        let warnings;
        try {
            warnings = await saveProxyList(next, loadNodeConfig());
        } catch (err) {
            // Put back, as an edit is: the host stays until nginx takes the list without it.
            restoreProxyList(list);
            return fail(res, 400, `nginx rejected the configuration: ${err.message}`);
        }
        sendJson(res, 200, withWarnings({ ok: true }, warnings));
    }),
);

/**
 * Switches Tunnel & domains on or off: the saved flag, which says whether nginx is there to
 * reload, and the containers. The sidebar switch (/api/services/proxy/…) comes here too: it
 * used to start and stop the containers only, so after a Stop every host save tried to reload
 * a stopped nginx and was rolled back.
 */
function queueProxyState(res, enabled) {
    // Saved now, not when the job runs, as Mining does: a Stop clicked while the Start
    // still waits in the queue would otherwise read "already off" and the Start would then
    // turn the proxy on. Never answered "unchanged": after a cancelled job the flag can
    // differ from the containers, and asking again has to put them right.
    const setEnabled = (on) => {
        const mgr = loadManagerConfig();
        mgr.proxy.enabled = on;
        saveManagerConfig(mgr);
    };
    const was = proxyEnabled();
    setEnabled(enabled);
    let job;
    try {
        job = startJob(enabled ? 'Start reverse proxy' : 'Stop reverse proxy', (onLine) => applyProxyState(enabled, onLine));
    } catch (err) {
        setEnabled(was);
        throw err;
    }
    sendJson(res, 202, { ok: true, jobId: job.id });
}

route('POST', /^\/api\/proxy\/enabled$/, async (req, res) => {
    const body = await readBody(req);
    queueProxyState(res, Boolean(body.enabled));
});

/**
 * Moves the panel itself to another port.
 *
 * Same shape as setting a password: .env holds it, the container reads it when
 * it is created, so a sidecar recreates this container a moment after the
 * answer goes out. The browser has to be told where to look next, because the
 * address it is on stops working.
 */
/**
 * Anything that recreates the manager (updating the panel, changing its port or who can reach
 * it) kills the running job and loses the queue, which lives in memory. So none of them while a
 * job runs or waits: answered 409 with the jobs' names, before anything is saved (KQS-032,
 * KQS-033). True when it answered.
 */
function refuseWhileQueueBusy(res, what) {
    const busy = [...(jobs.busy ? [jobs.snapshot()] : []), ...jobs.pending].map((j) => j.name);
    const held = backupHold();
    if (!busy.length && !held) return false;
    const first = held && !jobs.busy ? `${held[0].toUpperCase()}${held.slice(1)} is running` : 'The Update Queue is not empty';
    fail(
        res,
        409,
        `${first}. ${what} restarts the panel, which would stop what is running and lose what is waiting, so wait for it to finish (System, Update Queue).`,
        { details: held ? [...busy, held.replace(/^a /, '')] : busy },
    );
    return true;
}

/**
 * Set while a sidecar replaces or removes this panel (audit #10): an update, a restart for a
 * new port or bind, or Remove everything. Whatever starts then is killed half way when this
 * container goes, an uninstall that cannot be cancelled and the nightly backup included, so
 * no request changes anything (handleRequest), no job starts (startJob), and the backup
 * waits. Cleared when the sidecar is gone without having replaced us -- an
 * update that failed and rolled back leaves this same panel running.
 */
let replacing = null;

// How long a sidecar found at boot is waited for at most. It has already replaced this panel;
// what it has left is a minute or two of checks and tidying, so one still running after this
// has hung, and it was holding every change and the backup for good (audit #3).
const BOOT_SIDECAR_MAX_MS = 15 * 60_000;

/**
 * `booted`: found running when this panel started, so it is the sidecar that put this panel
 * here (bootstrap), not one this panel started.
 */
function markReplacing(what, container, { booted = false } = {}) {
    replacing = { what, container, booted };
    if (!container) return;
    const watch = setInterval(async () => {
        const state = await dockerctl.containerState(container).catch(() => null);
        if (replacing?.container !== container) return clearInterval(watch);
        if (!state || state.running) return;
        clearInterval(watch);
        doneReplacing(`${container} finished; this panel is still the one running`);
    }, 3_000);
    watch.unref?.();
    if (booted && container !== 'kaspa-node-teardown') {
        setTimeout(() => {
            if (replacing?.container === container) doneReplacing(`${container} is still running after ${BOOT_SIDECAR_MAX_MS / 60_000} minutes; this panel carries on without waiting for it`);
        }, BOOT_SIDECAR_MAX_MS).unref?.();
    }
}

/** The sidecar is no longer a danger: changes are taken again, and what boot held back runs. */
function doneReplacing(why) {
    replacing = null;
    log(why);
    if (bootJobsOwed) runBootJobs().catch((err) => log(`the start-up jobs did not run: ${err.message}`));
}

/**
 * The update sidecar's last step that can replace this panel is waiting for /healthz to
 * answer it: once it has (selfservice's update script, a `docker exec ... curl` from inside
 * this container), it only tidies up, so this panel is the one that stays (audit #3). Told
 * apart from the image's own health check, which asks with node's fetch.
 */
function healthzAnswered(req) {
    if (!replacing?.booted || replacing.container !== 'kaspa-node-panel-update') return;
    const peer = String(req.socket?.remoteAddress ?? '').replace(/^::ffff:/, '');
    if (!isLoopbackIp(peer) || !/^curl\//.test(String(req.headers['user-agent'] ?? ''))) return;
    const container = replacing.container;
    // A moment later, so the sidecar has read the answer and left its wait.
    setTimeout(() => {
        if (replacing?.container === container) doneReplacing(`${container} has seen this panel answer; it no longer holds changes back`);
    }, 5_000).unref?.();
}

const replacingMessage = () =>
    `${replacing.what} is under way and this panel restarts when it is done. Anything started now would be cut off half way, so try again once the panel is back.`;

/**
 * Hands the panel to a sidecar: `start` is one of selfservice's updatePanel, restartManager or
 * teardown. Marked before it is called, so nothing slips in while it gets going; unmarked if it
 * never started.
 */
async function replacePanel(what, start) {
    if (replacing) throw Object.assign(new Error(replacingMessage()), { status: 409 });
    markReplacing(what, null);
    try {
        const started = await start();
        markReplacing(what, started.container);
        return started;
    } catch (err) {
        replacing = null;
        throw err;
    }
}

/**
 * jobs.start, refused while the panel is being replaced. Requests are already turned away at
 * the door then; this covers a request that was mid-way when it began, and the timers.
 */
function startJob(name, fn) {
    if (replacing) throw Object.assign(new Error(replacingMessage()), { httpStatus: 409 });
    return jobs.start(name, fn);
}

// A restore stops the indexer and writes its database, and an Update, Stop or Uninstall run
// meanwhile would recreate (or delete) those containers under it; a backup would be cut short
// the same way. So jobs wait for either to finish. Refusing them instead left the setting the
// route had just saved on disk and never applied.
const backupHold = () => (backup.busy() ? (backup.status().restoring ? 'a KaChat restore' : 'a KaChat backup') : null);
jobs.holdWhile = backupHold;
backup.onIdle(() => jobs.resume());

route('POST', /^\/api\/panel\/port$/, async (req, res) => {
    const body = await readBody(req);
    const wanted = Number(body.port);
    if (!Number.isInteger(wanted) || wanted < 1 || wanted > 65535) return fail(res, 400, 'That is not a port number.');

    const env = readEnvFile();
    if (wanted === (Number(env.GUI_PORT) || 8080)) return sendJson(res, 200, { ok: true, unchanged: true });
    if (refuseWhileQueueBusy(res, 'Changing the panel port')) return;

    updateEnvFile({ GUI_PORT: String(wanted) });
    try {
        await replacePanel('Moving the panel to another port', () => selfservice.restartManager());
    } catch (err) {
        // Not applied, so not saved either: .env would otherwise say a port nothing listens on.
        updateEnvFile({ GUI_PORT: env.GUI_PORT ?? '' });
        return fail(res, err.status ?? 500, err.message);
    }
    sendJson(res, 202, { ok: true, port: wanted, restarting: true });
});

/**
 * Who can reach the panel's own port: this machine only (127.0.0.1) or other
 * machines on the network too (0.0.0.0). Opening it needs a password -- the panel
 * drives the Docker daemon. The mapping is fixed at container creation, so this
 * recreates the panel through the same sidecar as a port change.
 */
route('POST', /^\/api\/panel\/bind$/, async (req, res) => {
    const body = await readBody(req);
    const lan = body.lan === true;
    if (lan && !authConfigured()) {
        return fail(res, 409, 'Set an admin password first. The panel controls Docker, so it is never opened to the network without one.');
    }
    const wanted = lan ? '0.0.0.0' : '127.0.0.1';
    if (managerBind() === wanted) return sendJson(res, 200, { ok: true, unchanged: true, bind: wanted });
    if (refuseWhileQueueBusy(res, 'Changing who can open the panel')) return;
    const before = readEnvFile().MANAGER_BIND;
    updateEnvFile({ MANAGER_BIND: wanted });
    try {
        await replacePanel('Changing who can open the panel', () => selfservice.restartManager());
    } catch (err) {
        updateEnvFile({ MANAGER_BIND: before ?? '' });
        return fail(res, err.status ?? 500, err.message);
    }
    sendJson(res, 202, { ok: true, restarting: true, bind: wanted });
});

route('POST', /^\/api\/proxy\/reload$/, async (req, res) => {
    if (!proxyEnabled()) return fail(res, 409, 'The reverse proxy is switched off.');
    try {
        nginx.writeAll(loadProxies(), loadNodeConfig(), renderOptions());
        await nginx.reload();
        sendJson(res, 200, { ok: true, test: await nginx.testConfig() });
    } catch (err) {
        fail(res, 400, err.message);
    }
});

// ------------------------------------------------------- domains & publishing --

/**
 * Docker Desktop (macOS, Windows) hands every client to nginx from one gateway address, so a
 * per-IP limit there is one bucket shared by everyone (kachat-audits KQS-021). On such a host
 * the indexer and names servers get the old, shared-sized limit, and the panel says why a
 * public indexer belongs on a Linux host. Read live at boot; applies when those containers are
 * next (re)created, as every env setting does.
 */
let sharedClientAddress = false;
async function applySharedClientLimits() {
    const m = await host.machine().catch(() => null);
    const system = m?.system || '';
    sharedClientAddress = /docker desktop/i.test(system);
    // The host's own name, which a browser on the LAN may open the panel by (hostAllowed).
    machineName = String(m?.hostname || '').toLowerCase();
    const want = sharedClientAddress ? '600000' : '6000';
    if (readEnvFile().WEBSERVER_RATE_LIMIT !== want) updateEnvFile({ WEBSERVER_RATE_LIMIT: want });
}

/** Every public name on this panel. Only these reach the proxy, through the tunnel. */
const domainNames = () => loadDomains().map((d) => d.domain);

/**
 * The service-first view of Tunnel & domains: what can be published, what it
 * is published on, every name available to publish it on, and the tunnel that
 * carries them.
 *
 * The proxy-host endpoints above still exist and still own the detail -- basic
 * auth, allowlists, rate limits, custom snippets. This is the same data asked a
 * friendlier question.
 */
route('GET', /^\/api\/publish$/, async (req, res) => {
    const proxies = loadProxies();
    sendJson(res, 200, {
        services: publish.overview({ proxies, panelHasPassword: authConfigured() }),
        domains: loadDomains().map((d) => ({
            id: d.id,
            domain: d.domain,
            addedAt: d.addedAt,
            // 'on': its DNS record and route send it into the tunnel. 'pending': not
            // yet, and `problem` says why (another account's domain, a record
            // something else made, the account not connected).
            tunnel: d.tunnel ?? 'pending',
            problem: d.problem ?? null,
            // Which services are on this name, and where. A name carries
            // several, so the wizard shows what it would be joining.
            usedBy: proxies.find((p) => p.domain === d.domain && (p.path ?? '/') === '/')?.target?.kind ?? null,
            hosts: proxies
                .filter((p) => p.domain === d.domain)
                .map((p) => ({
                    id: p.id,
                    kind: p.target?.kind ?? null,
                    path: p.path ?? '/',
                    enabled: p.enabled !== false,
                    // Where a host for something else on the network forwards to.
                    target: p.target?.kind === 'custom' ? `${p.target.scheme ?? 'http'}://${p.target.host}:${p.target.port}` : null,
                })),
            rootFree: !proxies.some((p) => p.domain === d.domain && (p.path ?? '/') === '/'),
        })),
        enabled: proxyEnabled(),
        tunnel: await cloudflare.status(),
        // Docker Desktop: every client looks like one address to nginx (KQS-021).
        sharedClientAddress,
        panel: {
            port: Number(readEnvFile().GUI_PORT) || 8080,
            // Where the panel's port is published: 127.0.0.1 (this machine) or 0.0.0.0
            // (other machines on the network too).
            bind: managerBind(),
            lan: !isLoopbackBind(),
            hasPassword: authConfigured(),
            // Names the panel was taken off at start because they also served something else
            // (enforceOwnNames): { domains, at }, or null.
            movedOff: loadManagerConfig().panelMovedOff ?? null,
        },
        container: await dockerctl.containerState(dockerctl.PROXY_CONTAINER),
    });
});

/**
 * Takes a name off: its route and the DNS record that sends it into the tunnel.
 * A name that a service still answers on is refused, so a vhost never points at
 * a name the panel no longer knows about.
 */
// Inside the proxy-list lock, all of it: checked outside, a host saved on the name meanwhile
// (a publish waiting on the lock) was left pointing at a name that is gone (audit S5).
route('DELETE', /^\/api\/domains\/([a-f0-9]{12})$/, (req, res, match) =>
    withProxyList(async () => {
        const list = loadDomains();
        const record = list.find((d) => d.id === match[1]);
        if (!record) return fail(res, 404, 'No such domain.');

        const inUse = loadProxies().find((p) => p.domain === record.domain);
        if (inUse) {
            const service = publish.SERVICES.find((sv) => sv.kind === inUse.target?.kind);
            return fail(res, 409, `${record.domain} is still publishing ${service?.label ?? 'a proxy host'}.`, {
                details: ['Set that service back to "not published" first, then remove the name.'],
            });
        }

        const notes = [];
        // In the domains lock too (cloudflare.withDomains): a setup job adding another name
        // meanwhile saved the list it had loaded, and this name came back.
        try {
            await cloudflare.withDomains(async () => {
                await cloudflare.removeName(record, (line) => notes.push(line));
                saveDomains(loadDomains().filter((d) => d.id !== record.id));
            });
        } catch (err) {
            return fail(res, err.status ?? 502, `Cloudflare did not take ${record.domain} off the tunnel: ${err.message}`);
        }
        sendJson(res, 200, { ok: true, notes });
    }),
);

/** Tries a name that could not go on the tunnel again, once whatever was in the way is gone. */
route('POST', /^\/api\/domains\/([a-f0-9]{12})\/retry$/, async (req, res, match) => {
    try {
        const record = await cloudflare.retryName(match[1]);
        sendJson(res, 200, { ok: true, domain: record });
    } catch (err) {
        fail(res, err.status ?? 502, err.message);
    }
});

/**
 * Points a service at one of the stored names, or at none of them.
 *
 * Everything here funnels into the same proxy-host list the advanced screen
 * edits, so a service published from this screen can be opened there and given
 * an allowlist or a password without any of it being a special case.
 */
route('POST', /^\/api\/publish\/([a-z][a-z-]*)$/, async (req, res, match) => {
    const service = publish.serviceFor(match[1]);
    if (!service) return fail(res, 404, 'No such service.');

    const body = await readBody(req);
    const wanted = body.domain ? String(body.domain).trim().toLowerCase() : null;

    if (!wanted) {
        return withProxyList(async () => {
            const list = loadProxies();
            const index = list.findIndex((p) => p.target?.kind === service.kind);
            if (index < 0) return sendJson(res, 200, { ok: true, unchanged: true });
            const next = list.filter((_, i) => i !== index);
            let warnings;
            try {
                warnings = await saveProxyList(next, loadNodeConfig());
            } catch (err) {
                restoreProxyList(list);
                return fail(res, 400, `nginx rejected the configuration: ${err.message}`);
            }
            sendJson(res, 200, withWarnings({ ok: true, domain: null, was: list[index].domain }, warnings));
        });
    }

    if (!domainNames().includes(wanted)) return fail(res, 400, `${wanted} is not one of your names.`, { details: ['Set it up from a service first.'] });
    try {
        const { proxy, warnings } = await attachDomain(service, wanted);
        sendJson(res, 200, withWarnings({ ok: true, domain: wanted, proxyId: proxy.id }, warnings));
    } catch (err) {
        fail(res, 400, err.message, err.details ? { details: err.details } : undefined);
    }
});

/**
 * Attaches a name to a service, creating the proxy host if there is not one.
 * Shared by the dropdown on the services page and by the setup wizard, so both
 * produce exactly the same proxy host. Returns it with saveProxyList's warnings.
 */
async function attachDomain(service, domain, extras = null, onLine = undefined) {
    const later = [];
    const out = await withProxyList(() => attachDomainNow(service, domain, extras, onLine, later));
    // Outside the lock (saveProxyList): the node's gRPC listener, which can recreate it.
    for (const step of later) await step();
    return out;
}

async function attachDomainNow(service, domain, extras, onLine, later) {
    const list = loadProxies();
    const index = service.multiple ? -1 : list.findIndex((p) => p.target?.kind === service.kind);
    // Where it sits on that name depends on what is already there. Throws with
    // an explanation when the service can only live at a root that is taken.
    const { path } = placeOnName(service, domain);
    const proxy =
        index >= 0
            ? { ...list[index], domain, path }
            : {
                  path,
                  id: nginx.newId(),
                  enabled: true,
                  websocket: true,
                  allowlist: [],
                  rateLimit: null,
                  customSnippet: '',
                  auth: { enabled: false },
                  domain,
                  target: extras?.target ?? { kind: service.kind },
              };

    // Basic auth and an allowlist are the two protections worth offering at the
    // moment someone puts a service on the internet, so the wizard asks for them
    // there and passes them through here.
    if (extras) {
        if (extras.auth?.enabled) {
            proxy.auth = { enabled: true, user: extras.auth.user, password: extras.auth.password, htpasswd: proxy.auth?.htpasswd };
        } else if (extras.auth) {
            proxy.auth = { enabled: false };
        }
        if (Array.isArray(extras.allowlist)) proxy.allowlist = extras.allowlist.filter(Boolean);
    }

    const errors = nginx.validateProxy(proxy, { existing: list, panelHasPassword: authConfigured(), names: domainNames() });
    if (errors.length) {
        const err = new Error(`${service.label} cannot be published on ${domain}.`);
        err.details = errors;
        throw err;
    }

    nginx.storeBasicAuth(proxy);

    const previous = index >= 0 ? { ...list[index] } : null;
    if (index >= 0) list[index] = proxy;
    else list.push(proxy);

    let warnings;
    try {
        warnings = await saveProxyList(list, loadNodeConfig(), onLine, later);
    } catch (cause) {
        // Roll back so a configuration nginx rejects never stays on disk.
        const rolled = loadProxies().filter((p) => p.id !== proxy.id);
        if (previous) rolled.push(previous);
        saveProxies(rolled);
        nginx.writeAll(rolled, loadNodeConfig(), renderOptions());
        throw new Error(`nginx rejected the configuration: ${cause.message}`);
    }
    return { proxy, warnings };
}

// ------------------------------------------------------- cloudflare tunnel --
// lib/cloudflare.js: one API token, and the panel makes the tunnel, its routes
// and the DNS records. The connector rides with the reverse proxy: the Tunnel &
// domains switch starts and stops both.

route('GET', /^\/api\/cloudflare$/, async (req, res) => sendJson(res, 200, await cloudflare.status()));

route('POST', /^\/api\/cloudflare\/connect$/, async (req, res) => {
    const body = await readBody(req);
    const token = String(body.token ?? '').trim();
    if (!token) return fail(res, 400, 'Paste the API token from Cloudflare first.');
    const job = startJob('Connect Cloudflare', async (onLine) => {
        // The tunnel delivers every request to nginx, so it has to be there to answer.
        if (!proxyEnabled() || !(await proxyRunning())) {
            onLine('Starting the reverse proxy, which answers for every name on the tunnel.');
            await applyProxyState(true, onLine);
        }
        await cloudflare.connect(token, onLine);
        mergeProxyConfig();
        await reloadProxyIfRunning(onLine);
    });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

route('POST', /^\/api\/cloudflare\/disconnect$/, async (req, res) => {
    const job = startJob('Disconnect Cloudflare', (onLine) => cloudflare.disconnect(onLine));
    sendJson(res, 202, { ok: true, jobId: job.id });
});

/** nginx's files from what is saved; for after something changed the names. */
function mergeProxyConfig() {
    nginx.writeAll(loadProxies(), loadNodeConfig(), renderOptions());
}

// ----------------------------------------------------------- setup wizard --

/**
 * The address of "something else on your network", checked: scheme, host and
 * port, as someone would type it into a browser at home. No path (a name opens
 * at the top of the site), and never localhost, which inside the proxy's
 * container is the proxy.
 */
async function customTarget(raw) {
    let url;
    try {
        url = new URL(String(raw ?? '').trim());
    } catch {
        throw new Error('Enter the address the way you would open it in a browser at home, like http://192.168.1.20:8123.');
    }
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('The address has to start with http:// or https://.');
    if (url.pathname !== '/' || url.search || url.hash) {
        throw new Error('Leave the path off: a public name always opens at the top of the site, so enter just the address and port.');
    }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (['localhost', '127.0.0.1', '::1'].includes(host.toLowerCase())) {
        throw new Error("Use this machine's network address, like 192.168.1.20, not localhost. The proxy runs in its own container, where localhost is the proxy.");
    }
    const scheme = url.protocol.slice(0, -1);
    const port = Number(url.port) || (scheme === 'https' ? 443 : 80);
    const problem = await customTargetProblem(host, port);
    if (problem) throw new Error(problem);
    return { kind: 'custom', scheme, host, port };
}

/**
 * Why a custom target is not "something else on your network", or null. The proxy sits on
 * the stack's own network, where a container's name or address reaches it directly: set to
 * manager:8080 it would put the panel (the Docker socket) on the internet past everything
 * that guards publishing it (audit #35). Checked for the wizard and the advanced screen alike.
 *
 * A name is checked by every address it resolves to, the way nginx will reach it: one that
 * resolves into the stack (172-18-0-5.nip.io) is the same as typing that address. The panel's
 * own port on an address of this machine is the panel, whichever address it is reached by,
 * Docker's gateway (172.17.0.1) included.
 */
async function customTargetProblem(host, port, { recheck = false } = {}) {
    const name = String(host ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (name.startsWith('kaspa-node-') || stackHostnames().has(name)) {
        return `${host} is part of this stack, not something else on your network. Publish it from its own service instead.`;
    }
    const addresses = (await network.resolveHost(name)).map(normalIp);
    // A saved name that does not resolve for a moment (the DNS server restarting) reaches
    // nothing at all, so the recheck leaves it alone.
    if (!addresses.length && recheck) return null;
    if (!addresses.length) return `${host} does not resolve to an address from here. Check the name, or use the device's address, like 192.168.1.20.`;
    const named = !net.isIP(name);
    if (addresses.some((a) => isLoopbackIp(a) || a === '0.0.0.0' || a === '0:0:0:0:0:0:0:0')) {
        return `${host} ${named ? 'resolves to' : 'is'} localhost, which inside the proxy's container is the proxy. Use the address the device has on your home network, like 192.168.1.20.`;
    }
    if (addresses.some((a) => net.isIPv4(a) && stackSubnets().some((n) => inSubnet(a, n)))) {
        return `${host} ${named ? 'resolves to an address' : 'is an address'} on this stack's own Docker network. Use the address the device has on your home network, like 192.168.1.20.`;
    }
    if (Number(port) === (Number(readEnvFile().GUI_PORT) || 8080) && (await anyIsThisMachine(addresses))) {
        return 'That is this panel. It cannot be published as something else on the network.';
    }
    return null;
}

/**
 * Custom targets are checked when saved, but nginx looks the name up again every few seconds,
 * so a name can later be pointed into the stack or at this panel (audit X2). Saved hosts that
 * go by a name are checked again with the same rules, at start and every few minutes; one that
 * fails now is switched off, with why in its `disabledReason` and in the log. Switching it back
 * on is a save, which checks it again.
 */
const CUSTOM_RECHECK_MS = 5 * 60_000;
function recheckCustomTargets() {
    return withProxyList(async () => {
        const list = loadProxies();
        const off = [];
        for (const p of list) {
            if (p.target?.kind !== 'custom' || p.enabled === false || net.isIP(String(p.target.host ?? '').replace(/^\[|\]$/g, ''))) continue;
            const problem = await customTargetProblem(p.target.host, p.target.port, { recheck: true });
            if (!problem) continue;
            p.enabled = false;
            p.disabledReason = `Switched off ${new Date().toISOString()}: ${problem}`;
            off.push(p);
            log(`publishing: ${p.domain} is switched off. ${problem}`);
        }
        if (!off.length) return;
        // Not rolled back if nginx refuses: the hosts stay off on disk, which is the safe way round.
        await saveProxyList(list, loadNodeConfig()).catch((err) => log(`publishing: nginx did not take the switched-off hosts: ${err.message}`));
    });
}

/**
 * Whether any of these addresses reaches this machine, for the panel's own port. Its own
 * addresses (Docker's bridges included), the gateways of this container's networks, and the
 * names Docker Desktop gives the host. Where those cannot be listed in full, every private
 * address counts: the host's list could not be read, or Docker Desktop, whose list is its
 * VM's and not the computer's, which a container still reaches on its LAN address.
 */
async function anyIsThisMachine(addresses) {
    const own = await network.allHostAddresses().catch(() => []);
    const mine = new Set([...own.map((a) => a.ip), ...containerGateways(), '172.17.0.1']);
    for (const alias of ['host.docker.internal', 'gateway.docker.internal']) {
        for (const a of await network.resolveHost(alias)) mine.add(normalIp(a));
    }
    if (addresses.some((a) => mine.has(a))) return true;
    return (!own.length || sharedClientAddress) && addresses.some(isPrivateIp);
}

/** RFC 1918, carrier-grade NAT and link-local IPv4, and unique-local and link-local IPv6. */
function isPrivateIp(ip) {
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split('.').map(Number);
        return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);
    }
    return /^f[cd][0-9a-f]{0,2}:/.test(ip) || /^fe[89ab][0-9a-f]?:/.test(ip);
}

// Never a custom target, even if the compose file cannot be read.
const STACK_NAMES = ['manager', 'proxy', 'cloudflared', 'kaspad', 'kaspad-testnet', 'bridge', 'bridge-testnet', 'kachat-app', 'kachat-app-testnet', 'kachat-db', 'kachat-db-testnet', 'kachat-desktop', 'kachat-bot', 'libretranslate', 'cpuminer-testnet', 'kaspad-testnet14', 'bridge-testnet14', 'cpuminer-testnet14', 'kachat-names', 'kachat-names-testnet', 'kachat-names-db', 'kachat-names-db-testnet'];

/**
 * Every name the stack's network answers to: each service, its hostname and its container
 * name, read from the compose file so a service added later is covered without a list here.
 */
function stackHostnames(compose = readProc(COMPOSE_FILE)) {
    const names = new Set(STACK_NAMES);
    let inServices = false;
    for (const line of compose.split('\n')) {
        if (/^\S/.test(line)) inServices = /^services:\s*$/.test(line);
        const service = inServices && /^ {2}([A-Za-z0-9._-]+):\s*$/.exec(line);
        if (service) names.add(service[1].toLowerCase());
        const named = /^\s+(?:hostname|container_name):\s*["']?([A-Za-z0-9._-]+)["']?\s*$/.exec(line);
        if (named) names.add(named[1].toLowerCase());
    }
    return names;
}

/** The IPv4 networks this container is attached to (its routes with no gateway), as [network, mask]. */
function stackSubnets(v4 = readProc('/proc/net/route')) {
    const le = (hex) => [6, 4, 2, 0].map((i) => parseInt(hex.slice(i, i + 2), 16));
    const out = [];
    for (const line of v4.split('\n').slice(1)) {
        const [, dest, gw, , , , , mask] = line.trim().split(/\s+/);
        if (!/^[0-9A-Fa-f]{8}$/.test(dest ?? '') || dest === '00000000' || gw !== '00000000' || !/^[0-9A-Fa-f]{8}$/.test(mask ?? '')) continue;
        out.push([le(dest), le(mask)]);
    }
    return out;
}

const inSubnet = (ip, [netAddr, mask]) => ip.split('.').every((o, i) => (Number(o) & mask[i]) === netAddr[i]);

route('GET', /^\/api\/setup\/([a-z][a-z-]*)$/, async (req, res, match) => {
    const tunnel = await cloudflare.status();
    const plan = publish.setupPlan(match[1], {
        panelHasPassword: authConfigured(),
        proxyOn: proxyEnabled(),
        tunnelOn: Boolean(tunnel.container?.running),
    });
    if (!plan) return fail(res, 404, 'No such service.');
    sendJson(res, 200, { ...plan, tunnel: { mode: tunnel.mode, zones: tunnel.zones, accountName: tunnel.accountName } });
});

/**
 * Where attachDomain will put a service on a name, worked out now. Throws (with details) when
 * the name cannot take it: gRPC and the panel need a name of their own, and some services must
 * answer at a root that is taken.
 */
function placeOnName(service, domain) {
    const list = loadProxies();
    // A service published many times (something else on the network) adds a host each time.
    const index = service.multiple ? -1 : list.findIndex((p) => p.target?.kind === service.kind);
    return publish.pathFor(service, domain, index >= 0 ? list.filter((_, i) => i !== index) : list);
}

/**
 * The whole setup, done once: the name and its DNS record into the tunnel,
 * whatever the service needs switched on, and the vhost. Every step narrates
 * itself into the job console, because "it did not work" is unanswerable when
 * the failure could have been any one of several things.
 */
route('POST', /^\/api\/setup\/([a-z][a-z-]*)$/, async (req, res, match) => {
    const key = match[1];
    const plan = publish.setupPlan(key, { panelHasPassword: authConfigured(), proxyOn: proxyEnabled() });
    if (!plan) return fail(res, 404, 'No such service.');
    if (plan.blocked) return fail(res, 409, plan.blocked);
    if (cloudflare.mode() !== 'connected') {
        return fail(res, 409, 'Connect your Cloudflare account first, under Tunnel & domains, Overview.');
    }

    const body = await readBody(req);

    // Two ways in: a name that is already on this panel, or a new one on one of
    // the account's domains.
    const existing = body.domain ? loadDomains().find((d) => d.domain === String(body.domain).trim().toLowerCase()) : null;
    if (body.domain && !existing) return fail(res, 400, `${body.domain} is not one of your names.`);
    let wanted = existing?.domain ?? null;
    if (!existing) {
        const zone = cloudflare.loadConfig().zones.find((z) => z.id === body.zoneId);
        if (!zone) return fail(res, 400, 'Pick one of your domains.');
        try {
            wanted = cloudflare.hostnameFor(body.subdomain, zone);
        } catch (err) {
            return fail(res, 400, err.message);
        }
    }

    // Something else on the network: where it is, as a browser at home would open it.
    let target = null;
    if (key === 'custom') {
        try {
            target = await customTarget(body.origin);
        } catch (err) {
            return fail(res, 400, err.message);
        }
    }
    const what = target ? `${target.scheme}://${target.host}:${target.port}` : plan.service.label;

    // Refused here, before anything starts: inside the job it came only after the proxy had
    // been started and the app switched on and built, in a log the closed wizard no longer showed.
    try {
        placeOnName(plan.service, wanted);
    } catch (err) {
        return fail(res, 409, err.message, err.details ? { details: err.details } : undefined);
    }

    const extras = {
        target,
        auth: body.auth?.enabled
            ? { enabled: true, user: String(body.auth.user || '').trim(), password: String(body.auth.password || '') }
            : { enabled: false },
        allowlist: String(body.allowlist || '')
            .split(/[\s,]+/)
            .map((entry) => entry.trim())
            .filter(Boolean),
    };

    const job = startJob(`Publish ${what} on ${wanted}`, async (onLine) => {
        // --- the name -------------------------------------------------------
        let record = existing;
        if (record?.tunnel === 'on') {
            onLine(`Using ${wanted}, which is already on the tunnel.`);
        } else if (record) {
            await cloudflare.retryName(record.id, onLine);
        } else {
            record = await cloudflare.addName({ subdomain: body.subdomain, zoneId: body.zoneId }, onLine);
        }

        // --- whatever this service needs before it can answer ---------------
        // Running, not only switched on: an install left the flag on with nginx stopped (audit #4).
        if (!proxyEnabled() || !(await proxyRunning())) {
            onLine('Starting the reverse proxy and the tunnel connector.');
            await applyProxyState(true, onLine);
        } else if (!(await dockerctl.containerState(cloudflare.CONTAINER)).running) {
            onLine('Starting the tunnel connector.');
            await cloudflare.startConnector(onLine);
        }

        if (key === 'kaspad') {
            // The node's listeners follow whatever needs them; make the on-disk
            // args match before it comes up so a dependent service never starts
            // against a node that is not listening for it.
            await ensureNodeListeners(onLine);
        }

        if (['kachat', 'desktop'].includes(key)) {
            const appsCfg = apps.loadAppsConfig();
            if (!appsCfg[key]?.enabled) {
                onLine(`Switching ${apps.APPS[key].label} on. The first build can take a while.`);
                appsCfg[key].enabled = true;
                apps.saveAppsConfig(appsCfg);
                await applyAppConfig(key, appsCfg, onLine);
            }
        }

        // --- the service answers on it --------------------------------------
        onLine(`Publishing ${what} on ${record.domain}.`);
        if (extras.auth.enabled) onLine(`It will ask for a username and password (${extras.auth.user}).`);
        if (extras.allowlist.length) onLine(`Only these addresses will be let through: ${extras.allowlist.join(', ')}.`);
        // In this job's log: the tunnel's gRPC route and the node's gRPC listener follow the
        // new host inside saveProxyList, and what did not work out is said there.
        await attachDomain(plan.service, record.domain, extras, onLine);
        // A listener that still is not there fails the setup rather than ending on "Done".
        if (key === 'kaspad-grpc') await ensureNodeListeners(onLine);

        if (key === 'kaspad-grpc') {
            onLine(`Done. Apps connect to grpcs://${record.domain} (port 443). Switch gRPC on for the domain in Cloudflare too: Network, gRPC.`);
            return { domain: record.domain, url: `grpcs://${record.domain}` };
        }
        onLine(`Done. https://${record.domain} is live. Cloudflare serves the HTTPS; it can take a minute for a brand-new name to resolve everywhere.`);
        return { domain: record.domain, url: `https://${record.domain}` };
    });

    sendJson(res, 202, { ok: true, jobId: job.id, domain: wanted });
});

// ------------------------------------------------------------------- mining --

/**
 * Brings the bridge in line with the saved config: writes its YAML and port
 * override, then starts, recreates or removes the container. Disabling mining
 * removes the container rather than stopping it, so a stopped-but-present
 * stratum service can't be resurrected by an unrelated `compose up`.
 */
async function applyMiningConfig(cfg, onLine = () => {}) {
    const nodeCfg = loadNodeConfig();
    const published = bridge.writeBridgeFiles(cfg, nodeCfg);

    if (!cfg.enabled) {
        onLine('Mining disabled - removing the stratum bridge container.');
        await dockerctl.compose(['rm', '-sf', 'bridge'], { onLine, profile: 'mining' });
        return { enabled: false };
    }

    // The bridge dials the node over gRPC, so make sure that listener is on
    // before it starts. It comes on automatically now that mining is enabled.
    await ensureNodeListeners(onLine);

    onLine(`Stratum ports: ${cfg.instances.map((i) => `${i.stratumPort} (diff ${i.minShareDiff})`).join(', ')}`);
    onLine(`Published to the host: ${published.length ? published.join(', ') : 'none - local miners only'}`);
    onLine(`Connecting to kaspad gRPC on port ${ports(nodeCfg).grpc}.`);

    onLine('Building the stratum bridge image if needed...');
    await dockerctl.compose(['build', 'bridge'], { onLine, profile: 'mining', timeoutMs: 90 * 60_000 });

    // Saving mining settings is not asking for mining to start. This is reached
    // from the Save button on the mining tab, which carries `enabled` through
    // unchanged -- so recreating unconditionally started a bridge that was
    // deliberately stopped, on an edit that had nothing to do with running it.
    if ((await dockerctl.containerState(dockerctl.BRIDGE_CONTAINER)).running) {
        onLine('Restarting the stratum bridge with the new settings...');
        await dockerctl.compose(['up', '-d', '--no-deps', '--force-recreate', 'bridge'], {
            onLine,
            profile: 'mining',
            timeoutMs: 10 * 60_000,
        });
    } else {
        onLine('The stratum bridge is not running, so this applies the moment you switch it on.');
    }

    return { enabled: true, published };
}

/**
 * Network hashrate for the earnings maths. The bridge reports one, but it is
 * only running when mining is on -- the node can answer directly the rest of
 * the time, and is the more authoritative source anyway.
 */
async function networkHashesPerSecond(stats) {
    const fromBridge = Number(stats?.summary?.networkHashrate ?? 0);
    if (fromBridge > 0) return { value: fromBridge, source: 'bridge' };
    try {
        const r = await rpc.call('estimateNetworkHashesPerSecond', { windowSize: 1000 }, 6000);
        const value = Number(r?.networkHashesPerSecond ?? 0);
        if (value > 0) return { value, source: 'node' };
    } catch {
        /* node may still be syncing */
    }
    return { value: 0, source: null };
}

// ---- Testnet mining (bridge-testnet, bridge-testnet14): status and stats only. Each one's
// config is the mainnet bridge config rendered against its chain's node with stratum ports
// + 100 (Testnet 10) or + 200 (Testnet 14) (writeTestnetBridgeFiles), so there is nothing of
// its own to edit here. Counters are not accumulated or persisted: that state belongs to the
// mainnet bridge.
async function testnetMiningStatus(chain = 'testnet-10') {
    const spec = testnetSpec(chain);
    const cfg = bridge.loadBridgeConfig();
    const [state, nodeState, snapshot] = await Promise.all([
        dockerctl.containerState(spec.bridge.container),
        dockerctl.containerState(spec.container),
        nodeSnapshot(testnetChain.rpcFor(chain)),
    ]);
    const stats = state.running ? await bridge.fetchStats(bridge.testnetStatsUrl(chain)) : null;
    const synced = Boolean(snapshot.sync?.isSynced ?? snapshot.info?.isSynced ?? false);
    const reason = !nodeState.running
        ? `The ${spec.label} node is not running.`
        : !snapshot.reachable
          ? `The ${spec.label} node is still starting up.`
          : // Testnet 14 mines before its node counts itself synced (its miners' flags).
            !synced && chain !== 'testnet-14'
            ? `The ${spec.label} node is still syncing.`
            : null;
    return {
        testnet: true,
        chain,
        stratumOffset: spec.bridge.stratumOffset,
        // Shown for the stratum ports; `enabled` follows the testnet bridge itself.
        config: { ...cfg, enabled: state.exists },
        container: state,
        stats,
        version: await dockerctl.imageVersion(spec.bridge.container).catch(() => null),
        blockers: [],
        readiness: { ready: !reason, reason },
        publicIp: await network.publicIp(),
        lan: await network.primaryLanAddress(),
        extraSubnets: loadManagerConfig().scan.extraSubnets,
    };
}

/** This machine's address on the local network (shown on Proxy & domains). */
route('GET', /^\/api\/network\/lan$/, async (req, res) => {
    const lan = await network.primaryLanAddress();
    sendJson(res, 200, { ip: lan?.ip ?? null, iface: lan?.iface ?? null });
});

// ---- Testnet CPU miners (the Testnet view's Mining tab), one per chain (?chain=) ----------
route('GET', /^\/api\/cpuminer$/, async (req, res, match, url) => {
    const chain = chainFrom(url);
    const [state, stats] = await Promise.all([lifecycle.status(testnetSpec(chain).cpu.unit), cpuminer.stats(chain)]);
    sendJson(res, 200, { chain, config: cpuminer.loadConfig(chain), cpus: cpuminer.cpuCount(), state, stats });
});

route('PUT', /^\/api\/cpuminer$/, async (req, res, match, url) => {
    const chain = chainFrom(url);
    const spec = testnetSpec(chain);
    const body = await readBody(req);
    const { cfg, errors } = cpuminer.validate(body);
    if (errors.length) return fail(res, 400, errors.join(' '));
    cpuminer.saveConfig(cfg, chain);
    const state = await lifecycle.status(spec.cpu.unit);
    if (!state?.running) return sendJson(res, 200, { ok: true, config: cfg });
    // Running: recreate it on the new address / threads.
    const job = startJob(`Apply ${spec.label} miner settings`, (onLine) => lifecycle.setRunning(spec.cpu.unit, true, onLine));
    sendJson(res, 202, { ok: true, config: cfg, jobId: job.id });
});

route('GET', /^\/api\/mining$/, async (req, res, match, url) => {
    if (url.searchParams.get('net') === 'testnet') return sendJson(res, 200, await testnetMiningStatus(chainFrom(url)));
    const cfg = bridge.loadBridgeConfig();
    const [state, stats, version] = await Promise.all([
        dockerctl.containerState(dockerctl.BRIDGE_CONTAINER),
        cfg.enabled ? bridgeStatsWithIps() : Promise.resolve(null),
        dockerctl.imageVersion(dockerctl.BRIDGE_CONTAINER),
    ]);
    sendJson(res, 200, {
        config: cfg,
        container: state,
        stats,
        // The bridge ships in the node's release, so this should always match
        // the node. Showing it is how you would ever notice if it did not.
        version,
        blockers: bridge.miningBlockers(cfg, loadNodeConfig()),
        readiness: await nodeReadiness(),
        // Both addresses: a miner on the same network wants the LAN one, and
        // anything outside wants the public one through a forwarded port.
        publicIp: await network.publicIp(),
        lan: await network.primaryLanAddress(),
        extraSubnets: loadManagerConfig().scan.extraSubnets,
        ...(await miningEconomics(stats)),
    });
});

const proxyEnabled = () => loadManagerConfig().proxy.enabled === true;
/** Whether the reverse proxy's container is running now, which the flag alone does not say. */
const proxyRunning = async () => (await dockerctl.containerState(dockerctl.PROXY_CONTAINER).catch(() => null))?.running === true;

/**
 * Reloads nginx, unless the proxy is switched off. Several flows regenerate
 * proxy config as a side effect of something else (a node restart, a network
 * change); none of them should fail because a container the user chose not to
 * run is not there.
 */
async function reloadProxyIfRunning(onLine = () => {}) {
    if (!proxyEnabled()) {
        onLine('Reverse proxy is switched off, nothing to reload.');
        return;
    }
    try {
        await nginx.reload();
        onLine('Reloaded the reverse proxy.');
    } catch (err) {
        onLine(`Could not reload the reverse proxy: ${err.message}`);
    }
}

async function applyProxyState(enabled, onLine = () => {}) {
    const mgr = loadManagerConfig();
    mgr.proxy.enabled = enabled;
    saveManagerConfig(mgr);

    if (!enabled) {
        onLine('Stopping the reverse proxy and the tunnel connector. Every public name stops answering.');
        // Stopped, not removed: "installed" is the container being there, so removing it made
        // the sidebar offer Install and refuse Start (audit #2).
        await dockerctl.compose(['stop', 'proxy', 'cloudflared'], { onLine, profile: 'proxy', timeoutMs: 5 * 60_000 });
        return;
    }
    nginx.writeAll(loadProxies(), loadNodeConfig(), renderOptions());
    // Hosts saved while the proxy was off never synced the tunnel's gRPC routes (audit #12).
    // Before the connector starts, so a transport it needs is in .env when it is created
    // rather than costing it a second restart. A failure is said, not fatal: the proxy
    // itself is fine, and the next save or start tries again.
    await cloudflare.syncGrpc(onLine).catch((err) => onLine(`The tunnel route for gRPC was not updated: ${err.message}`));
    // The connector only with a run token; connecting the Cloudflare account writes one.
    const services = lifecycle.UNITS.proxy.services;
    onLine(services.includes('cloudflared') ? 'Starting the reverse proxy and the tunnel connector.' : 'Starting the reverse proxy. The tunnel connector starts once Cloudflare is connected.');
    await dockerctl.compose(['up', '-d', '--no-deps', ...services], { onLine, profile: 'proxy', timeoutMs: 5 * 60_000 });
}

/**
 * The bridge's stats, with each worker's mining address filled in from the
 * connection handshakes in its log. The address is what lets the panel link a
 * worker straight to its own dashboard, which for the common IceRiver on a home
 * network is a page on that box. Best-effort: a worker whose handshake is not
 * in the log tail simply has no link until it reconnects.
 */
async function bridgeStatsWithIps() {
    const stats = await bridge.fetchStats();
    if (stats?.reachable) {
        // One log read serves both: worker addresses for the dashboard links,
        // and the rejected-block tally the stats API does not carry. Read even
        // with no workers connected, since a block can still be rejected.
        const logs = await dockerctl.logs(dockerctl.BRIDGE_CONTAINER, 1500).catch(() => '');
        bridge.learnWorkerIps(logs);
        bridge.learnBlockOutcomes(logs);
        stats.workers = stats.workers.map((w) => ({ ...w, ip: bridge.workerIp(w.worker) }));
        if (stats.summary) stats.summary.rejectedBlocks = bridge.rejectedBlockCount();
    }
    // Persist the cumulative counters + found-block history so they survive a
    // bridge/computer restart; mutates the summary + blocks to the running totals.
    bridge.accumulateStats(stats);
    return stats;
}

/** Block reward, the next reduction, and what today's rate would pay. */
async function miningEconomics(stats, hashrateOverride = null) {
    const nodeCfg = loadNodeConfig();
    let dag = null;
    try {
        dag = await rpc.call('getBlockDagInfo', {}, 6000);
    } catch {
        return { reward: null, projection: null };
    }
    const daaScore = Number(dag.virtualDaaScore ?? 0);
    if (!daaScore) return { reward: null, projection: null };

    const reward = emission.rewardStatus(daaScore, nodeCfg.network);
    const net = await networkHashesPerSecond(stats);
    // The bridge reports worker hashrate in GH/s.
    const measured = Number(stats?.summary?.poolHashrate ?? 0) * 1e9;
    const hashrate = hashrateOverride ?? measured;

    return {
        reward,
        // What the earnings, and a found block's reward, are worth today. Best
        // effort and cached: absent when the price service cannot be reached.
        price: await price.kaspaPrice(),
        networkHashrate: net,
        projection:
            hashrate > 0 && net.value > 0
                ? {
                      ...emission.projectEarnings({
                          hashrate,
                          networkHashrate: net.value,
                          daaScore,
                          network: nodeCfg.network,
                      }),
                      hashrate,
                      measured,
                      hypothetical: hashrateOverride !== null,
                  }
                : { hashrate, measured, networkHashrate: net.value, horizons: [], share: 0, perDayKas: 0 },
    };
}

route('GET', /^\/api\/mining\/projection$/, async (req, res, match, url) => {
    const raw = url.searchParams.get('hashrate');
    const hashrate = raw === null ? null : Number(raw);
    if (raw !== null && (!Number.isFinite(hashrate) || hashrate < 0 || hashrate > 1e24)) {
        return fail(res, 400, 'Hashrate must be a positive number of hashes per second.');
    }
    const cfg = bridge.loadBridgeConfig();
    const stats = cfg.enabled ? await bridge.fetchStats() : null;
    sendJson(res, 200, await miningEconomics(stats, hashrate));
});

route('PUT', /^\/api\/mining$/, async (req, res) => {
    const body = await readBody(req);
    const { cfg, errors } = bridge.validateBridgeConfig(body.config ?? {});
    if (errors.length) return fail(res, 400, 'The mining configuration has problems.', { details: errors });

    const blockers = bridge.miningBlockers(cfg, loadNodeConfig());
    if (cfg.enabled) {
        const readiness = await nodeReadiness();
        if (!readiness.ready) {
            blockers.unshift(`${readiness.reason} You can switch mining on once the node is running and caught up.`);
        }
    }
    if (blockers.length) return fail(res, 409, 'Mining cannot start yet.', { details: blockers });

    bridge.saveBridgeConfig(cfg);
    const job = startJob(cfg.enabled ? 'Start stratum bridge' : 'Stop stratum bridge', (onLine) =>
        applyMiningConfig(cfg, onLine),
    );
    sendJson(res, 202, { ok: true, jobId: job.id, config: cfg });
});

route('POST', /^\/api\/mining\/scan$/, async (req, res) => {
    const body = await readBody(req);
    const mgr = loadManagerConfig();
    const extra = typeof body.extraSubnets === 'string' ? body.extraSubnets.trim() : mgr.scan.extraSubnets;

    if (extra !== mgr.scan.extraSubnets) {
        mgr.scan.extraSubnets = extra.slice(0, 500);
        saveManagerConfig(mgr);
    }

    try {
        const logs = await dockerctl.logs(dockerctl.BRIDGE_CONTAINER, 2000).catch(() => '');
        const knownMinerIps = await bridge.connectedMinerIps(logs);
        const result = await network.scanLan({ knownMinerIps, extra });
        sendJson(res, 200, { ...result, extraSubnets: extra });
    } catch (err) {
        fail(res, 502, err.message);
    }
});

route('GET', /^\/api\/mining\/stats$/, async (req, res, match, url) => {
    if (url.searchParams.get('net') === 'testnet') {
        const chain = chainFrom(url);
        const state = await dockerctl.containerState(testnetSpec(chain).bridge.container);
        if (!state.running) return sendJson(res, 200, { enabled: state.exists, reachable: false, workers: [], blocks: [] });
        return sendJson(res, 200, { enabled: true, ...(await bridge.fetchStats(bridge.testnetStatsUrl(chain))) });
    }
    const cfg = bridge.loadBridgeConfig();
    if (!cfg.enabled) return sendJson(res, 200, { enabled: false, reachable: false, workers: [], blocks: [] });
    sendJson(res, 200, { enabled: true, ...(await bridgeStatsWithIps()) });
});

route('POST', /^\/api\/mining\/(start|stop|restart)$/, async (req, res, match) => {
    const action = match[1];
    const cfg = bridge.loadBridgeConfig();
    if (!cfg.enabled) return fail(res, 409, 'Mining is switched off. Enable it first.');

    const job = startJob(`${action} stratum bridge`, async (onLine) => {
        if (action === 'start') await dockerctl.compose(['up', '-d', 'bridge'], { onLine, profile: 'mining' });
        else if (action === 'stop') await dockerctl.compose(['stop', 'bridge'], { onLine, profile: 'mining' });
        else await dockerctl.compose(['restart', 'bridge'], { onLine, profile: 'mining' });
    });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

// --------------------------------------------------------------------- apps --

/**
 * Brings an optional app in line with its saved config. Disabling removes the
 * containers rather than stopping them, matching how mining behaves: a stopped
 * service could otherwise be restarted by an unrelated `compose up`.
 */
// The services built from source. The rest are stock images (databases, cache)
// with nothing to build, and asking compose to build them errors.
const BUILDABLE_SERVICES = new Set(['kachat-app', 'kachat-desktop']);

async function applyAppConfig(name, cfg, onLine = () => {}) {
    const app = apps.APPS[name];
    const settings = cfg[name];

    await apps.ensureSecrets((line) => onLine(line));
    apps.writeAppsEnv(cfg);
    apps.renderAppsPortsOverride(cfg);

    if (!settings.enabled) {
        onLine(`${app.label} disabled - removing its containers.`);
        await dockerctl.compose(['rm', '-sf', ...app.services], { onLine, profile: app.profile, timeoutMs: 10 * 60_000 });
        return { enabled: false };
    }

    onLine(`${app.label}: tracking ${app.repo}@${settings.ref}`);
    if (name === 'kachat') {
        onLine(`Reading the chain from the node in this stack (wRPC borsh, ${settings.network}).`);
        onLine('First build compiles the indexer from Rust source - expect this to take a while.');
    }

    // The indexer and bot dial the node over wRPC-Borsh (and the bot over gRPC
    // too), so make sure those listeners are on before their container starts.
    // They come on automatically now that the app is enabled.
    if (name === 'kachat' || name === 'bot') await ensureNodeListeners(onLine);

    // The commit to record is the one the build starts from, read *before* it: a push during a
    // long build must leave the record behind (update available), never ahead (KQS-007).
    const upstream = await apps.checkUpstream(name, cfg).catch((err) => {
        onLine(`Could not read the upstream commit: ${err.message}`);
        return null;
    });

    onLine('Building images if needed...');
    await dockerctl.compose(['build', ...app.services.filter((sv) => BUILDABLE_SERVICES.has(sv))], {
        onLine,
        profile: app.profile,
        timeoutMs: 120 * 60_000,
    });

    onLine('Starting containers...');
    await dockerctl.compose(['up', '-d', ...app.services], { onLine, profile: app.profile, timeoutMs: 20 * 60_000 });
    // As in Update: a cancel that landed after the last docker call must not leave a record of
    // a build the queue calls cancelled (audit S7).
    dockerctl.throwIfCancelled();

    // Record what was built so "commits behind" can be answered later.
    if (upstream) {
        apps.writeBuildRecord(name, { sha: upstream.latestSha, ref: settings.ref, builtAt: new Date().toISOString() });
        onLine(`Built from ${upstream.shortSha}.`);
    }

    // The bot needs a wallet to pay for the notifications it sends. Rather than
    // make someone paste a private key, create one here from the bot's own
    // Kaspa library the moment its image exists, so installing it leaves a
    // funded-and-ready address waiting on the KaChat Bot tab. Only when there
    // is not one already, so a reinstall never abandons a funded wallet.
    if (name === 'bot' && !bot.hasKey()) {
        try {
            onLine('Creating the notification wallet...');
            const wallet = await botGenerateWallet(cfg.bot.network);
            bot.saveWallet({ privateKeyHex: wallet.privateKeyHex, address: wallet.address });
            onLine(`Sending wallet created: ${wallet.address}`);
            onLine('Fund it with a little KAS, then set who to watch and who to notify on the KaChat Bot tab.');
        } catch (err) {
            onLine(`Could not create the wallet automatically (${err.message}). Create it on the KaChat Bot tab instead.`);
        }
    }

    onLine(`${app.label} is up.`);
    return { enabled: true };
}

// -------------------------------------------------------- browser extension --

// The K browser extension (repo KaPay-Browser-Extension): built here, loaded into a browser in developer mode. Nothing runs,
// so it is a unit with an install and an uninstall and no switch (runnable: false).
lifecycle.registerUnit('extension', {
    label: 'K Extension',
    tab: 'extension',
    data: 'the built extension folders and zips. A browser that loaded it keeps its own copy until you remove it there',
    hooks: {
        async status() {
            const installed = extension.isInstalled();
            return { installed, running: false, runnable: false, status: installed ? 'ready' : 'absent' };
        },
        install: (onLine) => extension.build(onLine),
        async setRunning() {
            throw new Error('The K Extension has nothing to run here: load it in your browser.');
        },
        uninstall: ({ onLine }) => extension.uninstall(onLine),
    },
});

route('GET', /^\/api\/extension$/, async (req, res) => {
    sendJson(res, 200, { repo: extension.REPO, ref: extension.REF, targets: extension.TARGETS, build: extension.buildInfo() });
});

/** The newest commit on the tracked branch, for "is there an update". */
route('GET', /^\/api\/extension\/latest$/, async (req, res) => {
    try {
        sendJson(res, 200, await selfservice.latestCommit({ repo: extension.REPO, ref: extension.REF }));
    } catch (err) {
        fail(res, 502, err.message);
    }
});

/** Update and Rebuild are the same thing: build the branch as it is now. */
route('POST', /^\/api\/extension\/build$/, async (req, res) => {
    const job = startJob('Build the K Extension', (onLine) => extension.build(onLine));
    sendJson(res, 202, { ok: true, jobId: job.id });
});

route('GET', /^\/api\/extension\/download\/([a-z]+)$/, async (req, res, match) => {
    const pkg = extension.packageFile(match[1]);
    if (!pkg) return fail(res, 404, 'There is no build of that yet. Install the K Extension first.');
    res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${pkg.name}"`,
        'Content-Length': fs.statSync(pkg.file).size,
        'Cache-Control': 'no-store',
    });
    fs.createReadStream(pkg.file).pipe(res);
});

// ---------------------------------------------------------------- kassigner --

route('GET', /^\/api\/kassigner$/, async (req, res) => {
    const state = kassigner.loadState();
    sendJson(res, 200, {
        state,
        repo: kassigner.REPO,
        boards: kassigner.availableBoards(state),
        factory: kassigner.FACTORY,
    });
});

/** Switching it on fetches every image and checks each against its hash. */
route('PUT', /^\/api\/kassigner$/, async (req, res) => {
    const body = await readBody(req);
    if (!body.enabled) {
        kassigner.disable();
        return sendJson(res, 200, { ok: true, state: kassigner.loadState() });
    }
    const job = startJob('Fetch and verify KasSigner firmware', (onLine) =>
        kassigner.prepare(body.tag || null, onLine),
    );
    sendJson(res, 202, { ok: true, jobId: job.id });
});

/**
 * Re-checks the firmware on disk against the hashes GitHub publishes now.
 *
 * A job rather than a plain request: it fetches from GitHub and hashes every
 * file, and the point of it is the log rather than the verdict, so it belongs
 * where the panel already streams long output from.
 */
route('POST', /^\/api\/kassigner\/verify$/, async (req, res) => {
    const body = await readBody(req);
    const job = startJob('Verify KasSigner firmware', (onLine) => kassigner.verify(body.tag || null, onLine));
    sendJson(res, 202, { ok: true, jobId: job.id });
});

/**
 * Rebuilds a release from its source and compares every file with its SHA256SUMS: the check
 * KasSigner's REPRODUCIBLE.md describes, done here rather than by hand. A queue job like any
 * long build, so it can be watched and cancelled; it can take an hour or more.
 */
route('POST', /^\/api\/kassigner\/rebuild$/, async (req, res) => {
    const body = await readBody(req);
    const tag = typeof body.tag === 'string' && /^v[0-9A-Za-z.-]{1,40}$/.test(body.tag) ? body.tag : null;
    const job = startJob('Rebuild KasSigner from source', (onLine) => kassigner.rebuildCheck(tag, onLine));
    sendJson(res, 202, { ok: true, jobId: job.id });
});

route('GET', /^\/api\/kassigner\/releases$/, async (req, res, match, url) => {
    try {
        const releases = await kassigner.listReleases({ force: url.searchParams.get('force') === '1' });
        sendJson(res, 200, { releases: releases.map(({ tag, prerelease, publishedAt }) => ({ tag, prerelease, publishedAt })) });
    } catch (err) {
        fail(res, 502, err.message);
    }
});

route('GET', /^\/api\/kassigner\/devices$/, async (req, res) => {
    try {
        sendJson(res, 200, { devices: await kassigner.detectDevices() });
    } catch (err) {
        fail(res, 500, err.message);
    }
});

route('POST', /^\/api\/kassigner\/flash$/, async (req, res) => {
    const body = await readBody(req);
    const state = kassigner.loadState();
    if (!state.enabled) return fail(res, 409, 'Switch KasSigner on first, so the firmware is downloaded and checked.');

    const job = startJob(`Write firmware to ${body.port}`, (onLine) =>
        kassigner.flash({ port: body.port, board: body.board, image: body.image || 'full', onLine }),
    );
    sendJson(res, 202, { ok: true, jobId: job.id });
});

/**
 * Puts a board back to the software it shipped with. Not gated on KasSigner
 * being switched on: somebody done with it should not have to download every
 * KasSigner image first just to be rid of it.
 */
route('POST', /^\/api\/kassigner\/factory-restore$/, async (req, res) => {
    const body = await readBody(req);
    // Own names only: `constructor` and the like are on every object.
    if (!Object.hasOwn(kassigner.FACTORY, String(body.board))) return fail(res, 400, 'There is no factory firmware for that board here.');

    const job = startJob(`Restore factory firmware to ${body.port}`, (onLine) =>
        kassigner.restoreFactory({ port: body.port, board: body.board, onLine }),
    );
    sendJson(res, 202, { ok: true, jobId: job.id });
});

route('GET', /^\/api\/apps$/, async (req, res) => {
    const cfg = apps.loadAppsConfig();
    const nodeCfg = loadNodeConfig();

    const state = {};
    for (const [name, app] of Object.entries(apps.APPS)) {
        const [container, published] = await Promise.all([
            dockerctl.containerState(app.container),
            dockerctl.publishedPorts(app.container),
        ]);
        state[name] = {
            label: app.label,
            repo: app.repo,
            container,
            published,
            build: apps.readBuildRecord(name),
            blockers: apps.appBlockers(name, cfg, nodeCfg),
            lastRun: apps.readLastRun(name),
        };
    }
    sendJson(res, 200, { config: cfg, apps: state, readiness: await nodeReadiness() });
});

route('PUT', /^\/api\/apps\/(kachat|desktop)$/, async (req, res, match) => {
    const name = match[1];
    const body = await readBody(req);

    // Validate the whole document so one app's edit cannot corrupt the other's
    // stored settings, then apply only the app that was asked for.
    const current = apps.loadAppsConfig();
    const merged = { ...current, [name]: { ...current[name], ...(body.config ?? {}) } };
    const { cfg, errors } = apps.validateAppsConfig(merged);
    if (errors.length) return fail(res, 400, 'The configuration has problems.', { details: errors });

    const blockers = apps.appBlockers(name, cfg, loadNodeConfig());
    if (cfg[name].enabled && apps.APPS[name].needsSyncedNode) {
        const readiness = await nodeReadiness();
        if (!readiness.ready) {
            blockers.unshift(`${readiness.reason} You can switch ${apps.APPS[name].label} on once the node is running and caught up.`);
        }
    }
    if (blockers.length) return fail(res, 409, `${apps.APPS[name].label} cannot start yet.`, { details: blockers });

    apps.saveAppsConfig(cfg);
    // All this job keeps of the request is what it was for: on or off, at which ref. A job
    // can wait in the queue, and the whole document captured here would then be written
    // back over settings saved meanwhile -- push keys, the other apps (audit #11).
    const { enabled, ref } = cfg[name];
    const job = startJob(`${enabled ? 'Start' : 'Stop'} ${apps.APPS[name].label}`, async (onLine) => {
        const live = apps.loadAppsConfig();
        live[name] = { ...live[name], enabled, ref };

        // Remember how this turned out. The job itself only lives in memory, so
        // without a record on disk a failed build is indistinguishable from one
        // that is still running as soon as the manager restarts.
        apps.writeLastRun(name, { ok: null, error: null, enabled });

        // Docker's own error says which build step died but not why; the reason
        // is a line the compiler printed further up, which only ever appears in
        // the streamed output. Keeping the tail of it means the panel can say
        // something more useful than "exit code 101".
        const output = [];
        const capture = (line) => {
            output.push(line);
            if (output.length > 400) output.shift();
            onLine(line);
        };

        try {
            const result = await applyAppConfig(name, live, capture);
            apps.writeLastRun(name, { ok: true, error: null, enabled });
            return result;
        } catch (err) {
            apps.writeLastRun(name, {
                ok: false,
                error: `${output.join('\n')}\n${err.message}`,
                enabled,
            });
            throw err;
        }
    });
    sendJson(res, 202, { ok: true, jobId: job.id, config: cfg });
});

route('GET', /^\/api\/apps\/(kachat|desktop|bot)\/refs$/, async (req, res, match, url) => {
    try {
        sendJson(res, 200, await apps.listRefs(match[1], { force: url.searchParams.get('force') === '1' }));
    } catch (err) {
        fail(res, 502, err.message);
    }
});

// The bot's wallet is created and its address derived by the bot's own image,
// running gen_wallet.py against the same Kaspa SDK it sends with, so the
// address is always exactly the one it will spend from.
const botImageTag = () => `kaspa-one-click/kachat-bot:${apps.imageTagFor((readEnvFile().BOT_REF || 'main').trim())}`;

// A private key never goes on a command line (KQS-011): `docker run` names the variable and
// takes its value from this process's environment, and inside the container gen_wallet.py
// gets its --from-key through sys.argv set in-process, which no `ps` (host or container) sees.
const GEN_WALLET_FROM_ENV =
    "import os, runpy, sys; sys.argv = ['gen_wallet.py', '--network', os.environ['BOT_NET'], '--from-key', os.environ['BOT_FROM_KEY']]; runpy.run_path('gen_wallet.py', run_name='__main__')";

async function botGenerateWallet(network, fromKey = null) {
    const net = network || 'mainnet';
    const args = fromKey
        ? ['run', '--rm', ...bots.BOT_USER_ARGS, '-e', 'BOT_NET', '-e', 'BOT_FROM_KEY', '--entrypoint', 'python', botImageTag(), '-c', GEN_WALLET_FROM_ENV]
        : ['run', '--rm', ...bots.BOT_USER_ARGS, '--entrypoint', 'python', botImageTag(), 'gen_wallet.py', '--network', net];
    const { stdout } = await dockerctl.docker(args, {
        timeoutMs: 60_000,
        env: fromKey ? { BOT_NET: net, BOT_FROM_KEY: fromKey } : undefined,
    });
    const line = stdout.trim().split('\n').filter(Boolean).pop() || '';
    let parsed;
    try {
        parsed = JSON.parse(line);
    } catch {
        throw new Error('The wallet generator returned unexpected output.');
    }
    if (!parsed.address) throw new Error('The wallet generator did not return an address.');
    return parsed;
}

/**
 * Has a bot deliver one KaChat message to you (the panel's hashrate and low-balance alerts).
 * Bots are public and have no owner, so it goes to your address from Bot > Wallet, through the
 * Mining notifier when there is one, else any bot that is on. `botd.py --send` hands it to the
 * running daemon (its outbox) so it never races the daemon's own sends from the same wallet.
 */
async function botSendMessage(text, viaId = null) {
    const to = bots.readPayout();
    if (!to) throw new Error('Set your Kaspa address in Bot > Wallet to get alerts in K.');
    const on = bots
        .readBots()
        .bots.filter((b) => b.enabled !== false)
        // A given bot first (the one an alert is about), else the Mining notifier, else any.
        .sort((a, b) => (b.id === viaId) - (a.id === viaId) || (b.type === 'mining') - (a.type === 'mining'));
    if (!on.length) throw new Error('No bot is set up and on, so there is nothing to send the alert with.');
    bots.ownBotState(); // the one-off runs as the bot user (BOT-008/009)
    return dockerctl.compose(
        ['run', '--rm', ...bots.BOT_USER_ARGS, '-T', '--no-deps', '--entrypoint', 'python', 'kachat-bot', 'botd.py', '--send', on[0].id, text, '--to', to],
        { profile: 'bot', timeoutMs: 3 * 60_000 },
    );
}

/**
 * Watches the stratum bridge's pool hashrate and, when the bot is asked to, has
 * it send a KaChat message if the rate drops past the chosen percentage.
 *
 * The reference is the highest reading over the last half hour, so "dropped X%"
 * means "X% below your recent level" -- a rig going offline, not ordinary
 * variance. It waits until there is enough history to have a level at all, only
 * fires once per drop (re-arming when the rate comes back), and holds a minimum
 * gap between alerts so a flapping miner cannot spam the chain. A bridge that is
 * not answering is mining being off, not a drop, so nothing is sent then.
 */
let hrReadings = [];
let hrAlerted = false;
let hrLastAlertAt = 0;
const HR_WINDOW_MS = 30 * 60_000;
const HR_MIN_SPAN_MS = 10 * 60_000;
const HR_MIN_INTERVAL_MS = 60 * 60_000;

const fmtGhs = (ghs) => {
    const th = ghs / 1000;
    if (th >= 1000) return `${(th / 1000).toFixed(2)} PH/s`;
    if (th >= 1) return `${th.toFixed(2)} TH/s`;
    return `${ghs.toFixed(1)} GH/s`;
};

async function hashrateWatchTick() {
    const config = bot.readConfig();
    if (!config.hashrateAlert) {
        hrReadings = [];
        hrAlerted = false;
        return;
    }

    let stats;
    try {
        stats = await bridge.fetchStats();
    } catch {
        return;
    }
    if (!stats?.reachable || !stats.summary) return; // mining off / bridge down

    const now = Date.now();
    const current = Number(stats.summary.poolHashrate) || 0;
    hrReadings.push({ t: now, hr: current });
    hrReadings = hrReadings.filter((r) => now - r.t <= HR_WINDOW_MS);
    if (now - hrReadings[0].t < HR_MIN_SPAN_MS) return; // still learning the level

    const reference = Math.max(...hrReadings.map((r) => r.hr));
    if (reference <= 0) return;
    const pct = Math.max(1, Math.min(99, Number(config.hashrateDropPct) || 25));
    const threshold = reference * (1 - pct / 100);

    if (current >= threshold) {
        hrAlerted = false; // recovered / armed
        return;
    }
    if (hrAlerted || now - hrLastAlertAt < HR_MIN_INTERVAL_MS || !config.complete) return;

    const dropPct = Math.round((1 - current / reference) * 100);
    const message = `Hashrate alert: your pool hashrate dropped about ${dropPct}% (now ${fmtGhs(current)}, was ${fmtGhs(reference)}). Check your miners.`;
    try {
        await botSendMessage(message);
        hrAlerted = true;
        hrLastAlertAt = now;
        log(`hashrate-alert: sent (${dropPct}% drop)`);
    } catch (err) {
        log(`hashrate-alert: could not send: ${err.message}`);
    }
}

function startHashrateWatch() {
    const timer = setInterval(() => hashrateWatchTick().catch(() => {}), 2 * 60_000);
    timer.unref?.();
}

// Fold the bridge's live counters into the persistent tally on a steady cadence,
// so blocks-found / shares / uptime and the found-block history keep accumulating
// (and a bridge restart gets banked) even when nobody has the mining tab open.
async function miningStatsPersistTick() {
    if (!bridge.loadBridgeConfig().enabled) return;
    const stats = await bridge.fetchStats();
    bridge.accumulateStats(stats);
}
function startMiningStatsPersist() {
    const timer = setInterval(() => miningStatsPersistTick().catch(() => {}), 60_000);
    timer.unref?.();
}

/**
 * Watches every KaChat bot's wallet (KQS-023: the v2 bots, not the old Block Notifier wallet,
 * which v2 no longer shows) and messages you, at your Bot > Wallet address, once a bot drops
 * under 0.5 KAS, through that bot, while it can still afford the message. Once per low spell
 * per bot, re-armed when it is topped up past the line, with a minimum gap so a balance hovering
 * at the line cannot ping repeatedly. A node that cannot be reached is not "low".
 */
const LOWBAL_KAS = 0.5;
const LOWBAL_MIN_INTERVAL_MS = 6 * 60 * 60_000;
const lowBal = new Map(); // bot id -> { alerted, lastAt }

async function lowBalanceWatchTick() {
    if (!bots.readPayout()) return;
    for (const b of bots.readBots().bots) {
        if (b.enabled === false || !b.address) continue;
        const balanceKas = await botBalanceKas(b.address);
        if (balanceKas === null) continue; // node not reachable or still syncing
        const st = lowBal.get(b.id) ?? { alerted: false, lastAt: 0 };
        lowBal.set(b.id, st);
        if (balanceKas >= LOWBAL_KAS || balanceKas <= 0) {
            if (balanceKas >= LOWBAL_KAS) st.alerted = false; // topped up: armed again
            continue;
        }
        const now = Date.now();
        if (st.alerted || now - st.lastAt < LOWBAL_MIN_INTERVAL_MS) continue;
        const title = bots.catalogType(b.type)?.title ?? 'bot';
        const message =
            `Wallet alert: your ${title} is low, ${balanceKas.toFixed(4)} KAS left (under ${LOWBAL_KAS} KAS). ` +
            `Top up ${b.address} so it can keep sending messages.`;
        try {
            await botSendMessage(message, b.id);
            st.alerted = true;
            st.lastAt = now;
            log(`low-balance-alert: ${b.id} (${balanceKas.toFixed(4)} KAS left)`);
        } catch (err) {
            log(`low-balance-alert: could not send for ${b.id}: ${err.message}`);
        }
    }
}

function startLowBalanceWatch() {
    const timer = setInterval(() => lowBalanceWatchTick().catch(() => {}), 5 * 60_000);
    timer.unref?.();
}

// ---------------------------------------------------------------- kachat bot --

/**
 * The block notifier's settings.
 *
 * One of them is a wallet key, so this is the shape of every route here: it
 * goes in, it never comes back out, and an empty one on the way in means "keep
 * the one you have" rather than "clear it".
 */
route('GET', /^\/api\/bot$/, async (req, res) => {
    const cfg = apps.loadAppsConfig();
    sendJson(res, 200, {
        config: bot.readConfig(),
        app: { ref: apps.botRef(cfg), network: cfg.bot.network },
        container: await lifecycle.status('bot'),
        blockers: apps.appBlockers('bot', cfg, loadNodeConfig(), {
            testnetNode: (await dockerctl.containerState(KASPAD_TESTNET_CONTAINER)).exists,
        }),
        node: { network: loadNodeConfig().network },
        build: apps.readBuildRecord('bot'),
        history: bot.readHistory(50),
    });
});

route('PUT', /^\/api\/bot$/, async (req, res) => {
    const body = await readBody(req);
    const problems = bot.validate(body, { existingKey: bot.hasKey() });
    if (problems.length) return fail(res, 400, 'That is not usable yet.', { details: problems });

    bot.writeConfig(body);

    const cfg = apps.loadAppsConfig();
    if (body.network) cfg.bot.network = body.network === 'testnet-10' ? 'testnet-10' : 'mainnet';
    if (body.ref) cfg.bot.ref = String(body.ref).trim() || 'main';
    apps.saveAppsConfig(cfg);
    apps.writeAppsEnv(cfg);

    // Its settings are read once, at startup, from a file the container has
    // already mounted -- so a running bot has to be recreated, and a stopped
    // one is left stopped. Saving a setting has never started anything here.
    const state = await lifecycle.status('bot');
    if (!state.installed || !state.running) {
        return sendJson(res, 200, { ok: true, config: bot.readConfig(), restarted: false });
    }

    const job = startJob('Restart KaChat Bot', async (onLine) => {
        onLine('Recreating the bot so it reads the new settings.');
        await dockerctl.compose(['up', '-d', '--no-deps', '--force-recreate', 'kachat-bot'], {
            onLine,
            profile: 'bot',
            timeoutMs: 10 * 60_000,
        });
    });
    sendJson(res, 202, { ok: true, jobId: job.id, config: bot.readConfig(), restarted: true });
});

/**
 * Saves one field on its own, so each has its own Save button and a value
 * locked in here survives a refresh. Network and ref live in apps.json; the
 * rest live in the bot's env file.
 */
route('POST', /^\/api\/bot\/field$/, async (req, res) => {
    const body = await readBody(req);
    const field = String(body.field ?? '');
    const problems = bot.validateField(field, body.value);
    if (problems.length) return fail(res, 400, problems[0], { details: problems });

    if (field === 'network' || field === 'ref') {
        const cfg = apps.loadAppsConfig();
        if (field === 'network') cfg.bot.network = body.value === 'testnet-10' ? 'testnet-10' : 'mainnet';
        else cfg.bot.ref = String(body.value).trim() || 'main';
        apps.saveAppsConfig(cfg);
        apps.writeAppsEnv(cfg);
    } else {
        bot.savePartial({ [field]: body.value });
    }
    // Deliberately no restart: saving a field locks it in, it takes effect the
    // next time the bot starts. "Save settings" is what restarts a running bot.
    sendJson(res, 200, { ok: true, config: bot.readConfig() });
});

/**
 * Sends a test notification: one real KaChat message now, with sample figures,
 * so the setup can be proven without waiting for a block. Runs the bot's own
 * image with --test, on the bot network and env, and streams what it says.
 */
route('POST', /^\/api\/bot\/test$/, async (req, res) => {
    const state = await lifecycle.status('bot');
    if (!state.installed) return fail(res, 409, 'Install the KaChat Bot first.');
    if (!bot.readConfig().complete) {
        return fail(res, 409, 'Fill in and save the mining address, alias, receiver key and wallet first.');
    }
    const job = startJob('Send a test notification', async (onLine) => {
        onLine('Sending a test notification through the bot. This is a real message and costs a small fee.');
        await dockerctl.compose(
            ['run', '--rm', '-T', '--no-deps', '--entrypoint', 'python', 'kachat-bot', 'watcher.py', '--test'],
            { onLine, profile: 'bot', timeoutMs: 3 * 60_000 },
        );
        onLine('If it reported the message sent, it is on its way to you in K. An empty wallet means fund it first.');
    });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

/**
 * The sending wallet: its address (to fund) and balance. Derives the address
 * from a stored-but-unrecorded key if needed, and reads the balance from the
 * node's UTXO index.
 */
route('GET', /^\/api\/bot\/wallet$/, async (req, res) => {
    const cfg = apps.loadAppsConfig();
    const hasKey = bot.hasKey();
    let address = bot.walletAddress();

    // A pasted key has no recorded address; derive it once from the bot image.
    if (!address && hasKey && (await lifecycle.status('bot')).installed) {
        try {
            address = (await botGenerateWallet(cfg.bot.network, bot.walletKey())).address;
            bot.saveWallet({ address });
        } catch {
            /* leave it empty; the panel explains the address is not known yet */
        }
    }

    let balanceKas = null;
    if (address) {
        try {
            const r = await botRpc().call('getBalanceByAddress', { address }, 6000);
            balanceKas = Number(r?.balance ?? 0) / 1e8;
        } catch {
            /* node not reachable or still syncing; balance stays unknown */
        }
    }

    sendJson(res, 200, { hasKey, address, balanceKas, network: cfg.bot.network });
});

/** Creates a fresh sending wallet. Refuses to overwrite a funded one blindly. */
route('POST', /^\/api\/bot\/wallet$/, async (req, res) => {
    const body = await readBody(req);
    if (bot.walletKey() && !body.force) {
        return fail(res, 409, 'A wallet already exists. Creating another abandons any funds on the current one.', {
            details: ['Reveal and back up the current key first, then confirm to replace it.'],
        });
    }
    const state = await lifecycle.status('bot');
    if (!state.installed) {
        return fail(res, 409, 'Install the KaChat Bot first. The wallet is created with its own Kaspa library.');
    }

    const cfg = apps.loadAppsConfig();
    try {
        const wallet = await botGenerateWallet(cfg.bot.network);
        const saved = bot.saveWallet({ privateKeyHex: wallet.privateKeyHex, address: wallet.address });
        if (state.running) {
            const job = startJob('Load the new wallet into the bot', async (onLine) => {
                onLine(`New sending wallet: ${saved.address}`);
                await dockerctl.compose(['up', '-d', '--no-deps', '--force-recreate', 'kachat-bot'], {
                    onLine,
                    profile: 'bot',
                    timeoutMs: 10 * 60_000,
                });
            });
            return sendJson(res, 202, { ok: true, jobId: job.id, address: saved.address });
        }
        sendJson(res, 200, { ok: true, address: saved.address });
    } catch (err) {
        fail(res, 502, err.message);
    }
});

/**
 * Hands back the wallet key, only when asked and only with the panel password typed
 * again (audit #34): a session left signed in on some browser is not the owner, and a
 * key once shown can empty the wallet with no way back. It is the user's own key, and
 * backing it up is the whole point of showing it.
 */
route('POST', /^\/api\/bot\/wallet\/reveal$/, async (req, res) => {
    const body = await readBody(req);
    if (!(await confirmPassword(req, res, body.current))) return;
    const key = bot.walletKey();
    if (!key) return fail(res, 404, 'No wallet key is stored.');
    sendJson(res, 200, { privateKeyHex: key });
});

// -------------------------------------------------------------- bots (v2) --
// The Bot tab's squares (lib/bots.js): each bot has its own wallet and is set up in KaChat by
// talking to it. These routes only write which bots exist and read what they report.

/** The node the bot itself dials: the testnet node for a testnet-10 bot, else this one. */
function botRpc() {
    if (apps.loadAppsConfig().bot?.network !== 'testnet-10') return rpc;
    rpcTestnet.setUrl(testnetRpcUrl());
    return rpcTestnet;
}

async function botBalanceKas(address) {
    try {
        const r = await botRpc().call('getBalanceByAddress', { address }, 6000);
        return Number(r?.balance ?? 0) / 1e8;
    } catch {
        return null;
    }
}

/**
 * Whether the bot image (BOT_REF) is built and is v2: an image from before v2 reached main
 * carries the same tag but runs watcher.py, so the new bots need Updates, Rebuild first.
 */
async function botImageBuilt() {
    return dockerctl
        .docker(['image', 'inspect', '--format', '{{json .Config.Cmd}}', botImageTag()], { timeoutMs: 15_000 })
        .then(({ stdout }) => stdout.includes('botd.py'))
        .catch(() => false);
}

route('GET', /^\/api\/bots$/, async (req, res, match, url) => {
    const state = await lifecycle.status('bot');
    const imageBuilt = Boolean(state?.installed) && (await botImageBuilt());
    const list = bots.readBots().bots.map(bots.view);
    // The node answers balances even before the bot has run and reported its own, and always on
    // a square's Refresh (?fresh=1): what the bot last reported can be up to a minute old.
    const fresh = url.searchParams.get('fresh') === '1';
    await Promise.all(
        list.map(async (b) => {
            const live = fresh || b.status?.balanceSompi == null ? await botBalanceKas(b.address) : null;
            b.balanceKas = live ?? (b.status?.balanceSompi != null ? Number(b.status.balanceSompi) / 1e8 : null);
        }),
    );
    sendJson(res, 200, {
        installed: Boolean(state?.installed),
        running: Boolean(state?.running),
        // Installed, but its image is not the new bot yet: Updates, Rebuild first.
        needsRebuild: Boolean(state?.installed) && !imageBuilt,
        network: apps.loadAppsConfig().bot.network,
        catalog: bots.CATALOG,
        bots: list,
    });
});

/** Set up a square: a fresh wallet and pairing code for that kind of bot. */
route('POST', /^\/api\/bots$/, async (req, res) => {
    const body = await readBody(req);
    const kind = bots.catalogType(String(body.type || ''));
    if (!kind) return fail(res, 400, 'Unknown kind of bot.');
    if (!(await lifecycle.status('bot'))?.installed) {
        return fail(res, 409, 'Install the KaChat Bot first: its wallets are created with its own Kaspa library.');
    }
    if (!(await botImageBuilt())) {
        return fail(res, 409, 'Rebuild the KaChat Bot first (Bot, Updates, Rebuild): the new bots need the new bot program, which is not built on this machine yet.');
    }
    try {
        const wallet = await botGenerateWallet(apps.loadAppsConfig().bot.network);
        const doc = bots.readBots();
        const entry = {
            id: bots.newId(kind.type),
            type: kind.type,
            enabled: true,
            privateKeyHex: wallet.privateKeyHex,
            address: wallet.address,
            pairingCode: bots.newPairingCode(),
        };
        doc.bots.push(entry);
        bots.writeBots(doc);
        sendJson(res, 200, { ok: true, bot: bots.view(entry) });
    } catch (err) {
        fail(res, 502, err.message);
    }
});

// Wallet sub-tab: the payout address "Send to wallet" uses.
route('GET', /^\/api\/bots\/payout$/, async (req, res) => {
    sendJson(res, 200, { address: bots.readPayout(), network: apps.loadAppsConfig().bot.network });
});

route('PUT', /^\/api\/bots\/payout$/, async (req, res) => {
    const body = await readBody(req);
    const address = String(body.address || '').trim();
    const problem = bots.payoutProblem(address, apps.loadAppsConfig().bot.network);
    if (problem) return fail(res, 400, problem);
    bots.writePayout(address);
    sendJson(res, 200, { ok: true, address });
});

/**
 * "Send to wallet": the bot sends everything in its wallet to the payout address, in one go,
 * minus the network fee (botd.py --sweep, handed to the running bot so it never races its
 * own messages from the same wallet).
 */
route('POST', /^\/api\/bots\/([a-z0-9-]+)\/sweep$/, async (req, res, match) => {
    const id = match[1];
    const body = await readBody(req);
    if (String(body.confirm || '') !== id) return fail(res, 400, 'The request did not confirm which bot it meant.');
    const b = bots.findBot(id);
    if (!b) return fail(res, 404, 'No such bot.');
    const to = bots.readPayout();
    if (!to) return fail(res, 409, 'Set your wallet address under Bot, Wallet first.');
    const problem = bots.payoutProblem(to, apps.loadAppsConfig().bot.network);
    if (problem) return fail(res, 409, problem);
    if (!(await botImageBuilt())) return fail(res, 409, 'Rebuild the KaChat Bot first (Bot, Updates, Rebuild).');
    // The bot's id in the name: two bots of one type are two jobs, not one the queue merges.
    // Not its address, which a bot without a wallet yet does not have.
    const job = startJob(`Send ${b.type} bot funds (${id}) to your wallet`, async (onLine) => {
        onLine(`Sending everything in ${b.address ?? "the bot's wallet"} to ${to}.`);
        bots.ownBotState(); // the one-off runs as the bot user (BOT-008/009)
        const { stdout } = await dockerctl.compose(
            ['run', '--rm', ...bots.BOT_USER_ARGS, '-T', '--no-deps', '--entrypoint', 'python', 'kachat-bot', 'botd.py', '--sweep', id, to],
            { profile: 'bot', timeoutMs: 4 * 60_000 },
        ).catch((err) => ({ stdout: err.stdout || '', failed: err }));
        let r = null;
        for (const line of String(stdout).trim().split('\n').reverse()) {
            try {
                r = JSON.parse(line);
                break;
            } catch {
                /* a log line */
            }
        }
        if (!r?.ok) throw new Error(r?.error || 'The bot could not send the funds. Its log says why.');
        onLine(`Sent ${(Number(r.amountSompi) / 1e8).toFixed(8)} KAS (fee ${(Number(r.feeSompi || 0) / 1e8).toFixed(8)} KAS).`);
        for (const t of r.txids?.length ? r.txids : [r.txid]) onLine(`Transaction: ${t}`);
    });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

route('POST', /^\/api\/bots\/([a-z0-9-]+)\/(pause|resume|reset|reset-settings)$/, async (req, res, match) => {
    const [, id, action] = match;
    const doc = bots.readBots();
    const b = doc.bots.find((x) => x.id === id);
    if (!b) return fail(res, 404, 'No such bot.');
    if (action === 'pause') b.enabled = false;
    if (action === 'resume') b.enabled = true;
    // Reset: forget only the answers; the bot greets its owner with the setup questions again.
    if (action === 'reset-settings') b.resetSettings = crypto.randomBytes(6).toString('hex');
    if (action === 'reset') {
        // Forget the owner, settings and conversation; a new code pairs it again.
        b.resetOwner = crypto.randomBytes(6).toString('hex');
        b.pairingCode = bots.newPairingCode();
    }
    bots.writeBots(doc);
    sendJson(res, 200, { ok: true, bot: bots.view(b) });
});

route('GET', /^\/api\/bots\/([a-z0-9-]+)\/history$/, async (req, res, match) => {
    if (!bots.findBot(match[1])) return fail(res, 404, 'No such bot.');
    sendJson(res, 200, { messages: bots.history(match[1], 50) });
});

/** The bot's own key, to move what is left in its wallet with any Kaspa wallet. Password again, as above. */
route('POST', /^\/api\/bots\/([a-z0-9-]+)\/reveal$/, async (req, res, match) => {
    const body = await readBody(req);
    if (!(await confirmPassword(req, res, body.current))) return;
    const b = bots.findBot(match[1]);
    if (!b) return fail(res, 404, 'No such bot.');
    sendJson(res, 200, { privateKeyHex: b.privateKeyHex, address: b.address });
});

/** Removes a bot. Its wallet key goes with it, so the panel asks for the key to be saved first. */
route('DELETE', /^\/api\/bots\/([a-z0-9-]+)$/, async (req, res, match) => {
    const body = await readBody(req);
    if (String(body.confirm || '') !== match[1]) return fail(res, 400, 'The request did not confirm which bot it meant.');
    const doc = bots.readBots();
    const before = doc.bots.length;
    doc.bots = doc.bots.filter((x) => x.id !== match[1]);
    if (doc.bots.length === before) return fail(res, 404, 'No such bot.');
    bots.writeBots(doc);
    // Reset means wiped: what it reported and its own working state go too.
    bots.wipeState(match[1]);
    sendJson(res, 200, { ok: true });
});

// ------------------------------------------------------------- translation --

/**
 * Which languages the translation engine loads.
 *
 * Bare BCP-47 primary subtags, which is what the indexer's /translate contract
 * speaks: 'pt', never 'pt-BR'. Anything else is dropped rather than argued
 * with, because the engine's answer to a language it does not know is to fail
 * to start, hours later, once the models have downloaded.
 */
function normaliseLanguages(input) {
    const seen = new Set();
    for (const raw of String(input ?? '').split(/[\s,]+/)) {
        const tag = raw.trim().toLowerCase().split('-')[0];
        if (/^[a-z]{2,3}$/.test(tag)) seen.add(tag);
    }
    return [...seen].sort().join(',');
}

route('GET', /^\/api\/kachat\/translate$/, async (req, res) => {
    const cfg = apps.loadAppsConfig();
    sendJson(res, 200, {
        languages: cfg.kachat.translate?.languages ?? '',
        engine: await lifecycle.status('translate'),
        indexer: await lifecycle.status('kachat'),
    });
});

// Chess Tournaments (5.1) stats. The indexer replays the #chess-arena broadcast channel and
// serves the leaderboard on its content API (kachat-app:3080); the panel just fetches and
// displays it. The bot boards come from #chess-bots (K-Digital-Freedom-Indexer
// docs/CHESS_BOT_LEADERBOARD.md). Read-only: nothing here changes the stack.
const CHESS_ORIGIN = process.env.KACHAT_CONTENT_ORIGIN || 'http://kachat-app:3080';
const CHESS_TESTNET_ORIGIN = 'http://kachat-app-testnet:3080';
route('GET', /^\/api\/chess$/, async (req, res, match, url) => {
    // ?net=testnet reads the testnet-10 indexer's chess-arena instead.
    const testnet = url.searchParams.get('net') === 'testnet';
    const origin = testnet ? CHESS_TESTNET_ORIGIN : CHESS_ORIGIN;
    // ?period= is the bot boards' only: this month or all time.
    const period = url.searchParams.get('period') === 'month' ? 'month' : 'all';
    const state = await dockerctl.containerState(testnet ? 'kaspa-node-kachat-testnet' : 'kaspa-node-kachat');
    if (!state.exists) {
        return sendJson(res, 200, { installed: false, running: false, leaderboard: [], tournaments: [], bots: [], period });
    }
    let leaderboard = [];
    let tournaments = [];
    let bots = [];
    let error = null;
    let botsError = null;
    try {
        const [lb, ts, bb] = await Promise.all([
            fetch(`${origin}/chess/leaderboard?limit=100`, { signal: AbortSignal.timeout(6000) }),
            fetch(`${origin}/chess/tournaments?limit=200`, { signal: AbortSignal.timeout(6000) }),
            fetch(`${origin}/chess/bots/leaderboard?period=${period}&limit=100`, { signal: AbortSignal.timeout(6000) }),
        ]);
        if (lb.ok) leaderboard = (await lb.json()).players ?? [];
        if (ts.ok) tournaments = (await ts.json()).tournaments ?? [];
        if (bb.ok) bots = (await bb.json()).bots ?? [];
        if (!lb.ok && !ts.ok) {
            error = 'The indexer answered but not on /chess. Update K-Digital-Freedom-Indexer to a build with chess support.';
        } else if (bb.status === 404) {
            botsError = 'The indexer answered but not on /chess/bots/leaderboard. Update K-Digital-Freedom-Indexer to a build with bot leaderboards.';
        } else if (!bb.ok) {
            botsError = `The indexer answered ${bb.status} for the bot boards.`;
        }
    } catch {
        error = state.running
            ? 'Could not reach the K-Digital-Freedom-Indexer. It may still be starting.'
            : 'The K-Digital-Freedom-Indexer is not running.';
    }
    sendJson(res, 200, { installed: true, running: state.running, leaderboard, tournaments, bots, period, error, botsError });
});

// The testnet wallet on Mining (Testnet view): one address per testnet chain, its balance,
// and send. Testnet coins only; lib/testnet-wallet.js has the why and the limits. Every route
// is about the chain ?chain= names (the Testnet view's chain buttons), Testnet 10 by default.
const walletError = (res, e) => fail(res, e.status ?? 500, e.message);

route('GET', /^\/api\/testnet-wallet$/, async (req, res, match, url) => {
    sendJson(res, 200, await testnetWallet.status(chainFrom(url)));
});

route('POST', /^\/api\/testnet-wallet$/, async (req, res, match, url) => {
    try {
        sendJson(res, 201, testnetWallet.create(chainFrom(url)));
    } catch (e) {
        walletError(res, e);
    }
});

route('POST', /^\/api\/testnet-wallet\/send$/, async (req, res, match, url) => {
    const body = await readBody(req);
    try {
        sendJson(res, 200, await testnetWallet.send({ to: body.to, amount: body.amount, max: body.max === true, chain: chainFrom(url) }));
    } catch (e) {
        walletError(res, e);
    }
});

// The private key, to import the address elsewhere. Asked for on purpose: a POST, never a GET,
// and with the panel password again, as for the bot wallets (audit #34).
route('POST', /^\/api\/testnet-wallet\/export$/, async (req, res, match, url) => {
    const body = await readBody(req);
    if (!(await confirmPassword(req, res, body.current))) return;
    try {
        sendJson(res, 200, testnetWallet.exportKey(chainFrom(url)));
    } catch (e) {
        walletError(res, e);
    }
});

route('DELETE', /^\/api\/testnet-wallet$/, async (req, res, match, url) => {
    const body = await readBody(req);
    // Forgetting the key loses what is on it, so the request has to say so.
    if (body.confirm !== 'forget') return fail(res, 400, 'Confirm with "forget".');
    try {
        sendJson(res, 200, testnetWallet.remove(chainFrom(url)));
    } catch (e) {
        walletError(res, e);
    }
});

// Arcade boards (Snake, 2048, Blocks): each address's best verified score, from the stamps in the
// hidden #kplay-arcade room (K-Digital-Freedom-Indexer docs/KPLAY_ARCADE_LEADERBOARD.md §5, and
// docs/ARCADE_BLOCKS.md for Blocks). Read-only.
const ARCADE_GAMES = new Set(['snake', '2048', 'blocks']);
route('GET', /^\/api\/arcade$/, async (req, res, match, url) => {
    const testnet = url.searchParams.get('net') === 'testnet';
    const origin = testnet ? CHESS_TESTNET_ORIGIN : CHESS_ORIGIN;
    const asked = url.searchParams.get('game');
    const game = ARCADE_GAMES.has(asked) ? asked : 'snake';
    const period = url.searchParams.get('period') === 'month' ? 'month' : 'all';
    const empty = { game, period, since: null, games: 0, players: [] };
    const state = await dockerctl.containerState(testnet ? 'kaspa-node-kachat-testnet' : 'kaspa-node-kachat');
    if (!state.exists) return sendJson(res, 200, { installed: false, running: false, ...empty });
    let board = empty;
    let error = null;
    try {
        const r = await fetch(`${origin}/arcade/leaderboard?game=${game}&period=${period}&limit=100`, { signal: AbortSignal.timeout(6000) });
        if (r.ok) {
            const d = await r.json();
            board = { game, period, since: d.since ?? null, games: d.games ?? 0, players: d.players ?? [] };
        } else if (r.status === 404) {
            error = 'The indexer answered but not on /arcade/leaderboard. Update K-Digital-Freedom-Indexer to a build with the arcade boards.';
        } else if (r.status === 400 && game === 'blocks') {
            // A build from before Blocks turns the game down as unknown (INVALID_GAME).
            error = 'This K-Digital-Freedom-Indexer has no Blocks board yet. Update it to a build with Blocks: it then checks every Blocks game sent so far, not only new ones.';
        } else {
            error = `The indexer answered ${r.status} for the arcade boards.`;
        }
    } catch {
        error = state.running
            ? 'Could not reach the K-Digital-Freedom-Indexer. It may still be starting.'
            : 'The K-Digital-Freedom-Indexer is not running.';
    }
    sendJson(res, 200, { installed: true, running: state.running, ...board, error });
});

// Address profiles: the avatar / banner / bio / Linktree links people stamp to their own
// address (a kchat:1:profile: self-send). They belong to the address, not to a .kachat name,
// so this works on both networks. The indexer's profiles follower serves the numbers on
// GET /profiles/stats (K-Digital-Freedom-Indexer docs/KACHAT_PROFILES.md); read-only here.
route('GET', /^\/api\/profiles$/, async (req, res, match, url) => {
    // ?net=testnet reads the testnet-10 indexer instead.
    const testnet = url.searchParams.get('net') === 'testnet';
    const origin = testnet ? CHESS_TESTNET_ORIGIN : CHESS_ORIGIN;
    const state = await dockerctl.containerState(testnet ? 'kaspa-node-kachat-testnet' : 'kaspa-node-kachat');
    if (!state.exists) {
        return sendJson(res, 200, { installed: false, running: false, stats: null });
    }
    let stats = null;
    let error = null;
    try {
        const r = await fetch(`${origin}/profiles/stats`, { signal: AbortSignal.timeout(6000) });
        if (r.ok) {
            stats = await r.json();
        } else if (r.status === 404) {
            error = 'The indexer answered but not on /profiles/stats. Update K-Digital-Freedom-Indexer to a build with the profiles follower.';
        } else if (r.status === 503) {
            error = 'The indexer is not following profiles yet (its profiles follower is off or still starting).';
        } else {
            error = `The indexer answered ${r.status} on /profiles/stats.`;
        }
    } catch {
        error = state.running
            ? 'Could not reach the K-Digital-Freedom-Indexer. It may still be starting.'
            : 'The K-Digital-Freedom-Indexer is not running.';
    }
    sendJson(res, 200, { installed: true, running: state.running, stats, error });
});

// Every profile save, all time, one page at a time (the indexer's GET /profiles/history),
// for the Profiles tab's numbered pager. ?net=testnet, ?page=, ?address=.
route('GET', /^\/api\/profiles\/history$/, async (req, res, match, url) => {
    const testnet = url.searchParams.get('net') === 'testnet';
    const origin = testnet ? CHESS_TESTNET_ORIGIN : CHESS_ORIGIN;
    const limit = 25;
    const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
    const qs = new URLSearchParams({ limit: String(limit), offset: String((page - 1) * limit) });
    const address = (url.searchParams.get('address') || '').trim();
    if (address) qs.set('address', address);
    try {
        const r = await fetch(`${origin}/profiles/history?${qs}`, { signal: AbortSignal.timeout(8000) });
        if (r.ok) return sendJson(res, 200, { ...(await r.json()), page, limit });
        const error =
            r.status === 404
                ? 'This indexer has no profile history yet. Update K-Digital-Freedom-Indexer.'
                : r.status === 400
                  ? 'That is not a Kaspa address.'
                  : r.status === 503
                    ? 'The indexer is not following profiles yet.'
                    : `The indexer answered ${r.status}.`;
        sendJson(res, 200, { total: 0, items: [], page, limit, error });
    } catch {
        sendJson(res, 200, { total: 0, items: [], page, limit, error: 'Could not reach the K-Digital-Freedom-Indexer.' });
    }
});

// Downloads any argos model a requested language needs but the volume does not
// have yet. Models pivot through English, so each language needs en->X and
// X->en; already-installed pairs are skipped, and a language with no upstream
// model is reported rather than failing. Run inside the libretranslate
// container with its bundled venv python.
const LT_MODEL_INSTALL = `
import sys
import argostranslate.package as pkg

want = [c.strip() for c in sys.argv[1].split(',') if c.strip() and c.strip() != 'en']
pkg.update_package_index()
installed = {(x.from_code, x.to_code) for x in pkg.get_installed_packages()}
available = {(p.from_code, p.to_code): p for p in pkg.get_available_packages()}

missing = []
for code in want:
    for pair in (('en', code), (code, 'en')):
        if pair not in installed and pair in available:
            missing.append(pair)

if not missing:
    print('All requested language models are already present.')
else:
    for (frm, to) in missing:
        print('Downloading model %s -> %s ...' % (frm, to), flush=True)
        pkg.install_from_path(available[(frm, to)].download())
    print('Downloaded %d model(s).' % len(missing))

unavailable = sorted({c for c in want if ('en', c) not in available and (c, 'en') not in available})
if unavailable:
    print('No upstream model for: %s (these will not load).' % ', '.join(unavailable))
`;

route('PUT', /^\/api\/kachat\/translate$/, async (req, res) => {
    const body = await readBody(req);
    const languages = normaliseLanguages(body.languages);
    if (!languages) return fail(res, 400, 'Choose at least one language.');

    const cfg = apps.loadAppsConfig();
    cfg.kachat.translate = { ...cfg.kachat.translate, languages };
    apps.saveAppsConfig(cfg);
    apps.writeAppsEnv(cfg);

    // The engine reads this once, at startup, so a running one has to be
    // recreated. A stopped one picks it up when it is started, and is not
    // started here: saving a setting is not asking for anything to run.
    const engine = await lifecycle.status('translate');
    if (!engine.running)
        return sendJson(res, 200, {
            ok: true,
            languages,
            restarted: false,
            message: 'Saved. The translation engine will load these the next time it starts.',
        });

    const job = startJob('Reload the translation engine', async (onLine) => {
        onLine(`Languages: ${languages.split(',').join(', ')}.`);
        // The engine only auto-downloads models onto an empty volume, so once
        // it has run once, adding a language and restarting would just reload
        // what is already there -- the new language would never appear. So fetch
        // any missing model first (they persist on the volume, so this is a
        // one-time cost per language), then restart to load the full set.
        onLine('Checking which language models are already downloaded...');
        try {
            await dockerctl.compose(
                ['exec', '-T', 'libretranslate', '/app/venv/bin/python', '-c', LT_MODEL_INSTALL, languages],
                { onLine, profile: 'translate', timeoutMs: 60 * 60_000 },
            );
        } catch (err) {
            onLine(`Could not fetch missing models (${err.message}). Restarting with whatever is already downloaded.`);
        }
        onLine('Restarting the engine to load them...');
        await dockerctl.compose(['up', '-d', '--no-deps', '--force-recreate', 'libretranslate'], {
            onLine,
            profile: 'translate',
            timeoutMs: 60 * 60_000,
        });
        onLine('Reloading. It answers /translate again once its models are in memory.');
    });
    sendJson(res, 202, { ok: true, jobId: job.id, languages, restarted: true });
});

route('GET', /^\/api\/apps\/(kachat|desktop|bot)\/check$/, async (req, res, match) => {
    const name = match[1];
    try {
        const upstream = await apps.checkUpstream(name, apps.loadAppsConfig());
        const built = apps.readBuildRecord(name);
        // The panel records a commit only when it does the build itself, so an
        // image brought in another way -- a migration, or an older panel -- has
        // no record. With the container sitting right there that is not "never
        // built": we simply cannot prove which commit it is, so the honest move
        // is to offer a rebuild that both updates it and starts the tracking.
        const installed = (await dockerctl.containerState(apps.APPS[name].container)).exists;
        const builtUnknown = !built.sha && installed;
        sendJson(res, 200, {
            ...upstream,
            builtSha: built.sha,
            builtAt: built.builtAt,
            builtUnknown,
            // No published releases upstream, so "up to date" means the running
            // image was built from the commit the branch currently points at.
            updateAvailable: built.sha ? built.sha !== upstream.latestSha : installed,
            neverBuilt: !built.sha && !installed,
        });
    } catch (err) {
        fail(res, 502, err.message);
    }
});

route('POST', /^\/api\/apps\/(kachat|desktop|bot)\/update$/, async (req, res, match) => {
    const name = match[1];
    const cfg = apps.loadAppsConfig();
    if (!cfg[name].enabled) return fail(res, 409, `${apps.APPS[name].label} is switched off.`);

    const app = apps.APPS[name];
    const job = startJob(`Update ${app.label}`, async (onLine) => {
        // Read when it runs, not when it was queued: the ref may have moved since.
        const cfg = apps.loadAppsConfig();
        onLine(`Rebuilding ${app.label} from ${app.repo}@${cfg[name].ref}...`);
        // Which of the app's services actually has a build, taken from the same
        // list the installer uses rather than named again here. It used to be a
        // filter for two service names, and every app that is not one of those
        // two -- KaChat-Desktop, now the bot -- passed no service names at all,
        // which tells compose to build every service it can see. That includes
        // kaspad, from source.
        const buildable = lifecycle.unitFor(name)?.buildable ?? [];
        if (!buildable.length) throw new Error(`${app.label} has nothing to build.`);
        // Read before the build, so a push while it runs shows up as an update (KQS-007).
        const upstream = await apps.checkUpstream(name, cfg);
        // --no-cache: the build context is a git ref, and Docker would otherwise
        // reuse the layer it already has for that same ref string.
        //
        // --pull as well, so the base image the app is built on is the current
        // one, not the copy already on the machine.
        await dockerctl.compose(['build', '--no-cache', '--pull', ...buildable], {
            onLine,
            profile: app.profile,
            timeoutMs: 120 * 60_000,
        });
        // The new image is built either way; what was stopped stays stopped and
        // comes up on the new image whenever somebody starts it.
        const wasRunning = Boolean((await lifecycle.status(name))?.running);
        if (wasRunning) {
            await dockerctl.compose(['up', '-d', '--no-deps', '--force-recreate', ...app.services], {
                onLine,
                profile: app.profile,
                timeoutMs: 20 * 60_000,
            });
        } else {
            onLine(`${app.label} is stopped, so it stays stopped. It runs the new build when you start it.`);
        }
        // A cancel that landed after the last docker call must not leave a record of a build
        // the queue calls cancelled.
        dockerctl.throwIfCancelled();
        apps.writeBuildRecord(name, { sha: upstream.latestSha, ref: upstream.ref, builtAt: new Date().toISOString() });
        onLine(`${app.label} is now running ${upstream.shortSha}.`);
    });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

route('POST', /^\/api\/apps\/(kachat|desktop)\/(start|stop|restart)$/, async (req, res, match) => {
    const [, name, action] = match;
    const app = apps.APPS[name];
    const job = startJob(`${action} ${app.label}`, async (onLine) => {
        const verb = action === 'start' ? ['up', '-d'] : [action];
        await dockerctl.compose([...verb, ...app.services], { onLine, profile: app.profile, timeoutMs: 10 * 60_000 });
    });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

// -------------------------------------------------------- admin password --

/** What the renderer needs besides the proxy hosts. */
const renderOptions = () => ({
    // The indexer names whose names paths go to that network's Usernames server.
    namesOn: { kachat: kachatDomains.routed('mainnet'), 'kachat-testnet': kachatDomains.routed('testnet') },
});

/**
 * Where the panel's own port is published, which .env records. A missing key means this
 * machine only, as the installer and the compose file default it: a panel that lost the
 * line must not fall open to the network (audit #2).
 */
const managerBind = () => (readEnvFile().MANAGER_BIND || '127.0.0.1').trim();
const isLoopbackBind = () => ['127.0.0.1', '::1', 'localhost'].includes(managerBind());

const bareIp = (ip) => String(ip || '').replace(/^::ffff:/i, '');
const isLoopbackIp = (ip) => {
    const n = normalIp(ip);
    return /^127\./.test(n) || n === '0:0:0:0:0:0:0:1';
};

/**
 * The gateways of the networks this container sits on, from the kernel's routing tables.
 * A port Docker publishes reaches the container from there: docker-proxy dials in from the
 * bridge's own address, and without it the loopback NAT rewrites the source to it too.
 */
function containerGateways(v4 = readProc('/proc/net/route'), v6 = readProc('/proc/net/ipv6_route')) {
    const out = new Set();
    // Iface Destination Gateway ...: hex, little-endian; the default route is destination 0.
    for (const line of v4.split('\n').slice(1)) {
        const [, dest, gw] = line.trim().split(/\s+/);
        if (dest !== '00000000' || !/^[0-9A-Fa-f]{8}$/.test(gw ?? '') || gw === '00000000') continue;
        out.add([6, 4, 2, 0].map((i) => parseInt(gw.slice(i, i + 2), 16)).join('.'));
    }
    // dest plen src splen nexthop ...: 32 hex digits each, big-endian; default is ::/0.
    for (const line of v6.split('\n')) {
        const [dest, plen, , , hop] = line.trim().split(/\s+/);
        if (dest !== '0'.repeat(32) || plen !== '00' || !/^[0-9a-f]{32}$/i.test(hop ?? '') || /^0+$/.test(hop)) continue;
        const groups = hop.match(/.{4}/g).map((g) => parseInt(g, 16).toString(16));
        out.add(normalIp(groups.join(':')));
    }
    return out;
}

function readProc(file) {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch {
        return '';
    }
}

/** An address in one spelling, so the same IPv6 address written two ways compares equal. */
function normalIp(ip) {
    const bare = bareIp(ip).toLowerCase();
    if (!net.isIPv6(bare)) return bare;
    const [head, tail = ''] = bare.split('::');
    const left = head ? head.split(':') : [];
    const right = bare.includes('::') && tail ? tail.split(':') : [];
    const groups = bare.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
    return groups.map((g) => parseInt(g, 16).toString(16)).join(':');
}

/** True when every host address the panel's own port is published on is a loopback one. */
async function publishedOnLoopbackOnly() {
    const mine = (await dockerctl.publishedPorts('kaspa-node-manager')).filter((p) => p.container === '8080/tcp');
    if (!mine.length) return false;
    return mine.every((p) => isLoopbackIp(String(p.host).replace(/:\d+$/, '').replace(/^\[|\]$/g, '')));
}

/** Whether an IPv4 address sits inside one of this container's own networks. */
function onOwnNetwork(peer) {
    const toInt = (ip) => ip.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;
    if (!net.isIPv4(peer)) return false;
    for (const addrs of Object.values(os.networkInterfaces())) {
        for (const a of addrs ?? []) {
            if (a.family !== 'IPv4' || a.internal || !a.cidr) continue;
            const bits = Number(a.cidr.split('/')[1]);
            const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
            if ((toInt(peer) & mask) === (toInt(a.address) & mask)) return true;
        }
    }
    return false;
}

/**
 * Whether this connection comes from this machine itself, decided by the socket (audit #1).
 *
 * A loopback peer is a process in the panel's own network namespace. Otherwise the port
 * has to be published on loopback only, both as .env says and as Docker actually has it:
 * then a connection from outside the container can only have come from this machine, by
 * whatever address Docker presents it from (the network's gateway on Linux, something of
 * its own on Docker Desktop). What is left to refuse is another container on the stack's
 * network dialling the panel directly, which arrives from an address on that network that
 * is not its gateway. On 0.0.0.0 every LAN visitor arrives the same way as the owner, so
 * there the answer is no.
 */
async function peerIsThisMachine(req) {
    const peer = normalIp(req.socket?.remoteAddress);
    if (isLoopbackIp(peer)) return true;
    if (!isLoopbackBind()) return false;
    if ((await onDockerDesktop()) !== false) return false;
    if (onOwnNetwork(peer) && !containerGateways().has(peer)) return false;
    return publishedOnLoopbackOnly().catch(() => false);
}

/**
 * Docker Desktop (macOS, Windows, and its Linux app) gives every container the computer's own
 * loopback as host.docker.internal. A container there reaches a panel published on 127.0.0.1
 * from the same address a browser on the computer does (audit L6), and nothing in the
 * connection tells the two apart, so there the first password is never taken from a browser.
 * null when the daemon did not say what it is, which peerIsThisMachine treats as Docker Desktop.
 */
async function onDockerDesktop() {
    const m = await host.machine().catch(() => null);
    return m?.hostname ? /docker desktop/i.test(m.system || '') : null;
}

/**
 * Sets or changes the panel's own password. It cannot be removed (KQS-001).
 *
 * The hash lives in .env and auth reads it live, so it is in force at once.
 *
 * The first password: with none set, the route is open (nothing else is), but
 * only to a connection from this machine (peerIsThisMachine) that is also
 * addressed to it -- localhost or one of its own IPs. The Host header is the
 * caller's to write, so it is no proof of where a request came from; it is
 * checked for what it does prove: a web page that rebinds its own domain to
 * 127.0.0.1 arrives with its domain in Host and is refused, so it cannot set a
 * password before the owner does. Changing an existing one needs a session and
 * the current password, so a borrowed session cannot lock the owner out.
 */
async function hostIsThisMachine(req) {
    const host = String(req.headers.host || '')
        .replace(/:\d+$/, '')
        .replace(/^\[|\]$/g, '')
        .toLowerCase();
    if (['localhost', '127.0.0.1', '::1'].includes(host)) return true;
    const own = await network.hostAddresses().catch(() => []);
    return own.some((a) => a.ip === host);
}

/**
 * On Docker Desktop the first password also needs a one-time setup code (audit L6): a
 * container reaches the panel the same way the owner's browser does, but cannot read the
 * stack folder on the computer, where the code is written. Made on first ask, removed once
 * the password is set.
 */
const SETUP_CODE_FILE = path.join(CONF_DIR, 'first-password-code');
// As the owner's computer names it: a Windows stack folder takes backslashes, also when
// install.ps1 wrote it with forward ones (C:/Users/...), which Explorer would not open (I5).
const SETUP_CODE_HOST = WINDOWS_STACK ? `${STACK_HOST_SHOWN.replace(/\\+$/, '')}\\conf\\first-password-code` : path.join(STACK_HOST, 'conf', 'first-password-code');

async function setupCodeNeeded() {
    return !authConfigured() && isLoopbackBind() && (await onDockerDesktop()) === true;
}

function setupCode() {
    try {
        const code = fs.readFileSync(SETUP_CODE_FILE, 'utf8').trim();
        // 16 now; 10 from before, kept: the owner may already have read it.
        if (/^[a-z0-9]{10}$|^[0-9a-f]{16}$/.test(code)) return code;
    } catch {
        /* none yet */
    }
    // 64 bits (audit X3): guesses are also throttled now, as sign-in is (setupCodeAccepted).
    const code = crypto.randomBytes(8).toString('hex');
    writeFileAtomic(SETUP_CODE_FILE, `${code}\n`, { mode: 0o600 });
    return code;
}

function setupCodeMatches(given) {
    const a = Buffer.from(String(given ?? '').trim().toLowerCase());
    const b = Buffer.from(setupCode());
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * The setup code checked the way sign-in checks a password (audit X3): the same per-client
 * lock-out and queue, and a wrong one held back, so guessing it is no faster than guessing a
 * password. Answers the request itself and returns false when the code is not right.
 */
async function setupCodeAccepted(req, res, given) {
    return confirmSecret(req, res, (key) => attemptSecret(key, async () => setupCodeMatches(given)), await firstPasswordRefusal());
}

/** What the first-run screen says when the first password is refused: what to do instead. */
async function firstPasswordRefusal() {
    const port = Number(readEnvFile().GUI_PORT) || 8080;
    if (await setupCodeNeeded()) {
        return `The setup code is missing or wrong. It is in ${SETUP_CODE_HOST} on this computer: open that file and copy the code from it.`;
    }
    if (!isLoopbackBind()) {
        return (
            `This panel is open to the network (${managerBind()}) and has no password yet, so it will not take one from a browser: ` +
            `anyone who reached it first could set it. On the machine running the panel, run the installer again with --password <your password>, ` +
            `or with --bind 127.0.0.1 and then open http://localhost:${port} there.`
        );
    }
    return `Set the first password on the machine running the panel itself: open http://localhost:${port} in a browser there.`;
}

route(
    'POST',
    /^\/api\/auth\/password$/,
    async (req, res) => {
    const body = await readBody(req);
    let usedCode = false;
    if (authConfigured()) {
        if (!isAuthenticated(req)) return fail(res, 401, 'Not signed in.');
    } else if (!(await hostIsThisMachine(req))) {
        return fail(res, 403, await firstPasswordRefusal());
    } else if (!(await peerIsThisMachine(req))) {
        // Docker Desktop: the code from the stack folder stands in for the connection's proof.
        if (!(await setupCodeNeeded())) return fail(res, 403, await firstPasswordRefusal());
        if (!(await setupCodeAccepted(req, res, body.code))) return;
        usedCode = true;
    }

    // Throttled like sign-in: a session alone must not make this a fast password oracle.
    if (authConfigured() && !(await confirmPassword(req, res, body.current))) return;

    if (body.clear) return fail(res, 400, 'The panel always needs a password. It can be changed, not removed.');

    const password = String(body.password || '');
    if (password.length < 8) return fail(res, 400, 'Use at least 8 characters.');
    if (password.length > 200) return fail(res, 400, 'That is longer than 200 characters.');

    updateEnvFile({ ADMIN_PASSWORD_HASH: hashPassword(password) });
    if (usedCode) fs.rmSync(SETUP_CODE_FILE, { force: true });

    // Setting a password never changes who can reach the panel (KQS-005): opening
    // it to the network is only ever the "Reachable from other machines" switch.
    // Auth reads the hash live from .env, so this is in force immediately with
    // no restart. Issue a session in the same response so whoever just set the
    // password is not locked straight back out and made to sign in again.
    const { token } = issueSession();
    const secure = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(token, { secure }) });
    },
    { auth: false },
);

// -------------------------------------------------------------- lifecycle --

/**
 * Install, start, stop, uninstall, for every service that is a container.
 *
 * One set of endpoints rather than a set per service, because the difference
 * between them is a table and the mistake worth avoiding -- a switch that
 * quietly deletes an hour of building -- is the same mistake everywhere.
 */
route('GET', /^\/api\/services$/, async (req, res) => {
    const services = await lifecycle.statusAll();
    // Push has no container of its own (it runs inside the indexer), so it is not a lifecycle
    // unit. Present it as a pseudo-service so the sidebar renders its switch like every other:
    // "installed" = an indexer is installed to send the pushes (nothing to build of its own),
    // running = the master flag, `configured` = whether keys exist so the dot can distinguish
    // on-and-ready from on-but-no-keys.
    const k = apps.loadAppsConfig().kachat ?? {};
    const pushEnabled = k.pushEnabled !== undefined ? Boolean(k.pushEnabled) : Boolean(k.fcmProjectId || k.apns?.teamId);
    services.push = {
        installed: Boolean(services.kachat?.installed || services['kachat-testnet']?.installed),
        runnable: true,
        running: pushEnabled,
        // Mobile keys, or the mainnet Web Push key: any working way to send.
        configured: push.hasApns() || push.hasFcm() || Boolean((readEnvFile().KACHAT_WEBPUSH_VAPID_PRIVATE_KEY || '').trim()),
        tab: 'push',
        status: pushEnabled ? 'running' : 'stopped',
    };
    sendJson(res, 200, { services });
});

route('POST', /^\/api\/services\/([a-z0-9-]+)\/install$/, async (req, res, match) => {
    const unit = lifecycle.unitFor(match[1]);
    if (!unit) return fail(res, 404, 'No such service.');
    // Each testnet node is installed on its own chain (node-testnet: Testnet 10, node-testnet14:
    // Testnet 14), on the kaspad release made for it (lib/testnet-chain.js).
    const testnetNetwork = allTestnets().find((t) => t.nodeUnit === match[1])?.chain ?? null;

    if (unit.runnable === false) {
        // Not a container: installing it means fetching and verifying the
        // firmware, which is what its own endpoint has always done.
        const job = startJob(`Install ${unit.label}`, (onLine) => kassigner.prepare(null, onLine));
        return sendJson(res, 202, { ok: true, jobId: job.id });
    }

    const job = startJob(`Install ${unit.label}`, async (onLine) => {
        // What was switched on below, undone if the install fails or is cancelled: saved first,
        // a failed install left the service marked on, and the node's args following it.
        // Each step answers false when it left the setting alone: a route saved it again while
        // the build ran, and that later wish stands (audit S1).
        const undo = [];
        // Whether what this job saved is still what is saved, as JSON.
        const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

        // Whatever the service needs written before it starts. Enabling it in
        // the apps config keeps the rest of the panel agreeing with reality.
        const appsCfg = apps.loadAppsConfig();
        if (appsCfg[match[1]]) {
            const was = appsCfg[match[1]].enabled;
            appsCfg[match[1]].enabled = true;
            apps.saveAppsConfig(appsCfg);
            apps.writeAppsEnv(appsCfg);
            apps.renderAppsPortsOverride(appsCfg);
            // As read back, so defaults the loader fills in compare equal.
            const ours = apps.loadAppsConfig()[match[1]];
            if (was !== true) undo.push(() => {
                const back = apps.loadAppsConfig();
                if (!same(back[match[1]], ours)) return false;
                back[match[1]].enabled = was;
                apps.saveAppsConfig(back);
                apps.writeAppsEnv(back);
                apps.renderAppsPortsOverride(back);
                // The node's listeners follow the enabled apps (nodeSiblings).
                writeArgsFile(loadNodeConfig(), nodeSiblings());
                return true;
            });
        }

        // Two services keep their own idea of being on, in their own files, and
        // the rest of the panel reads those rather than asking docker. Starting
        // a container without setting them leaves a service that is running and
        // that every screen still describes as off.
        //
        // Not the proxy's: installing only creates its containers, and marked on with nginx
        // stopped, every host save tried to reload it and was rolled back (audit #4). Its
        // switch (queueProxyState) sets the flag when it starts them. Its files are written
        // now, so the container is created with them.
        if (match[1] === 'proxy') nginx.writeAll(loadProxies(), loadNodeConfig(), renderOptions());
        if (match[1] === 'mining') {
            const miningCfg = bridge.loadBridgeConfig();
            const was = miningCfg.enabled;
            miningCfg.enabled = true;
            bridge.saveBridgeConfig(miningCfg);
            bridge.writeBridgeFiles(miningCfg, loadNodeConfig());
            const ours = bridge.loadBridgeConfig();
            if (was !== true) undo.push(() => {
                const back = bridge.loadBridgeConfig();
                if (!same(back, ours)) return false;
                back.enabled = was;
                bridge.saveBridgeConfig(back);
                bridge.writeBridgeFiles(back, loadNodeConfig());
                writeArgsFile(loadNodeConfig(), nodeSiblings());
                return true;
            });
        }

        // The testnet indexer is built from K-Digital-Freedom-Indexer at KACHAT_REF; record which
        // commit, so its Updates tab can say whether it is behind.
        let installed = false;
        try {
            const upstream =
                match[1] === 'kachat-testnet'
                    ? await selfservice.latestCommit({ repo: apps.APPS.kachat.repo, ref: readEnvFile().KACHAT_REF || 'main' }).catch(() => null)
                    : null;
            if (testnetNetwork) await testnetChain.chooseChainForInstall(testnetNetwork, onLine);
            await lifecycle.install(match[1], onLine);
            installed = true;
            dockerctl.throwIfCancelled();
            if (upstream) apps.writeBuildRecord('kachat-testnet', { sha: upstream.sha, ref: readEnvFile().KACHAT_REF || 'main', builtAt: new Date().toISOString() });
        } catch (err) {
            // A cancel that lands once the install is done leaves it installed, so it stays on:
            // switched off, its containers stayed and every screen called it off (audit S1).
            if (undo.length && !installed) {
                onLine(`${unit.label} is not installed, so it is switched off again.`);
                for (const step of undo) {
                    try {
                        if (!step()) onLine('Its setting was saved again while this ran, so it is left as it is now.');
                    } catch (e) {
                        onLine(`Could not switch it off again: ${e.message}`);
                    }
                }
            }
            throw err;
        }
    });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

// ---- Testnet-10 indexer updates. It builds its own image (kaspa-one-click/
// kachat-testnet:<KACHAT_REF>, kachat-audits KQS-008) from K-Digital-Freedom-Indexer and recreates
// only the testnet indexer; mainnet's image and container are never touched.
route('GET', /^\/api\/kachat-testnet\/update$/, async (req, res) => {
    const ref = readEnvFile().KACHAT_REF || 'main';
    const built = apps.readBuildRecord('kachat-testnet');
    let latest = null;
    let error = null;
    try {
        latest = await selfservice.latestCommit({ repo: apps.APPS.kachat.repo, ref });
    } catch (err) {
        error = err.message;
    }
    sendJson(res, 200, {
        repo: apps.APPS.kachat.repo,
        ref,
        built,
        latest,
        error,
        updateAvailable: Boolean(latest && (!built?.sha || built.sha !== latest.sha)),
        state: await lifecycle.status('kachat-testnet'),
    });
});

route('POST', /^\/api\/kachat-testnet\/update$/, async (req, res) => {
    const state = await lifecycle.status('kachat-testnet');
    if (!state?.installed) return fail(res, 409, 'The testnet indexer is not installed yet.');
    const ref = readEnvFile().KACHAT_REF || 'main';
    const job = startJob('Update the testnet indexer', async (onLine) => {
        const upstream = await selfservice.latestCommit({ repo: apps.APPS.kachat.repo, ref }).catch(() => null);
        onLine(`Building K-Digital-Freedom-Indexer@${ref}${upstream ? ` (${upstream.shortSha})` : ''} for the testnet indexer.`);
        await dockerctl.compose(['build', 'kachat-app-testnet'], { onLine, profile: 'testnet-kachat', timeoutMs: 120 * 60_000 });
        if ((await lifecycle.status('kachat-testnet'))?.running) {
            onLine('Recreating the testnet indexer on the new build.');
            await dockerctl.compose(['up', '-d', '--no-deps', '--force-recreate', 'kachat-app-testnet'], {
                onLine,
                profile: 'testnet-kachat',
                timeoutMs: 10 * 60_000,
            });
        } else {
            onLine('The testnet indexer is stopped; it runs the new build when you start it.');
        }
        dockerctl.throwIfCancelled();
        if (upstream) apps.writeBuildRecord('kachat-testnet', { sha: upstream.sha, ref, builtAt: new Date().toISOString() });
        onLine('Done. The mainnet indexer was not touched.');
    });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

route('POST', /^\/api\/services\/([a-z0-9-]+)\/(start|stop|restart)$/, async (req, res, match) => {
    const unit = lifecycle.unitFor(match[1]);
    if (!unit) return fail(res, 404, 'No such service.');

    // Restart: stop, then start (the Kaspad card's Restart for a testnet node, whose own unit
    // this is; mainnet's node has /api/node/restart).
    const restart = match[2] === 'restart';
    const running = match[2] !== 'stop';
    if (restart && unit.runnable === false) return fail(res, 409, `${unit.label} has nothing to restart.`);
    // Before the installed check: an older version's Stop removed the proxy's containers, and
    // queueProxyState's `up -d` creates them again (audit #2).
    if (match[1] === 'proxy' && !restart) return queueProxyState(res, running);
    const state = await lifecycle.status(match[1]);
    if (!state.installed) return fail(res, 409, `${unit.label} is not installed yet.`);

    const job = startJob(`${restart ? 'Restart' : running ? 'Start' : 'Stop'} ${unit.label}`, async (onLine) => {
        if (restart) await lifecycle.setRunning(match[1], false, onLine);
        await lifecycle.setRunning(match[1], running, onLine);
    });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

route('POST', /^\/api\/services\/([a-z0-9-]+)\/uninstall$/, async (req, res, match) => {
    const unit = lifecycle.unitFor(match[1]);
    if (!unit) return fail(res, 404, 'No such service.');
    const body = await readBody(req);

    // Deleting somebody's data is not a thing to do on a mis-click, so the
    // request has to name the service it means.
    if (String(body.confirm ?? '') !== match[1]) {
        return fail(res, 400, 'The uninstall request did not confirm which service it meant.');
    }

    const keepData = body.keepData === true;
    const job = startJob(`Uninstall ${unit.label}`, async (onLine) => {
        // Throws when anything of it is still on the machine, which ends the job here: the
        // settings below are reset only for a service that really is gone.
        const removed = await lifecycle.uninstall(match[1], { keepData, onLine });

        // Back to how it looked before it was ever installed.
        const appsCfg = apps.loadAppsConfig();
        if (appsCfg[match[1]]) {
            appsCfg[match[1]] = structuredClone(apps.DEFAULT_APPS_CONFIG[match[1]]);
            apps.saveAppsConfig(appsCfg);
            apps.writeAppsEnv(appsCfg);
            apps.renderAppsPortsOverride(appsCfg);
            onLine('Its settings are back to their defaults.');
        }
        if (match[1] === 'mining') {
            bridge.saveBridgeConfig(structuredClone(bridge.DEFAULT_BRIDGE_CONFIG));
            onLine('Mining settings are back to their defaults.');
        }
        if (match[1] === 'proxy') {
            const mgr = loadManagerConfig();
            mgr.proxy.enabled = false;
            saveManagerConfig(mgr);
            onLine('Tunnel & domains is switched off. Your names, the services on them and the Cloudflare connection are untouched.');
        }
        return removed;
    });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

// --------------------------------------------------------- .kachat names ----
// The .kachat names registry (KACHAT_NAMES_INDEXER.md) runs inside each network's indexer.
// Its manifest comes from Usernames alone (kachat-domains' verified `publish`, below):
// there is no bundled copy and no hand-set file, so an indexer only ever follows a manifest
// that was checked against the contract source. Every route takes ?net=mainnet|testnet.
// Mainnet has no registry yet, so its side installs but has nothing to switch on until
// kachat-domains publishes one.

const namesNet = (url) => kachatDomains.netOf(url.searchParams.get('net'));

/**
 * The rules of the registry Usernames published and verified (conf/names), so the
 * Rules tab can never describe a different deployment than the one being followed.
 */
route('GET', /^\/api\/names\/rules$/, async (req, res, match, url) => {
    const N = kachatDomains.NETWORKS[namesNet(url)];
    let m;
    try {
        m = JSON.parse(fs.readFileSync(path.join(NAMES_DIR, N.manifestFile), 'utf8'));
    } catch {
        return fail(
            res,
            404,
            N.network === 'mainnet'
                ? 'Install Usernames in the Mainnet view to see the rules of the mainnet registry it verifies.'
                : 'Install Usernames to see the rules of the registry it verifies.',
        );
    }
    const hashes = Object.fromEntries(Object.entries(m.artifacts || {}).map(([k, a]) => [k, a?.templateHash ?? null]));
    sendJson(res, 200, {
        source: 'kachat-domains',
        file: N.manifestFile,
        network: m.network ?? null,
        status: m.status ?? null,
        registryVersion: m.registryVersion ?? m.params?.registryVersion ?? 2,
        registryCovenantId: m.registryCovenantId ?? null,
        priceCovenantId: m.priceCovenantId ?? null,
        genesis: { txid: m.genesis?.txid ?? null, scanFrom: m.genesis?.scanFrom ?? null },
        // Registry v5: the predecessor snapshot it imports (params.migration has the rest).
        snapshot: m.snapshot ? { names: m.snapshot.names ?? null, atMs: m.snapshot.atMs ?? null } : null,
        params: m.params ?? {},
        templateHashes: hashes,
    });
});

/**
 * The .kachat name of each address, for the Indexer screens that list authors. Asked of whatever
 * answers /identity on that network's public name (Usernames when it is routed there,
 * else the indexer's own webserver) with its POST /identity/batch, and kept for ten minutes:
 * the lists refresh every few seconds and names rarely change. Answers { names: {address: label} },
 * label null for an address without one.
 */
const identityCache = new Map(); // address -> { label, at }
const IDENTITY_KEEP_MS = 10 * 60_000;

// The Public chats rooms deleted on the Channels cards (see deletedChannels in store.js).
route('GET', /^\/api\/kachat\/deleted-channels$/, async (req, res, match, url) => {
    sendJson(res, 200, { channels: loadManagerConfig().deletedChannels[namesNet(url)] ?? [] });
});

route('POST', /^\/api\/kachat\/deleted-channels$/, async (req, res, match, url) => {
    const body = await readBody(req);
    if (!Array.isArray(body.channels)) return sendJson(res, 400, { error: 'channels must be a list.' });
    // Refused, not dropped: a name left out quietly came back after a reload.
    const asked = body.channels.map((c) => String(c).trim().toLowerCase());
    const bad = asked.filter((c) => !/^[a-z0-9][a-z0-9._-]{0,35}$/.test(c));
    if (bad.length) return fail(res, 400, 'Some channel names are not valid.', { details: [...new Set(bad)].slice(0, 20) });
    const channels = [...new Set(asked)];
    // Refused too: cut at 500, the rest came back after a reload without a word (audit S6).
    if (channels.length > 500) return fail(res, 400, `That is ${channels.length} channels. Up to 500 can be kept deleted.`);
    const cfg = loadManagerConfig();
    cfg.deletedChannels[namesNet(url)] = channels;
    saveManagerConfig(cfg);
    sendJson(res, 200, { channels });
});

route('POST', /^\/api\/names\/identities$/, async (req, res, match, url) => {
    const net = namesNet(url);
    const body = await readBody(req);
    const asked = [...new Set((Array.isArray(body.addresses) ? body.addresses : []).map(String))].slice(0, 200);
    const now = Date.now();
    const names = {};
    const missing = [];
    for (const a of asked) {
        const kept = identityCache.get(a);
        if (kept && now - kept.at < IDENTITY_KEEP_MS) names[a] = kept.label;
        else missing.push(a);
    }
    if (missing.length) {
        const origin = kachatDomains.routed(net)
            ? `http://${kachatDomains.NETWORKS[net].host}:3080`
            : net === 'testnet'
              ? 'http://kachat-app-testnet:3080'
              : 'http://kachat-app:3080';
        try {
            const r = await fetch(`${origin}/identity/batch`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ addresses: missing }),
                signal: AbortSignal.timeout(10_000),
            });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const found = (await r.json()).identities ?? {};
            for (const a of missing) {
                const label = typeof found[a]?.label === 'string' && found[a].label ? found[a].label : null;
                identityCache.set(a, { label, at: now });
                names[a] = label;
            }
            while (identityCache.size > 5000) identityCache.delete(identityCache.keys().next().value);
        } catch {
            // Nothing answered (indexer down, or a build without names): the addresses stay as
            // they are, and the next refresh asks again.
        }
    }
    sendJson(res, 200, { names });
});

/**
 * Point one network's Usernames server at a manifest in conf/names, and make it re-read
 * it when it is running. `up -d` applies a changed manifest *path* (it recreates the
 * container), but a new manifest under the same file name -- the usual case after a new
 * genesis -- leaves the env as it was, so restart the processes too.
 */
async function useNamesManifest(net, file, onLine, { restart = true } = {}) {
    const N = kachatDomains.NETWORKS[net];
    updateEnvFile({ [N.envManifest]: file ? `/names/${file}` : '' });
    onLine(file ? `Names manifest (${N.label}) set to ${file}.` : `Names manifest (${N.label}) cleared.`);
    const state = await dockerctl.containerState(N.container);
    if (restart && state.running) {
        onLine(`Restarting the ${N.label} Usernames server so it reads the manifest...`);
        await lifecycle.composeSetRunning(N.compose, true, onLine);
        await dockerctl.docker(['restart', N.container], { onLine, timeoutMs: 3 * 60_000 });
        onLine('Done. The Usernames log shows the registry it now follows.');
    }
}

/**
 * The mainnet names server reads the node over wRPC Borsh, which is off by default: say it
 * needs it (so the listener follows it like the indexer's and bot's), and point it at the
 * node's own port rather than the indexer's (KQS-016). Testnet's node always has it on.
 */
async function namesNodeListener(onLine) {
    const port = String(ports(loadNodeConfig()).borsh);
    const env = readEnvFile();
    if (env.KACHAT_NAMES_NEEDS_NODE !== '1' || env.KACHAT_NAMES_NODE_PORT !== port) {
        updateEnvFile({ KACHAT_NAMES_NEEDS_NODE: '1', KACHAT_NAMES_NODE_PORT: port });
    }
    await ensureNodeListeners(onLine);
}

/** Name pushes go to this network's K-Digital-Freedom-Indexer push service when there is one. */
async function namesPushTarget(net) {
    const N = kachatDomains.NETWORKS[net];
    const indexer = await lifecycle.status(N.indexerUnit).catch(() => null);
    const url = indexer?.installed ? `http://${N.indexerHost}:8600/internal/push` : '';
    if ((readEnvFile()[N.envPush] ?? '') !== url) updateEnvFile({ [N.envPush]: url });
    return url;
}

/**
 * Send (or stop sending) the names paths on this network's indexer name to its Usernames
 * server, rewriting and reloading the proxy only when that changes. On only while the server
 * runs with a registry: a stopped server behind those paths is a 502 for every app (KQS-013).
 */
async function setNamesRoute(net, on, onLine = () => {}) {
    const N = kachatDomains.NETWORKS[net];
    if (kachatDomains.routed(net) === on) return;
    updateEnvFile({ [N.marker]: on ? '1' : '0' });
    nginx.writeAll(loadProxies(), loadNodeConfig(), renderOptions());
    if ((await dockerctl.containerState(dockerctl.PROXY_CONTAINER)).running) {
        await nginx.reload().catch((e) => onLine(`The proxy did not reload: ${e.message}`));
    }
    onLine(
        on
            ? `Proxy: /names, /market, /offers, /profiles and /identity on the ${N.label} indexer name now go to Usernames.`
            : `Proxy: the names paths on the ${N.label} indexer name are back on the indexer.`,
    );
}

/**
 * Keep the routing honest when the server stops or crashes outside the panel (docker stop, an
 * OOM, a reboot before it comes back): checked at boot and every minute.
 */
async function reconcileNamesRoutes() {
    for (const net of Object.keys(kachatDomains.NETWORKS)) {
        const N = kachatDomains.NETWORKS[net];
        const st = await dockerctl.containerState(N.container).catch(() => null);
        // The indexer's Posts pushes name the actor from this server's /identity once it is
        // installed with a registry (IDX-029); without one, the lookup is off. Picked up the
        // next time the indexer container is recreated (its Update).
        const identity = st && kachatDomains.manifestSet(net) ? `http://${N.host}:3080` : '';
        if ((readEnvFile()[N.envIdentity] ?? '') !== identity) updateEnvFile({ [N.envIdentity]: identity });
        if (!st) continue;
        const should = st.running && kachatDomains.manifestSet(net);
        if (kachatDomains.routed(net) !== should) {
            await setNamesRoute(net, should, (line) => log('names route:', line)).catch((e) => log('names route', e));
        }
    }
}

// ---- .kachat domains: the registry's own verified manifest (kachat-domains docs/KQS.md) ---
//
// Each network gets its own Usernames server (names follower, profiles follower and a
// names-only API over its own Postgres). It needs that network's node and nothing else. The
// shared tool image (KaspaSilver/kachat-domains) recompiles the contracts, refuses a manifest
// that does not match them, and publishes the verified one the server follows. Install builds
// both and leaves the server stopped; the sidebar switch starts and stops it.

// ---- .kachat offer refund keeper (kachat-domains docs/KQS.md section 6, audit DOM-002) ---

route('GET', /^\/api\/kachat-domains\/keeper$/, async (req, res) => sendJson(res, 200, await refundKeeper.view()));

route('PUT', /^\/api\/kachat-domains\/keeper$/, async (req, res) => {
    const body = await readBody(req);
    refundKeeper.setEnabled(body.enabled === true);
    sendJson(res, 200, await refundKeeper.view());
});

/** Run now, for one network. Answers when the run is over (a few seconds to a few minutes). */
route('POST', /^\/api\/kachat-domains\/keeper\/run$/, async (req, res) => {
    const body = await readBody(req);
    const net = body.net === 'testnet' ? 'testnet' : 'mainnet';
    const r = await refundKeeper.runOnce(net, { alert: (text) => botSendMessage(text), log });
    if (r.idle) return fail(res, 409, `Nothing to run on ${kachatDomains.NETWORKS[net].label}: ${r.idle}.`);
    sendJson(res, 200, await refundKeeper.view());
});

route('GET', /^\/api\/kachat-domains$/, async (req, res, match, url) => {
    const net = namesNet(url);
    const N = kachatDomains.NETWORKS[net];
    const [revision, server, node, indexer] = await Promise.all([
        kachatDomains.installedRevision(),
        dockerctl.containerState(N.container),
        lifecycle.status(N.nodeUnit).catch(() => null),
        lifecycle.status(N.indexerUnit).catch(() => null),
    ]);
    sendJson(res, 200, {
        net,
        network: N.network,
        repo: kachatDomains.REPO,
        ref: kachatDomains.ref(),
        installed: server.exists,
        running: server.running,
        revision,
        serverBuilt: readEnvFile().KACHAT_NAMES_SERVER_COMMIT || null,
        summary: kachatDomains.summaryFor(net),
        manifestSet: kachatDomains.manifestSet(net),
        nodeInstalled: Boolean(node?.installed),
        nodeRunning: Boolean(node?.running),
        // Only for pushes: the names server does not need the indexer.
        indexerInstalled: Boolean(indexer?.installed),
    });
});

/**
 * What the names server depends on, out of K-Digital-Freedom-Indexer. Its image compiles the
 * whole kachat-webserver, but runs it names-only (/names, /market, /offers, /profiles,
 * /identity); the rest of that crate is the chat/posts indexer's, which gets commits nearly
 * every day, and counting those (and every Cargo.lock bump) made Usernames report an
 * update after almost every indexer commit. So: the names code, its two crates and its image.
 *
 * The repo can say better itself: docker/kachat-names/watch-paths.txt, one path or prefix per
 * line (# comments), read at the newest commit and used instead of this list when present.
 */
const NAMES_SERVER_PATHS = [
    'kachat-names/',
    'kachat-names-follower/',
    'docker/kachat-names/',
    'kachat-webserver/src/names.rs',
    'kachat-webserver/src/names_api.rs',
];
const NAMES_WATCH_FILE = 'docker/kachat-names/watch-paths.txt';

async function namesServerPaths(sha) {
    const text = await selfservice.fileAt({ repo: apps.APPS.kachat.repo, path: NAMES_WATCH_FILE, ref: sha });
    const listed = (text ?? '')
        .split('\n')
        .map((l) => l.replace(/#.*/, '').trim())
        .filter(Boolean);
    return listed.length ? listed : NAMES_SERVER_PATHS;
}

route('GET', /^\/api\/kachat-domains\/check$/, async (req, res) => {
    try {
        const env = readEnvFile();
        const [latest, server, revision] = await Promise.all([
            selfservice.latestCommit({ repo: kachatDomains.REPO, ref: kachatDomains.ref() }),
            selfservice.latestCommit({ repo: apps.APPS.kachat.repo, ref: env.KACHAT_REF || 'main' }),
            kachatDomains.installedRevision(),
        ]);
        const built = env.KACHAT_NAMES_SERVER_COMMIT || null;
        // The server half is an update only when the new commits touch what the server depends
        // on; an unreadable comparison counts as touching (never claim up to date on a guess).
        let serverUpdate = Boolean(built) && built !== server.sha;
        let serverFiles = null;
        if (serverUpdate) {
            const files = await selfservice.changedFiles({ repo: apps.APPS.kachat.repo, base: built, head: server.sha });
            if (files) {
                const paths = await namesServerPaths(server.sha);
                serverFiles = files.filter((f) => paths.some((p) => f === p || f.startsWith(p)));
                serverUpdate = serverFiles.length > 0;
            }
        }
        sendJson(res, 200, {
            latest,
            server,
            revision,
            serverBuilt: built,
            toolingUpdate: revision !== null && revision !== latest.sha,
            serverUpdate,
            // What moved, so the page can say why rather than only that.
            serverFiles,
            serverUnrecorded: !built,
            updateAvailable: revision !== null && (revision !== latest.sha || !built || serverUpdate),
        });
    } catch (err) {
        fail(res, 502, err.message);
    }
});

/** Build the names server image for one network, recording the K-Digital-Freedom-Indexer commit. */
async function buildNamesServer(net, onLine, { fresh = false } = {}) {
    const N = kachatDomains.NETWORKS[net];
    const env = readEnvFile();
    // Read before the build, like every other build record (KQS-007).
    const latest = await selfservice.latestCommit({ repo: apps.APPS.kachat.repo, ref: env.KACHAT_REF || 'main' }).catch(() => null);
    onLine(`Building the ${N.label} Usernames server from K-Digital-Freedom-Indexer${latest ? ` (${latest.sha.slice(0, 12)})` : ''}. Only the names parts are compiled.`);
    // An update rebuilds without the cache: the context is a git ref, and the same ref string
    // would otherwise reuse the layers of the commit it pointed at last time.
    await dockerctl.compose(['build', ...(fresh ? ['--no-cache'] : []), ...N.compose.buildable], {
        onLine,
        profile: N.compose.profile,
        timeoutMs: 120 * 60_000,
    });
    if (latest) updateEnvFile({ KACHAT_NAMES_SERVER_COMMIT: latest.sha });
}

/**
 * The tooling image may come from the other network's install and predate this network's
 * registry (mainnet went live after testnet's tooling was built): rebuild it at the latest
 * commit once and publish again before giving up on it.
 */
async function refreshTooling(net, onLine) {
    const N = kachatDomains.NETWORKS[net];
    const latest = await selfservice.latestCommit({ repo: kachatDomains.REPO, ref: kachatDomains.ref() });
    if (latest.sha === (await kachatDomains.installedRevision())) return;
    onLine(`The registry tooling here has no ${N.network} registry; updating it to ${latest.sha.slice(0, 12)}.`);
    await kachatDomains.build(latest.sha, onLine);
    await kachatDomains.publish(onLine);
}

for (const net of Object.keys(kachatDomains.NETWORKS)) {
    const N = kachatDomains.NETWORKS[net];
    const other = net === 'mainnet' ? 'testnet' : 'mainnet';
    lifecycle.registerUnit(N.unit, {
        // Told apart like the other testnet units: the queue treats two waiting jobs with
        // one name as one, so Install on Testnet then Mainnet used to run only the second.
        label: net === 'testnet' ? 'Usernames (testnet-10)' : 'Usernames',
        tab: 'names',
        data: N.compose.data,
        hooks: {
            async status() {
                const st = await dockerctl.containerState(N.container);
                return { installed: st.exists, running: st.running, health: st.health, startedAt: st.startedAt };
            },
            async install(onLine) {
                const node = await lifecycle.status(N.nodeUnit).catch(() => null);
                if (!node?.installed) {
                    throw new Error(`Install the ${N.label} Kaspad first: the Usernames server reads the registry from that node.`);
                }
                await apps.ensureSecrets(onLine);
                if (net === 'mainnet') await namesNodeListener(onLine);
                if ((await kachatDomains.installedRevision()) === null) {
                    const latest = await selfservice.latestCommit({ repo: kachatDomains.REPO, ref: kachatDomains.ref() });
                    await kachatDomains.build(latest.sha, onLine);
                } else {
                    onLine('The registry tooling is already here (shared by both networks); not rebuilding it.');
                }
                await kachatDomains.publish(onLine);
                if (!kachatDomains.summaryFor(net)) await refreshTooling(net, onLine);
                const sm = kachatDomains.summaryFor(net);
                await useNamesManifest(net, sm ? N.manifestFile : '', onLine, { restart: false });
                await namesPushTarget(net);
                await buildNamesServer(net, onLine);
                await lifecycle.composeInstall({ ...N.compose, buildable: [] }, onLine);
                onLine(
                    sm
                        ? `Verified: ${kachatDomains.describe(sm)}. Installed and switched off; its switch in the sidebar starts the server.`
                        : `Installed. There is no ${N.network} .kachat registry yet, so there is nothing to start; Updates → Update picks one up once kachat-domains publishes it.`,
                );
            },
            async setRunning(running, onLine) {
                // The names paths on the indexer's name go to this server only while it runs
                // with a registry (KQS-013); otherwise they stay on the indexer.
                if (!running) {
                    await setNamesRoute(net, false, onLine);
                    return lifecycle.composeSetRunning(N.compose, false, onLine);
                }
                try {
                    if (!kachatDomains.summaryFor(net)) await kachatDomains.publish(onLine);
                    if (!kachatDomains.summaryFor(net)) await refreshTooling(net, onLine);
                    if (!kachatDomains.summaryFor(net)) {
                        throw new Error(`There is no ${N.network} .kachat registry yet, so there is nothing for the server to follow. Updates → Update picks one up once kachat-domains publishes it.`);
                    }
                    await useNamesManifest(net, N.manifestFile, onLine, { restart: false });
                    await namesPushTarget(net);
                    if (net === 'mainnet') await namesNodeListener(onLine);
                    await lifecycle.composeSetRunning(N.compose, true, onLine);
                } catch (err) {
                    await setNamesRoute(net, false, onLine);
                    throw err;
                }
                await setNamesRoute(net, true, onLine);
            },
            async uninstall({ keepData, onLine }) {
                await setNamesRoute(net, false, onLine);
                if (net === 'mainnet' && readEnvFile().KACHAT_NAMES_NEEDS_NODE === '1') {
                    updateEnvFile({ KACHAT_NAMES_NEEDS_NODE: '0' });
                    await ensureNodeListeners(onLine);
                }
                const removed = await lifecycle.composeUninstall(N.compose, { keepData, onLine });
                updateEnvFile({ [N.envManifest]: '' });
                const otherKeeps = (await dockerctl.containerState(kachatDomains.NETWORKS[other].container)).exists;
                if (otherKeeps) {
                    onLine(`The registry tooling is kept: Usernames is still installed on ${other}.`);
                } else {
                    await kachatDomains.removeImage(onLine);
                    removed.images.push(kachatDomains.imageTag());
                }
                if (!keepData) {
                    fs.rmSync(path.join(NAMES_DIR, N.manifestFile), { force: true });
                    fs.rmSync(path.join(NAMES_DIR, kachatDomains.summaryFile(net)), { force: true });
                    if (!otherKeeps) fs.rmSync(path.join(NAMES_DIR, kachatDomains.SUMMARY_FILE), { force: true });
                    onLine(`Removed the published ${N.label} manifest${otherKeeps ? '' : ' and its summary'}.`);
                }
                return removed;
            },
        },
    });
}

// Update: rebuild the tooling, verify and publish again, rebuild each installed network's
// server from K-Digital-Freedom-Indexer, and bring a running one back on the new image -- restarting it
// for a new manifest only when the registry or manifest actually changed. A failed publish
// keeps the previous manifests.
route('POST', /^\/api\/kachat-domains\/update$/, async (req, res) => {
    const nets = [];
    for (const n of Object.keys(kachatDomains.NETWORKS)) {
        if ((await dockerctl.containerState(kachatDomains.NETWORKS[n].container)).exists) nets.push(n);
    }
    if (!nets.length) return fail(res, 409, 'Install Usernames first.');
    const job = startJob('Update Usernames', async (onLine) => {
        const latest = await selfservice.latestCommit({ repo: kachatDomains.REPO, ref: kachatDomains.ref() });
        await kachatDomains.build(latest.sha, onLine);
        const before = Object.fromEntries(nets.map((n) => [n, kachatDomains.summaryFor(n)]));
        await kachatDomains.publish(onLine);
        for (const net of nets) {
            const N = kachatDomains.NETWORKS[net];
            const after = kachatDomains.summaryFor(net);
            onLine(after ? `${N.label}: verified ${kachatDomains.describe(after)}.` : `${N.label}: no ${N.network} registry published yet.`);
            await buildNamesServer(net, onLine, { fresh: true });
            await namesPushTarget(net);
            const running = (await dockerctl.containerState(N.container)).running;
            if (after && (kachatDomains.registryChanged(before[net], after) || !kachatDomains.manifestSet(net))) {
                await useNamesManifest(net, N.manifestFile, onLine);
            } else if (running) {
                onLine(`${N.label}: same registry as before; bringing the server up on the new build.`);
                await lifecycle.composeSetRunning(N.compose, true, onLine);
            } else {
                await lifecycle.composeInstall({ ...N.compose, buildable: [] }, onLine);
            }
        }
    });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

route('GET', /^\/api\/names\/status$/, async (req, res, match, url) => {
    // Proxy the network's indexer's names status over the internal network, and treat
    // its absence as "not available yet" rather than an error.
    const N = kachatDomains.NETWORKS[namesNet(url)];
    try {
        const r = await fetch(`http://${N.host}:3080/names/status`, {
            signal: AbortSignal.timeout(4000),
        });
        if (r.status === 404) {
            return sendJson(res, 200, {
                available: false,
                reason: 'off',
                message:
                    N.network === 'mainnet'
                        ? 'The Usernames server is running with no registry: there is no mainnet .kachat registry yet.'
                        : 'The Usernames server has no registry loaded. Run Updates → Update.',
            });
        }
        if (!r.ok) {
            return sendJson(res, 200, { available: false, reason: 'error', message: `Names status returned ${r.status}.` });
        }
        sendJson(res, 200, { available: true, ...(await r.json()) });
    } catch {
        sendJson(res, 200, {
            available: false,
            reason: 'unreachable',
            message: `The ${N.label} Usernames server is not running. Install it and turn it on with its switch in the sidebar.`,
        });
    }
});

// The registry's totals (names by status, the market, activity) for the overview's stats card:
// the names server's GET /stats/names, over the internal network. Absent (server off, still
// syncing, or an older build without the route) is "not available yet", not an error.
route('GET', /^\/api\/names\/stats$/, async (req, res, match, url) => {
    const N = kachatDomains.NETWORKS[namesNet(url)];
    try {
        const r = await fetch(`http://${N.host}:3080/stats/names`, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) {
            return sendJson(res, 200, {
                available: false,
                message:
                    r.status === 404
                        ? 'Update the Usernames server (Updates) to see registry stats.'
                        : r.status === 503
                          ? 'Stats show once the server has synced the registry.'
                          : `Stats returned ${r.status}.`,
            });
        }
        sendJson(res, 200, { available: true, ...(await r.json()) });
    } catch {
        sendJson(res, 200, { available: false, message: 'The Usernames server is not running.' });
    }
});

// -------------------------------------------------------------------- push --
// Mobile push for the K-Digital-Freedom-Indexer: Android via Firebase (FCM) and iPhone via
// Apple (APNs). The non-secret identifiers live
// in apps.json/.env, the key files are written 0600 under conf/push/ and
// bind-mounted into the indexer. Only relevant to whoever operates the KaChat
// mobile apps and owns their Firebase project / Apple developer account.

route('GET', /^\/api\/push$/, async (req, res) => {
    const k = apps.loadAppsConfig().kachat ?? {};
    const container = await dockerctl.containerState('kaspa-node-kachat');
    sendJson(res, 200, {
        // `enabled` = the indexer service itself (whether it is running at all).
        enabled: Boolean(k.enabled),
        // `pushEnabled` = the Push Service master switch. Infer from configured identifiers when
        // never set, so an existing push setup shows on rather than off after upgrade.
        pushEnabled: k.pushEnabled !== undefined ? Boolean(k.pushEnabled) : Boolean(k.fcmProjectId || k.apns?.teamId),
        fcmProjectId: k.fcmProjectId ?? '',
        apns: k.apns ?? apps.DEFAULT_APPS_CONFIG.kachat.apns,
        // Whether the key files are actually on disk. The panel never reads them
        // back out -- it only ever says present or not.
        credentials: { apns: push.hasApns(), fcm: push.hasFcm() },
        container,
    });
});

// Device-registry census: proxy the chat indexer's GET /push/stats (on :8600, not publicly
// proxied). Absence (indexer off, or an older build without the route) is "not available yet"
// rather than an error, so the card degrades gracefully.
route('GET', /^\/api\/push\/stats$/, async (req, res) => {
    try {
        const r = await fetch('http://kachat-app:8600/v1/push/stats', { signal: AbortSignal.timeout(4000) });
        if (!r.ok) {
            return sendJson(res, 200, { available: false, reason: r.status === 404 ? 'unsupported' : 'error', status: r.status });
        }
        sendJson(res, 200, { available: true, ...(await r.json()) });
    } catch {
        sendJson(res, 200, { available: false, reason: 'offline' });
    }
});

// ---- Web Push (the installed web app; KaChat-Desktop docs/WEB_PUSH_SERVER.md section 4) ----

const WEBPUSH_NETS = {
    mainnet: { envKey: 'KACHAT_WEBPUSH_VAPID_PRIVATE_KEY', host: 'kachat-app', unit: 'kachat' },
    testnet: { envKey: 'KACHAT_WEBPUSH_VAPID_PRIVATE_KEY_TESTNET', host: 'kachat-app-testnet', unit: 'kachat-testnet' },
};

/** A VAPID contact as push services take it: mailto:<email> or an https:// address; null when neither. */
function vapidSubject(text) {
    const t = String(text).trim();
    const email = t.replace(/^mailto:/i, '');
    if (/^[^\s@<>"':/]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,}$/.test(email)) return `mailto:${email}`;
    try {
        const u = new URL(t);
        if (u.protocol === 'https:' && !u.username && !u.password && !/[\s"'<>]/.test(t)) return u.href.replace(/\/$/, '');
    } catch {
        /* neither */
    }
    return null;
}

/** Per network: whether a key is stored, and what the running indexer answers. */
route('GET', /^\/api\/push\/webpush$/, async (req, res) => {
    const env = readEnvFile();
    const out = { subject: env.KACHAT_WEBPUSH_VAPID_SUBJECT || '', nets: {} };
    for (const [net, N] of Object.entries(WEBPUSH_NETS)) {
        const keySet = Boolean((env[N.envKey] || '').trim());
        let live = 'off';
        let publicKey = null;
        try {
            const r = await fetch(`http://${N.host}:8600/v1/push/web-config`, { signal: AbortSignal.timeout(4000) });
            if (r.ok) {
                live = 'on';
                publicKey = (await r.json())?.vapid_public_key ?? null;
            } else if (r.status === 404) live = keySet ? 'pending' : 'off';
            else live = 'error';
        } catch {
            live = 'offline';
        }
        out.nets[net] = { keySet, live, publicKey };
    }
    sendJson(res, 200, out);
});

/**
 * Generate this network's VAPID key pair and store the private key in .env (base64url of the
 * raw P-256 scalar, exactly what the indexer reads). The key is a secret: never logged, never
 * sent to the browser, and never replaced unless `rotate` says so (rotation re-subscribes every
 * browser within a day). The indexer reads it at startup, so a running one is recreated.
 */
route('POST', /^\/api\/push\/webpush\/setup$/, async (req, res) => {
    const body = await readBody(req);
    const net = body.net === 'testnet' ? 'testnet' : 'mainnet';
    const N = WEBPUSH_NETS[net];
    const env = readEnvFile();
    if ((env[N.envKey] || '').trim() && body.rotate !== true) {
        return fail(res, 409, 'This network already has a Web Push key. Rotating it signs every browser up again within a day; say so explicitly.');
    }
    // The contact push services are given for this server (VAPID "sub"): the owner's own, never
    // a built-in one. Asked for with the first key; kept for the rest.
    const given = String(body.subject ?? '').trim();
    const subject = given ? vapidSubject(given) : String(env.KACHAT_WEBPUSH_VAPID_SUBJECT || '').trim();
    if (subject === null) return fail(res, 400, 'The contact must be an email address or an https:// address.');
    if (!subject) return fail(res, 400, 'Enter a contact email first. Push services are given it for this server, and can use it to reach you about it.');
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const d = privateKey.export({ format: 'jwk' }).d; // base64url, 32-byte scalar
    updateEnvFile({
        [N.envKey]: d,
        ...(subject !== env.KACHAT_WEBPUSH_VAPID_SUBJECT ? { KACHAT_WEBPUSH_VAPID_SUBJECT: subject } : {}),
    });
    log(`webpush: ${body.rotate === true ? 'rotated' : 'generated'} the ${net} VAPID key`);

    // The indexer reads env at startup; recreate it if it runs, else it applies at next start.
    const running = Boolean((await lifecycle.status(N.unit).catch(() => null))?.running);
    if (!running) return sendJson(res, 200, { ok: true, applied: 'next start' });
    const job = startJob(`Apply the ${net} Web Push key`, async (onLine) => {
        onLine(`Restarting the ${net} indexer so it reads the new Web Push key...`);
        await dockerctl.compose(['up', '-d', '--force-recreate', N.host], {
            onLine,
            profile: net === 'testnet' ? 'testnet-kachat' : apps.APPS.kachat.profile,
            timeoutMs: 20 * 60_000,
        });
    });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

route('POST', /^\/api\/push\/config$/, async (req, res) => {
    const body = await readBody(req);
    try {
        // Keys first: a saved key id with no key file is a half-configured
        // platform, and the indexer will not enable one of those.
        // An Apple key is useless without the IDs it belongs to: Apple rejects every push as
        // InvalidProviderToken (a grey example value in the Team ID box once hid exactly that).
        // Checked before anything is stored, so a refused save leaves nothing half-done.
        if (body.apnsKey) {
            const a = { ...(apps.loadAppsConfig().kachat?.apns ?? {}), ...(body.apns ?? {}) };
            if (!String(a.teamId || '').trim() || !String(a.keyId || '').trim()) {
                return fail(res, 400, 'Fill in the Apple Team ID and Key ID together with the .p8 key: Apple rejects every push without them.');
            }
        }
        if (body.apnsKey) push.saveApnsKey(body.apnsKey);
        if (body.fcmServiceAccount) push.saveFcmKey(body.fcmServiceAccount);

        // Merge the push fields into the whole document and validate it, but
        // persist only the validated kachat block so bot/etc. keep their
        // stored settings untouched.
        const current = apps.loadAppsConfig();
        const merged = {
            ...current,
            kachat: {
                ...current.kachat,
                pushEnabled: body.pushEnabled ?? current.kachat.pushEnabled,
                // Only the switch sends pushEnabled; remember it was a choice (KQS-027).
                ...(body.pushEnabled !== undefined ? { pushChoiceAt: Date.now() } : {}),
                fcmProjectId: body.fcmProjectId ?? current.kachat.fcmProjectId,
                apns: { ...current.kachat.apns, ...(body.apns ?? {}) },
            },
        };
        const { cfg, errors } = apps.validateAppsConfig(merged);
        if (errors.length) return fail(res, 400, 'The push settings have problems.', { details: errors });

        current.kachat = cfg.kachat;
        apps.saveAppsConfig(current);
        apps.writeAppsEnv(current);

        // Both indexers read push settings only at startup, so a change is not live until they
        // restart. Each one that is running is recreated (KQS-028: the testnet indexer shares
        // the push keys and the switch too); one that is stopped picks them up when it starts.
        const testnetRunning = Boolean((await lifecycle.status('kachat-testnet').catch(() => null))?.running);
        if (current.kachat.enabled || testnetRunning) {
            const job = startJob('Apply push settings', async (onLine) => {
                if (current.kachat.enabled) {
                    onLine('Restarting the K-Digital-Freedom-Indexer so it picks up the new push settings...');
                    await dockerctl.compose(['up', '-d', '--force-recreate', 'kachat-app'], {
                        onLine,
                        profile: apps.APPS.kachat.profile,
                        timeoutMs: 20 * 60_000,
                    });
                }
                if (testnetRunning) {
                    onLine('Restarting the testnet indexer so it picks up the new push settings...');
                    await dockerctl.compose(['up', '-d', '--no-deps', '--force-recreate', 'kachat-app-testnet'], {
                        onLine,
                        profile: 'testnet-kachat',
                        timeoutMs: 10 * 60_000,
                    });
                }
                onLine('Done. Push notifications now use the new settings.');
            });
            return sendJson(res, 202, {
                ok: true,
                jobId: job.id,
                apns: current.kachat.apns,
                credentials: { apns: push.hasApns(), fcm: push.hasFcm() },
            });
        }
        sendJson(res, 200, {
            ok: true,
            apns: current.kachat.apns,
            credentials: { apns: push.hasApns(), fcm: push.hasFcm() },
        });
    } catch (err) {
        fail(res, 400, err.message);
    }
});

// ------------------------------------------------------------ global system --

route('GET', /^\/api\/system$/, async (req, res) => {
    sendJson(res, 200, {
        panelVersion: PANEL_VERSION,
        stackDir: STACK_HOST_SHOWN,
        lastUpdate: selfservice.lastUpdate(),
        // The branch the panel runs: 'main', or an experimental one (System > Experimental).
        panelRef: selfservice.panelRef(),
    });
});

// System > Experimental: which branch this panel runs, and the experimental branches to try.
route('GET', /^\/api\/system\/experimental$/, async (req, res, match, url) => {
    const current = selfservice.panelRef();
    const local = selfservice.localExperiment();
    let branches = [];
    let error = null;
    try {
        branches = await selfservice.listExperiments({ force: url.searchParams.get('force') === '1' });
    } catch (err) {
        error = err.message;
    }
    // Apps only this branch knows how to run, and whether each is installed (to offer
    // removing them before going back to main, whose panel cannot).
    const apps = [];
    for (const key of Array.isArray(local?.apps) ? local.apps : []) {
        const st = await lifecycle.status(key).catch(() => null);
        if (st) apps.push({ key, label: st.label ?? key, installed: Boolean(st.installed), running: Boolean(st.running) });
    }
    sendJson(res, 200, {
        current,
        experimental: current !== 'main',
        title: local?.title ?? null,
        apps,
        branches,
        error,
    });
});

route('GET', /^\/api\/system\/panel-latest$/, async (req, res, match, url) => {
    const repo = (url.searchParams.get('repo') || 'KaspaSilver/Kaspa-Quick-Start').trim();
    const ref = (url.searchParams.get('ref') || 'main').trim();
    try {
        const latest = await selfservice.latestCommit({ repo, ref });
        const installed = selfservice.installedCommit();
        // Only meaningful once something has recorded which commit is installed: the
        // installer, or this panel's first update of itself.
        const known = installed?.repo === repo ? installed.sha : null;
        sendJson(res, 200, {
            latest,
            installedSha: known || null,
            upToDate: known ? known === latest.sha : null,
            compare: known ? await selfservice.compareToInstalled({ repo, base: known, head: latest.sha }) : null,
        });
    } catch (err) {
        fail(res, 400, err.message);
    }
});

// The panel's own update check, in the background. Only the panel: the node, the indexer and
// the apps are still checked when someone asks, so a release can be fixed before anyone is
// told about it. One GitHub call (two when behind) every six hours, well inside the 60 an
// hour GitHub allows without a token. The answer is kept here; the page only reads it.
const PANEL_CHECK_EVERY_MS = 6 * 60 * 60_000;
let panelCheck = { checkedAt: null, latest: null, behind: null, available: false, error: null };
async function checkPanelUpdate() {
    const installed = selfservice.installedCommit();
    const repo = installed?.repo || 'KaspaSilver/Kaspa-Quick-Start';
    const ref = selfservice.panelRef();
    try {
        const latest = await selfservice.latestCommit({ repo, ref });
        // With nothing recorded to compare against, an update is never claimed.
        const available = Boolean(installed?.sha && installed.repo === repo && installed.sha !== latest.sha);
        const compare = available ? await selfservice.compareToInstalled({ repo, base: installed.sha, head: latest.sha }) : null;
        // GitHub's compare also says when the installed commit is ahead (a local experiment).
        const behind = compare?.behind ?? null;
        panelCheck = {
            checkedAt: new Date().toISOString(),
            repo,
            ref,
            latest,
            behind,
            available: available && compare?.status !== 'behind' && behind !== 0,
            error: null,
        };
    } catch (err) {
        panelCheck = { ...panelCheck, checkedAt: new Date().toISOString(), error: err.message };
    }
    return panelCheck;
}
function startPanelUpdateCheck() {
    const tick = () => {
        if (loadManagerConfig().panelUpdates.autoCheck === false) return;
        checkPanelUpdate().catch(() => {});
    };
    // A minute in, so a panel that just updated itself is settled first.
    setTimeout(tick, 60_000).unref?.();
    setInterval(tick, PANEL_CHECK_EVERY_MS).unref?.();
}

route('GET', /^\/api\/system\/panel-notice$/, async (req, res) => {
    const autoCheck = loadManagerConfig().panelUpdates.autoCheck !== false;
    sendJson(res, 200, { autoCheck, ...panelCheck, available: autoCheck && panelCheck.available });
});

route('POST', /^\/api\/system\/panel-autocheck$/, async (req, res) => {
    const body = await readBody(req);
    const cfg = loadManagerConfig();
    cfg.panelUpdates.autoCheck = Boolean(body.enabled);
    saveManagerConfig(cfg);
    if (cfg.panelUpdates.autoCheck) await checkPanelUpdate().catch(() => {});
    sendJson(res, 200, { autoCheck: cfg.panelUpdates.autoCheck, ...panelCheck, available: cfg.panelUpdates.autoCheck && panelCheck.available });
});

route('POST', /^\/api\/system\/panel-update$/, async (req, res) => {
    const body = await readBody(req);
    if (refuseWhileQueueBusy(res, 'Updating the panel')) return;
    try {
        // A second click while the first update's sidecar runs is a 409 (audit #9): starting
        // another would kill that one mid-copy (selfservice detach).
        const started = await replacePanel('A panel update', () =>
            selfservice.updatePanel({
                repo: String(body.repo || 'KaspaSilver/Kaspa-Quick-Start').trim(),
                ref: String(body.ref || 'main').trim(),
            }),
        );
        log(`panel update started in ${started.container}`);
        sendJson(res, 200, started);
    } catch (err) {
        fail(res, err.status ?? 400, err.message);
    }
});

/**
 * Docker's reclaimable disk: build cache and images nothing uses.
 *
 * Every indexer, kaspad and panel update builds an image, and each build leaves
 * its old image and gigabytes of layer cache behind, so the disk fills up with
 * copies of things no longer running. This clears only that. Volumes (chain
 * data, databases) and containers, running or stopped, are
 * never touched: an image a stopped container still uses is kept too.
 */
const CACHE_CLEANS = {
    smart: {
        title: 'Clean up without slowing anything down',
        run: smartClean,
    },
    build: {
        title: 'Clear the build cache',
        steps: [['builder', 'prune', '--all', '--force']],
    },
    dangling: {
        title: 'Remove old untagged images',
        steps: [['image', 'prune', '--force']],
    },
    unused: {
        title: 'Remove all unused images and the build cache',
        steps: [
            ['builder', 'prune', '--all', '--force'],
            ['image', 'prune', '--all', '--force'],
        ],
    },
};

/** Images this stack builds itself (everything with a `build:` in docker-compose.yml). */
const BUILT_IMAGES = 'kaspa-one-click/*';

/** The image each service in docker-compose.yml runs, with this stack's .env filled in, plus the tool images. */
function pinnedImages() {
    const env = readEnvFile();
    // ${VAR:-default}, innermost first, so a default that is itself a variable resolves too.
    const fill = (text) => {
        let prev;
        do {
            prev = text;
            text = text.replace(/\$\{([A-Z0-9_]+)(?::-([^${}]*))?\}/g, (_, name, def = '') => String(env[name] ?? '').trim() || def);
        } while (text !== prev);
        return text;
    };
    const out = new Set([kachatDomains.imageTag(), kassigner.ESPTOOL_IMAGE]);
    let compose = '';
    try {
        compose = fs.readFileSync(COMPOSE_FILE, 'utf8');
    } catch {
        /* no compose file: only the tools are pinned */
    }
    for (const m of compose.matchAll(/^\s*image:\s*(kaspa-one-click\/\S+)\s*$/gm)) out.add(fill(m[1]));
    return out;
}
// A build's cache is last touched while it runs, a little before its image is
// stamped Created; a slow Rust build takes well over an hour. Kept generous.
const BUILD_MARGIN_HOURS = 24;
// The most build cache Clean up keeps, most recently used first. One indexer build's cache
// fits well inside it, so the next update stays fast; what goes is older builds' cache, which
// piles up when the indexer is rebuilt often (85 GB after a busy day, 2026-11-26).
const BUILD_CACHE_KEEP = '20GB';

/**
 * Clears what accumulates from updates without slowing the next update down:
 *
 * 1. Untagged images: the previous image each rebuild replaced.
 * 2. Old versions of this stack's own images that no container uses (a kaspad
 *    or indexer version you moved off). `docker rmi` without --force refuses an
 *    image any container uses, as a second guard.
 * 3. Build cache that no current image was built from. Every build marks the
 *    cache it used, so cache last used before the oldest image still in service
 *    was built belongs only to superseded builds: the next update of anything
 *    installed would not have reused it anyway.
 * 4. Build cache over BUILD_CACHE_KEEP, least recently used first. Step 3 alone
 *    keeps everything newer than the oldest image in service, so with a months-old
 *    kaspad image and an indexer rebuilt many times since, it freed next to nothing.
 *
 * Third-party images and the newest build cache are kept, so updates stay fast.
 */
async function smartClean(onLine) {
    const out = async (args) => (await dockerctl.docker(args, { timeoutMs: 5 * 60_000 })).stdout.trim();

    onLine('$ docker image prune --force');
    await dockerctl.docker(['image', 'prune', '--force'], { onLine, timeoutMs: 30 * 60_000 });

    const containerIds = (await out(['ps', '-aq'])).split('\n').filter(Boolean);
    const inUse = new Set(
        containerIds.length
            ? (await out(['inspect', '--format', '{{.Image}}', ...containerIds])).split('\n').filter(Boolean)
            : [],
    );
    const built = (await out(['image', 'ls', '--no-trunc', '--filter', `reference=${BUILT_IMAGES}`, '--format', '{{.ID}} {{.Repository}}:{{.Tag}}']))
        .split('\n')
        .filter(Boolean)
        .map((l) => {
            const [id, ref] = l.split(' ');
            return { id, ref };
        });

    // Kept even with no container on them: the tags the stack runs now (a service that is
    // stopped still needs its current image), and the tools only ever run with `docker run --rm`.
    const pinned = pinnedImages();
    const unused = built.filter((b) => !inUse.has(b.id) && !pinned.has(b.ref));
    if (unused.length) {
        for (const { ref } of unused) {
            onLine(`$ docker rmi ${ref}`);
            await dockerctl.docker(['rmi', ref], { onLine, timeoutMs: 5 * 60_000 }).catch((e) => onLine(`kept ${ref}: ${e.message}`));
        }
    } else {
        onLine('No old versions of this stack\'s images to remove.');
    }

    const live = [...new Set(built.filter((b) => inUse.has(b.id)).map((b) => b.id))];
    if (!live.length) {
        onLine('Nothing built by this stack is running, so the build cache is left alone.');
        return;
    }
    const created = (await out(['image', 'inspect', '--format', '{{.Created}}', ...live]))
        .split('\n')
        .map((t) => Date.parse(t))
        .filter(Number.isFinite);
    const oldest = Math.min(...created);
    const hours = Math.ceil((Date.now() - oldest) / 3_600_000) + BUILD_MARGIN_HOURS;
    onLine(`Oldest image in service was built ${new Date(oldest).toISOString()}; clearing build cache unused for over ${hours}h.`);
    const args = ['builder', 'prune', '--all', '--force', '--filter', `until=${hours}h`];
    onLine(`$ docker ${args.join(' ')}`);
    await dockerctl.docker(args, { onLine, timeoutMs: 30 * 60_000 });

    onLine(`Keeping the ${BUILD_CACHE_KEEP.replace('GB', ' GB')} of build cache used most recently.`);
    // --max-used-space is Docker 28's name; older versions call the same limit --keep-storage.
    for (const flag of ['--max-used-space', '--keep-storage']) {
        const capArgs = ['builder', 'prune', '--all', '--force', flag, BUILD_CACHE_KEEP];
        onLine(`$ docker ${capArgs.join(' ')}`);
        try {
            await dockerctl.docker(capArgs, { onLine, timeoutMs: 30 * 60_000 });
            break;
        } catch (e) {
            if (!/unknown flag/i.test(e.message) || flag === '--keep-storage') throw e;
        }
    }
}

/** Docker's sizes ("85.21GB", "877.3MB", "0B") in bytes; 0 for anything else. */
const DOCKER_UNITS = { '': 1, K: 1e3, M: 1e6, G: 1e9, T: 1e12 };
function dockerBytes(text) {
    const m = /^([\d.]+)\s*([kmgt]?)b$/i.exec(String(text ?? '').trim());
    return m ? Number(m[1]) * DOCKER_UNITS[m[2].toUpperCase()] : 0;
}

/** What Docker's images and build cache take up now, in bytes. */
async function dockerCacheBytes() {
    const { stdout } = await dockerctl.docker(['system', 'df', '--format', '{{json .}}'], { timeoutMs: 60_000 });
    let total = 0;
    for (const line of stdout.split('\n')) {
        if (!line.trim().startsWith('{')) continue;
        const r = JSON.parse(line);
        if (r.Type === 'Images' || r.Type === 'Build Cache') total += dockerBytes(r.Size);
    }
    return total;
}

route('GET', /^\/api\/system\/disk-cache$/, async (req, res) => {
    try {
        const { stdout } = await dockerctl.docker(['system', 'df', '--format', '{{json .}}'], { timeoutMs: 60_000 });
        const rows = stdout
            .split('\n')
            .filter((l) => l.trim().startsWith('{'))
            .map((l) => JSON.parse(l))
            .map((r) => ({
                type: r.Type,
                total: Number(r.TotalCount) || 0,
                active: Number(r.Active) || 0,
                size: r.Size,
                reclaimable: r.Reclaimable,
            }));
        sendJson(res, 200, { rows });
    } catch (err) {
        fail(res, 500, `docker system df failed: ${err.message}`);
    }
});

route('POST', /^\/api\/system\/disk-cache\/clean$/, async (req, res) => {
    const body = await readBody(req);
    const clean = CACHE_CLEANS[String(body.what || '')];
    if (!clean) return fail(res, 400, 'Unknown clean-up.');
    const job = startJob(clean.title, async (onLine) => {
        const before = await dockerCacheBytes().catch(() => null);
        if (clean.run) await clean.run(onLine);
        for (const args of clean.steps ?? []) {
            onLine(`$ docker ${args.join(' ')}`);
            await dockerctl.docker(args, { onLine, timeoutMs: 30 * 60_000 });
        }
        const after = await dockerCacheBytes().catch(() => null);
        if (before !== null && after !== null) {
            const freed = Math.max(0, before - after);
            onLine(`Freed ${(freed / 1e9).toFixed(1)} GB. Images and build cache now take ${(after / 1e9).toFixed(1)} GB.`);
        }
        onLine('Volumes and containers were not touched.');
    });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

/**
 * The bot wallets whose keys exist only in this stack, with what each holds. Remove
 * everything deletes conf/bot, so any KAS left in them is gone for good. A balance the
 * node cannot read right now is null, and counts as possibly funded.
 */
async function walletsAtRisk() {
    const out = [];
    for (const b of bots.readBots().bots) {
        if (!b.address) continue;
        out.push({ name: bots.catalogType(b.type)?.title ?? b.type, address: b.address, balanceKas: await botBalanceKas(b.address) });
    }
    if (bot.walletKey() && bot.walletAddress()) {
        out.push({ name: 'Block Notifier (old bot)', address: bot.walletAddress(), balanceKas: await botBalanceKas(bot.walletAddress()) });
    }
    return out.filter((w) => w.balanceKas === null || w.balanceKas > 0);
}

route('GET', /^\/api\/system\/teardown\/wallets$/, async (req, res) => {
    sendJson(res, 200, { wallets: await walletsAtRisk() });
});

route('POST', /^\/api\/system\/teardown$/, async (req, res) => {
    const body = await readBody(req);
    // Typed rather than clicked. This removes the node, its chain data and this
    // panel, and there is no undo anywhere in the flow.
    if (String(body.confirm || '') !== 'DELETE EVERYTHING') {
        return fail(res, 400, 'Type DELETE EVERYTHING to confirm.');
    }
    // And the password: a session alone, a borrowed or left-open browser, must not be enough
    // to delete the node, its chain and every wallet key (audit X7). Before the queue checks
    // below, so nothing awaits between the last of them and replacePanel.
    if (!(await confirmPassword(req, res, body.password))) return;
    // First, like every other way of replacing the panel (audit #25): the job that shows
    // the removal would only queue behind what runs, and the removal kills that anyway.
    if (refuseWhileQueueBusy(res, 'Removing everything')) return;
    // The bot wallets' keys go with conf/bot. Only once the page has shown which ones
    // still hold KAS, and the owner said go ahead anyway.
    if (body.walletsOk !== true) {
        const wallets = await walletsAtRisk();
        if (wallets.length) {
            return fail(res, 409, 'Some bot wallets may still hold KAS, and their keys are deleted too.', {
                details: wallets.map((w) => `${w.name}: ${w.address}`),
            });
        }
        // Asked again: a job can have started while the balances were read. Nothing awaits
        // between here and replacePanel marking the panel, so none can slip in after.
        if (refuseWhileQueueBusy(res, 'Removing everything')) return;
    }
    try {
        const started = await replacePanel('Remove everything', () => selfservice.teardown());
        log(`teardown started in ${started.container}; this panel is about to go away`);

        // The removal runs in a container of its own, because it has to delete
        // the image this panel is running from and docker will not remove an
        // image a running container is using. Its output is the only account of
        // what happened, so it is followed and republished as a job -- which is
        // what puts it on the overlay, right up until the step that removes
        // this panel and takes the log with it.
        // jobs.start, not startJob: this is the one job meant to run while the panel goes.
        const job = jobs.start('Remove everything', async (onLine) => {
            onLine('Removing everything this stack put on the machine. Docker itself is left installed.');
            onLine('This panel goes last, and its disappearing is what finishing looks like.');

            for (let attempt = 0; attempt < 20; attempt += 1) {
                if ((await dockerctl.containerState(started.container)).exists) break;
                await new Promise((r) => setTimeout(r, 500));
            }

            const ended = await new Promise((resolve) => {
                // Nothing here resolves in the ordinary case: this container is
                // removed part-way through and the process ends with it. The
                // log ending first means the removal stopped (or never started)
                // with this panel still here, and the timeout is only so one that
                // somehow fails to reach us does not leave a job running for the
                // rest of the day. Either way the queue is free again.
                const timer = setTimeout(() => {
                    try {
                        stop();
                    } catch {
                        /* already gone */
                    }
                    resolve('timeout');
                }, 30 * 60_000);
                timer.unref?.();
                // From its first line: it starts before this attaches, and with tail 0 the
                // opening lines (the containers removed) were never shown.
                const stop = dockerctl.streamLogs(started.container, onLine, {
                    tail: 'all',
                    onClose: () => {
                        clearTimeout(timer);
                        resolve('closed');
                    },
                });
            });
            throw new Error(
                ended === 'closed'
                    ? 'The removal stopped before it reached this panel. Its log above says how far it got.'
                    : 'The removal has not reached this panel after 30 minutes. Its log above says how far it got.',
            );
        });

        sendJson(res, 202, { ...started, jobId: job.id });
    } catch (err) {
        fail(res, err.status ?? 400, err.message);
    }
});

// --------------------------------------------------------------- port check --

route('GET', /^\/api\/portcheck$/, async (req, res, match, url) => {
    const port = Number(url.searchParams.get('port'));
    if (!Number.isInteger(port) || port < 1 || port > 65535) return fail(res, 400, 'Invalid port.');

    const ip = url.searchParams.get('ip') || (await network.publicIp());
    if (!ip) return fail(res, 502, 'Could not determine this machine\'s public IP address.');

    const open = await new Promise((resolve) => {
        const socket = net.connect({ host: ip, port, timeout: 5000 });
        const done = (result) => {
            socket.destroy();
            resolve(result);
        };
        socket.on('connect', () => done(true));
        socket.on('timeout', () => done(false));
        socket.on('error', () => done(false));
    });

    sendJson(res, 200, {
        ip,
        port,
        open,
        // Home routers often refuse to route a LAN host back to their own WAN
        // address, so a negative result here is not proof the port is shut.
        note: open
            ? 'Reachable from this machine using its public address.'
            : 'No answer. That usually means the port is closed, but if this node is behind a home router it can also just mean the router will not loop a connection back to itself. Worth checking from another network before you change anything.',
    });
});

/**
 * "Am I public?" -- does the Kaspa network reach this node from outside.
 *
 * Two answers, because they fail differently. The direct one asks places on the
 * internet to open a TCP connection to the P2P port, the same thing a peer
 * would do: that is the honest external test, and it needs the address told to
 * check-host.net (the same address every node this one talks to already sees).
 * The corroborating one is the inbound peer count from kaspad itself -- nobody
 * can dial in on a closed port, so an inbound peer is proof the door is open
 * even if the prober is having a bad day.
 *
 * Location is only for the map: the pin it drops is this connection's rough
 * city, looked up from the same public address. Absent is fine; the verdict
 * does not depend on it.
 */
route('POST', /^\/api\/node\/public-check$/, async (req, res) => {
    const cfg = loadNodeConfig();
    const port = ports(cfg).p2p;
    // Off / local / public, never false: P2P cannot be off, so Boolean() always said published.
    // Only 'public' publishes it where the router can forward to it.
    const exposed = cfg.expose.p2p === 'public';

    const ip = await network.publicIp();
    if (!ip) return fail(res, 502, 'Could not work out this connection\'s public address.');

    const [probe, geo, snapshot] = await Promise.all([
        portcheck.probeTcp(ip, port).catch((err) => ({ open: null, detail: err.message, link: null })),
        geoip.locate(ip),
        nodeSnapshot().catch(() => null),
    ]);

    const peers = Array.isArray(snapshot?.peers?.peerInfo) ? snapshot.peers.peerInfo : [];
    const inbound = peers.filter((p) => p.isOutbound === false).length;

    sendJson(res, 200, {
        ip,
        port,
        exposed,
        probe,
        peers: { total: peers.length, inbound, outbound: peers.length - inbound },
        geo,
        // Reachable if the world connected, or -- prober aside -- if a peer has
        // already dialled in. Either one is proof the P2P port is open.
        public: probe.open === true || inbound > 0,
    });
});

// ------------------------------------------------------------------- server --

/**
 * One bad request must never take down the process holding the Docker socket (KQS-012): the
 * listener is async, so anything thrown outside the route's own try became an unhandled
 * rejection, and Node exits on those -- aborting every running job and resetting the login
 * throttle. Everything is answered here instead.
 */
const server = http.createServer(async (req, res) => {
    try {
        await handleRequest(req, res);
    } catch (err) {
        log('request failed', req.url, err);
        if (!res.headersSent) fail(res, 400, 'Bad request');
        else res.destroy();
    }
});

// Last line of defence: log, never exit.
process.on('unhandledRejection', (err) => log('unhandled rejection', err));

/** The host's name as Docker reports it; set at boot. */
let machineName = '';

// Names no public DNS answers for, so no web page can point one at this machine.
// A Tailscale name (.ts.net) resolves only inside its own tailnet, so it counts the same.
// Routers' own suffixes too (audit X8): .localdomain, .router and .intranet are not in the
// public root, and ICANN withheld .corp and .home for good. Not .fritz.box: .box is a public
// top-level domain and fritz.box is registered there, so a page could point a name under it
// at this machine. PANEL_HOSTS takes such a name, as the 421 says.
const LOCAL_NAME = /(^|\.)(local|lan|home|internal|home\.arpa|localhost|localdomain|router|intranet|corp|ts\.net)$/;

/** Names the owner added in .env (PANEL_HOSTS, comma or space separated): a DDNS name, say. */
const extraHosts = () =>
    String(readEnvFile().PANEL_HOSTS || '')
        .toLowerCase()
        .split(/[\s,]+/)
        .filter(Boolean);

/**
 * Whether the Host a request was sent to is one this panel answers to (audit N7). A web page
 * that points its own name at 127.0.0.1 (DNS rebinding) reaches the panel as same-origin, with
 * its name in Host, and could then guess passwords on the owner's own throttle. So only:
 *   - an address, which no DNS change can make: localhost, this machine's IPs, the LAN by IP;
 *   - a name that public DNS never serves: one with no dot, or .local, .lan and the like;
 *   - this host's own name, and the names published through the tunnel, which nginx passes on;
 *   - any the owner lists in PANEL_HOSTS in .env, read live so no restart is needed.
 */
function hostAllowed(raw) {
    // Browsers always send one; a request without it is no web page.
    if (!raw) return true;
    const name = String(raw)
        .trim()
        .toLowerCase()
        .replace(/:\d+$/, '')
        .replace(/^\[|\]$/g, '')
        .replace(/\.$/, '');
    if (net.isIP(name) || !name.includes('.') || LOCAL_NAME.test(name)) return true;
    if (machineName && name === machineName) return true;
    return domainNames().includes(name) || loadProxies().some((p) => p.domain === name) || extraHosts().includes(name);
}

async function handleRequest(req, res) {
    let url;
    try {
        url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
        return fail(res, 400, 'Bad request');
    }

    if (url.pathname !== '/healthz' && !hostAllowed(req.headers.host)) {
        const port = Number(readEnvFile().GUI_PORT) || 8080;
        return fail(
            res,
            421,
            `This panel does not answer to that name. Open it at http://localhost:${port} on this machine, or by this machine's address. ` +
                'To use this name too, add it to PANEL_HOSTS in the .env file in the install folder.',
        );
    }

    // Same-origin guard for state changes, ahead of everything (the KaChat mounts included,
    // which strip Origin before the indexer could check it). SameSite=Strict still lets a
    // same-site page send the cookie: another port on this host, or a sibling name on the
    // domain the panel is published on. Origin and Sec-Fetch-Site tell those apart.
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        const origin = req.headers.origin;
        let sameHost = true;
        if (origin) {
            try {
                sameHost = new URL(origin).host === req.headers.host;
            } catch {
                sameHost = false;
            }
        }
        const site = req.headers['sec-fetch-site'];
        if (!sameHost || (site && site !== 'same-origin' && site !== 'none')) {
            return fail(res, 403, 'Cross-origin request refused.');
        }
    }

    // The embedded KaChat dashboard. Behind the same auth as everything else,
    // since it can delete indexed content.
    if (url.pathname === kachatProxy.MOUNT || url.pathname.startsWith(`${kachatProxy.MOUNT}/`)) {
        if (authRequired() && !isAuthenticated(req)) return fail(res, 401, 'Not signed in.');
        return kachatProxy.handle(req, res, url);
    }
    // The testnet-10 indexer's admin API (the Testnet view's Indexer tab).
    if (url.pathname === kachatProxy.TESTNET_MOUNT || url.pathname.startsWith(`${kachatProxy.TESTNET_MOUNT}/`)) {
        if (authRequired() && !isAuthenticated(req)) return fail(res, 401, 'Not signed in.');
        return kachatProxy.handleTestnet(req, res, url);
    }

    const isApi = url.pathname.startsWith('/api/') || url.pathname === '/healthz';

    if (!isApi) return serveStatic(req, res, url.pathname);

    const match = routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
    if (!match) return fail(res, 404, 'Not found');

    // Every route needs a session (KQS-001); with no password set yet there are
    // none, so only the auth: false routes (session, login, first password) answer.
    if (match.auth && authRequired() && !isAuthenticated(req)) {
        return fail(res, 401, 'Not signed in.');
    }

    // Nothing changes while a sidecar replaces this panel (audit #10), refused here before a
    // route saves a setting it then cannot apply. Sign-in and Cancel still work.
    if (replacing && match.auth && !['GET', 'HEAD'].includes(req.method) && !/^\/api\/jobs\/[a-z0-9-]+\/cancel$/.test(url.pathname)) {
        return fail(res, 409, replacingMessage());
    }

    try {
        // An Update or Rebuild button asks for its job to go to the Update Queue
        // (and names it the way the button does).
        let title = null;
        try {
            title = decodeURIComponent(String(req.headers['x-kqs-queue-title'] || '')).slice(0, 120) || null;
        } catch {
            title = null;
        }
        const asked = { queued: req.headers['x-kqs-queue'] === '1', title, noCancel: req.headers['x-kqs-no-cancel'] === '1' };
        await requestContext.run(asked, () => match.handler(req, res, match.pattern.exec(url.pathname), url));
    } catch (err) {
        log('request failed', url.pathname, err);
        // A refusal thrown from inside a route (startJob while the panel is being replaced)
        // carries its own status.
        if (!res.headersSent) fail(res, err.httpStatus ?? 500, err.message || 'Internal error');
    }
}

// -------------------------------------------------------------------- boot ---

/**
 * The ports model used to be two booleans per port -- a listener switch and a
 * publish switch -- plus one shared publish address. It is now a single level
 * per port: off / local / public, with the address folded in and the listener
 * derived from what needs it. Convert an old config the first time it is seen so
 * nothing about how the node was reachable changes underneath it:
 *   - a published port keeps its address: the old shared 0.0.0.0 becomes public,
 *     anything else (loopback) becomes local;
 *   - an unpublished port becomes off (its listener, if a sibling needs it, is
 *     handled by the derivation, not by a stored flag);
 *   - P2P and wRPC-JSON cannot be off, so an unpublished one settles at local.
 * The old `services` and `bindAddress` keys are dropped once converted.
 */
function migrateExposeModel(cfg) {
    try {
        const raw = JSON.parse(fs.readFileSync(NODE_CONFIG_FILE, 'utf8'));
        const ex = raw?.expose;
        if (!ex) return;
        const KEYS = ['p2p', 'grpc', 'borsh', 'json'];
        const isOld = 'bindAddress' in ex || KEYS.some((k) => typeof ex[k] === 'boolean');
        if (!isOld) return;

        const oldBind = typeof ex.bindAddress === 'string' ? ex.bindAddress : '127.0.0.1';
        const pinned = new Set(['p2p', 'json']);
        for (const key of KEYS) {
            const published = ex[key] === true;
            let out = published ? (oldBind === '127.0.0.1' ? 'local' : 'public') : 'off';
            if (pinned.has(key) && out === 'off') out = 'local';
            cfg.expose[key] = out;
        }
        delete cfg.expose.bindAddress;
        delete cfg.services;
        saveNodeConfig(cfg);
        log('ports: migrated to the off / local / public model');
    } catch (err) {
        log(`could not migrate the ports model: ${err.message}`);
    }
}

/**
 * Publishing used to mean a free DuckDNS name kept pointed at the house, ports
 * 80 and 443 forwarded on the router, and a Let's Encrypt certificate. Now it
 * is a Cloudflare Tunnel on a domain you own, and nothing else (lib/cloudflare.js).
 * Run once, on the first start of this version:
 *
 *  - A name that was on the tunnel as a copy of another domain ("serves the same
 *    as kachat.duckdns.org") becomes a name of its own, with those services on it.
 *  - Every DuckDNS name goes, with the services on it. Nothing can reach one any
 *    more: the proxy no longer listens on 80 or 443.
 *  - A name of your own that was served over 80/443 stays on the list, waiting
 *    to be put on the tunnel when the Cloudflare account is connected.
 *  - The DuckDNS token and the port settings are dropped from manager.json:
 *    they can hold a token for a feature that no longer exists.
 *
 * Certificates and old configuration stay on disk under proxy/. Recreating the
 * proxy so it lets go of 80 and 443 happens once the stack is up (closeOldPorts).
 */
function migrateToTunnel() {
    const mgr = loadManagerConfig();
    if (mgr.publishing === 'tunnel') return;

    let proxies = loadProxies();
    let domains = loadDomains();

    const tunnelCfg = cloudflare.loadConfig();
    for (const h of tunnelCfg.hostnames ?? []) {
        if (!domains.some((d) => d.domain === h.hostname)) {
            // Made in the dashboard: its route and DNS record already send it into the tunnel.
            domains.push({ id: nginx.newId(), domain: h.hostname, tunnel: 'on', addedAt: h.addedAt ?? new Date().toISOString() });
        }
        if (!proxies.some((p) => p.domain === h.hostname)) {
            for (const p of proxies.filter((x) => x.domain === h.serves)) proxies.push({ ...structuredClone(p), id: nginx.newId(), domain: h.hostname });
        }
        log(`publishing: ${h.hostname} now has the services of ${h.serves} on it`);
    }
    if (tunnelCfg.hostnames) {
        delete tunnelCfg.hostnames;
        writeJson(cloudflare.CONFIG_FILE, tunnelCfg, { mode: 0o600 });
    }

    const duck = (name) => /(^|\.)duckdns\.org$/i.test(String(name ?? ''));
    for (const d of domains.filter((x) => duck(x.domain))) log(`publishing: removed ${d.domain} (DuckDNS)`);
    domains = domains.filter((d) => !duck(d.domain)).map(({ ssl, ...d }) => ({ ...d, tunnel: d.tunnel ?? 'pending' }));
    // A host whose htpasswd file nginx.writeAll will now remove, for a name that is gone.
    proxies = proxies.filter((p) => !duck(p.domain)).map(({ ssl, ...p }) => p);

    saveDomains(domains);
    saveProxies(proxies);

    delete mgr.duckdns;
    if (mgr.proxy) mgr.proxy = { enabled: mgr.proxy.enabled ?? null };
    mgr.publishing = 'tunnel';
    saveManagerConfig(mgr);
    const env = readEnvFile();
    if (env.HTTP_PORT !== undefined || env.HTTPS_PORT !== undefined) updateEnvFile({ HTTP_PORT: '', HTTPS_PORT: '' });
    log('publishing: Cloudflare Tunnel only (DuckDNS, ports 80/443 and Let\'s Encrypt are gone)');
}

/**
 * K Nextcloud is gone from the panel. A name it was published on would now render as a
 * host with no upstream, so that host goes (its domain stays, for whatever is put on it
 * next). Its apps settings entry needs nothing: loadAppsConfig reads only the apps it
 * knows. Its containers, images and kept data are lib/nextcloud-cleanup.js.
 */
function forgetNextcloudSettings() {
    const proxies = loadProxies();
    const kept = proxies.filter((p) => p.target?.kind !== 'nextcloud');
    if (kept.length !== proxies.length) {
        saveProxies(kept);
        const names = proxies.filter((p) => !kept.includes(p)).map((p) => `${p.domain}${p.path && p.path !== '/' ? p.path : ''}`);
        log(`nextcloud: K Nextcloud is no longer part of the panel, so ${names.join(', ')} no longer points at it. The domain stays under Tunnel & domains.`);
    }
}

/**
 * Hosts saved before validateProxy refused them, brought in line at every start.
 *
 * - A gRPC host with a password ticked: renderGrpcDomain never asks for one, so it was
 *   always open, and the "password" tag on the page said otherwise. The tick goes.
 * - The panel on a name that serves something else: that service shares the panel's
 *   origin and can call /api with its cookie. The panel comes off that name; it stays
 *   reachable on this machine, and can be given a name of its own again.
 */
function enforceOwnNames() {
    const proxies = loadProxies();
    let changed = false;
    for (const p of proxies) {
        if (p.target?.kind === 'grpc' && p.auth?.enabled) {
            delete p.auth;
            changed = true;
            log(`publishing: ${p.domain} (gRPC) was never password protected, gRPC apps cannot send one. The password setting is removed; use an IP allowlist to limit who connects.`);
        }
    }
    const shared = proxies.filter((p) => p.target?.kind === 'manager' && proxies.some((o) => o !== p && o.domain === p.domain));
    for (const p of shared) log(`publishing: this panel is taken off ${p.domain}, which also serves something else and so could act as the panel. Give the panel a name of its own.`);
    if (shared.length || changed) saveProxies(proxies.filter((p) => !shared.includes(p)));
    // Said on the page too (GET /api/publish, panel.movedOff): someone who opened the panel
    // by that name only finds it stopped answering. Kept until the panel has a name again.
    if (shared.length) {
        const mgr = loadManagerConfig();
        mgr.panelMovedOff = { domains: [...new Set(shared.map((p) => p.domain))], at: new Date().toISOString() };
        saveManagerConfig(mgr);
    }
}

/**
 * The proxy container of an older version still holds ports 80 and 443: a
 * published port is fixed when a container is created, and the compose file no
 * longer asks for them. Recreated once, here, so the ports close. Its configs
 * have already been rewritten for the tunnel listener, so it comes back serving.
 */
async function closeOldPorts() {
    const published = await dockerctl.publishedPorts(dockerctl.PROXY_CONTAINER).catch(() => []);
    if (!published.length) return;
    // The stack's compose file is what a recreate reads. One from before this version still
    // publishes 80 and 443, and recreating from it would change nothing, on every start.
    if (/HTTPS?_PORT/.test(fs.readFileSync(COMPOSE_FILE, 'utf8'))) {
        log('publishing: the stack\'s docker-compose.yml still publishes 80 and 443; the proxy keeps them until it is updated');
        return;
    }
    startJob('Close ports 80 and 443 (the tunnel replaces them)', async (onLine) => {
        onLine('This version publishes only through the Cloudflare Tunnel, so the reverse proxy no longer needs ports 80 and 443.');
        await dockerctl.compose(['up', '-d', '--no-deps', '--force-recreate', ...lifecycle.UNITS.proxy.services], {
            onLine,
            profile: 'proxy',
            timeoutMs: 5 * 60_000,
        });
        onLine('Done. You can remove the 80 and 443 forwarding rules from your router.');
    });
}

/**
 * The jobs every start owes: kaspad's arguments put right, and the old proxy ports closed.
 * Held while the sidecar that started this panel is finishing, since it can still replace it
 * and would cut them off half way, and run once it is done (doneReplacing). Skipped instead,
 * they waited for the next start, which after every panel update skipped them again (audit #3).
 */
let bootJobsOwed = false;
async function runBootJobs() {
    if (replacing) {
        if (!bootJobsOwed) log(`the start-up jobs wait until ${replacing.what.toLowerCase()} is done`);
        bootJobsOwed = true;
        return;
    }
    bootJobsOwed = false;
    // Self-heal the first-boot race. kaspad and this container start together,
    // and kaspad reads its arguments file the instant it boots -- so on a fresh
    // install it can start before the file exists and come up on kaspad's own
    // defaults: gRPC on loopback and no wRPC at all, which this panel cannot
    // talk to at all.
    //
    // The check is against a hash recorded when the container was last created,
    // not the file's timestamp: bootstrap rewrites that file on every start, so
    // a timestamp comparison would recreate the node every time the manager
    // restarted.
    try {
        const state = await dockerctl.containerState(dockerctl.KASPAD_CONTAINER);
        if (state.running && argsDrifted()) {
            log('kaspad is running with different arguments than configured - recreating it');
            const cfg = loadNodeConfig();
            startJob('Apply kaspad arguments', (onLine) => applyNodeConfig(cfg, onLine));
        }
    } catch (err) {
        log(`could not compare kaspad against its arguments: ${err.message}`);
    }
    if (proxyEnabled()) await closeOldPorts().catch((e) => log('could not close the old proxy ports:', e.message));
    await moveOldTestnet14Containers().catch((e) => log(`testnet: the old Testnet 14 containers were not moved: ${e.message}`));
}

/**
 * An older version ran one testnet node, on Testnet 10 or Testnet 14, under Testnet 10's names
 * (kaspad-testnet, and its miners cpuminer-testnet and bridge-testnet). Each chain has its own
 * now. Its settings were moved at start (migrateSingleTestnetNode); this moves the containers:
 * one that runs Testnet 14 (a -tn14 image, or the CPU miner's Testnet 14 flag) is removed and
 * created again as Testnet 14's (kaspad-testnet14, cpuminer-testnet14, bridge-testnet14), and
 * started if it was running. The chain data stays where it is: both nodes mount the one volume.
 */
async function moveOldTestnet14Containers() {
    const s10 = testnetSpec('testnet-10');
    const s14 = testnetSpec('testnet-14');
    const isTn14Image = (st) => updater.releaseChain(String(st.image ?? '').split(':').pop()) === 'testnet-14';
    const moves = [];
    const node = await dockerctl.containerState(s10.container);
    if (node.exists && isTn14Image(node)) moves.push({ from: s10.nodeUnit, to: s14.nodeUnit, running: node.running });
    const bridgeState = await dockerctl.containerState(s10.bridge.container);
    if (bridgeState.exists && isTn14Image(bridgeState)) moves.push({ from: s10.bridge.unit, to: s14.bridge.unit, running: bridgeState.running });
    const cpu = await dockerctl.containerState(s10.cpu.container);
    if (cpu.exists) {
        const args = await dockerctl
            .docker(['inspect', '--format', '{{join .Args " "}}', s10.cpu.container], { timeoutMs: 30_000 })
            .then((r) => r.stdout)
            .catch(() => '');
        if (/--mine-when-not-synced/.test(args)) moves.push({ from: s10.cpu.unit, to: s14.cpu.unit, running: cpu.running });
    }
    if (!moves.length) return;
    startJob('Give Testnet 14 its own node and miners', async (onLine) => {
        onLine('Testnet 10 and Testnet 14 now run side by side, each on a node of its own. The testnet node here ran Testnet 14, so it becomes the Testnet 14 node.');
        for (const m of moves) {
            const from = lifecycle.unitFor(m.from);
            const to = lifecycle.unitFor(m.to);
            if ((await dockerctl.containerState(to.primary)).exists) {
                onLine(`${to.label} is already installed; ${from.label} is left as it is.`);
                continue;
            }
            onLine(`Moving ${from.label} to ${to.label}.`);
            await dockerctl.compose(['rm', '-sf', ...from.services], { onLine, profile: from.profile, timeoutMs: 10 * 60_000 });
            await to.prepare?.(onLine);
            // Its image is already here (the old container ran it): create, never rebuild.
            await dockerctl
                .compose(['create', '--no-build', ...to.services], { onLine, profile: to.profile, timeoutMs: 20 * 60_000 })
                .catch(() => dockerctl.compose(['create', ...to.services], { onLine, profile: to.profile, timeoutMs: 120 * 60_000 }));
            if (m.running) await lifecycle.setRunning(m.to, true, onLine);
        }
        onLine('Done. Pick Testnet 14 under the Testnet view to see it; Testnet 10 can be installed beside it.');
    });
}

/**
 * The settings half of moveOldTestnet14Containers, at start before any file is written from
 * them: a testnet node set to Testnet 14 gives its settings, version pin and CPU miner settings
 * to the Testnet 14 node, and Testnet 10's are put back on Testnet 10. The old Testnet 14 miner
 * override (conf/mining-testnet.yml) goes either way.
 */
function migrateSingleTestnetNode() {
    if (cpuminer.removeOldChainOverride()) log('testnet: removed the old Testnet 14 miner override (mining-testnet.yml)');
    const s10 = testnetSpec('testnet-10');
    const s14 = testnetSpec('testnet-14');
    let raw = null;
    try {
        raw = JSON.parse(fs.readFileSync(s10.configFile, 'utf8'));
    } catch {
        return;
    }
    if (raw?.network !== 'testnet-14') return;
    if (!fs.existsSync(s14.configFile)) saveTestnetNodeConfig({ ...raw, network: 'testnet-14' });
    saveTestnetNodeConfig({ ...raw, network: 'testnet-10' });
    const env = readEnvFile();
    const pin = String(env.KASPAD_TESTNET_VERSION || '').trim();
    if (pin && updater.releaseFits(pin, 'testnet-14')) {
        updateEnvFile({ KASPAD_TESTNET14_VERSION: env.KASPAD_TESTNET14_VERSION || pin, KASPAD_TESTNET_VERSION: '' });
    }
    if (!fs.existsSync(s14.cpu.configFile) && fs.existsSync(s10.cpu.configFile)) {
        const cfg = cpuminer.loadConfig('testnet-10');
        if (cfg.address) cpuminer.saveConfig(cfg, 'testnet-14');
    }
    for (const chain of ['testnet-10', 'testnet-14']) {
        const cfg = loadTestnetNodeConfig(chain);
        writeTestnetArgsFile(cfg);
        renderTestnetPortsOverride(cfg);
    }
    log('testnet: the testnet node was on Testnet 14; its settings are now the Testnet 14 node\'s, and Testnet 10 has its own');
}

async function bootstrap() {
    ensureDirs();
    protectManagerConfig();
    // KaChat Bot runs unprivileged (BOT-008): hand it its bots file once at start. A bots file
    // that can't be read (nor its .bak) is said, not fatal: the panel has to come up to fix it.
    try {
        bots.readBots();
    } catch (err) {
        log(`The bots file can't be read: ${err.message}`);
    }

    if (!fs.existsSync(NODE_CONFIG_FILE)) saveNodeConfig(structuredClone(DEFAULT_NODE_CONFIG));
    if (!fs.existsSync(PROXIES_FILE)) saveProxies([]);
    // A domain used to exist only as a field on a proxy host. The services
    // screen needs domains as things in their own right, so an install that
    // predates the split gets its list built from the hosts it already has.
    if (!fs.existsSync(DOMAINS_FILE)) {
        const seeded = [];
        for (const proxy of loadProxies()) {
            if (seeded.some((d) => d.domain === proxy.domain)) continue;
            seeded.push({ id: nginx.newId(), domain: proxy.domain, tunnel: 'pending', addedAt: new Date().toISOString() });
        }
        saveDomains(seeded);
        if (seeded.length) log(`domains: adopted ${seeded.length} from existing proxy hosts`);
    }

    migrateToTunnel();
    enforceOwnNames();
    forgetNextcloudSettings();

    const cfg = loadNodeConfig();
    migrateExposeModel(cfg);
    migrateSingleTestnetNode();
    writeArgsFile(cfg, nodeSiblings());
    renderPortsOverride(cfg);
    nginx.writeAll(loadProxies(), cfg, renderOptions());
    // A panel update can change what the vhosts say (e.g. X-Real-IP, IDX-021): apply it now
    // rather than at the next proxy change.
    if ((await dockerctl.containerState(dockerctl.PROXY_CONTAINER).catch(() => null))?.running) {
        await nginx.reload().catch((e) => log('proxy reload at boot failed:', e.message));
    }
    await applySharedClientLimits();
    bridge.writeBridgeFiles(bridge.loadBridgeConfig(), cfg);

    const appsCfg = apps.loadAppsConfig();
    await apps.ensureSecrets(log);
    bot.ensureEnvFile();
    bots.ensureBotsFile();
    apps.writeAppsEnv(appsCfg);
    apps.renderAppsPortsOverride(appsCfg);

    rpc.setUrl(`ws://${KASPAD_SERVICE}:${ports(cfg).json}`);

    log(`stack dir      : ${CONF_DIR}`);
    log(`kaspad version : ${readEnvFile().KASPAD_VERSION || 'unset'}`);
    log(`network        : ${cfg.network} (${JSON.stringify(ports(cfg))})`);
    if (passwordUnusable()) {
        log('auth           : the stored password hash is unusable and no password will be accepted.');
        log('                 It was truncated by docker compose reading a $ in .env, which is fixed now.');
        log(`                 Clear ADMIN_PASSWORD_HASH in ${STACK_HOST}/.env, recreate this container, and set a new one.`);
    }
    log(
        authConfigured()
            ? 'auth           : password required'
            : 'auth           : no password yet; the panel serves only its set-password screen',
    );

    // Booted by a panel update or restart whose sidecar is still finishing (an update waits for
    // this panel to answer, and rolls back to the old one if it never does): until it is done,
    // this panel can still be replaced, so it holds off as the one that started it did. Asked
    // before any job below starts: one started first would be cut off half way.
    const sidecar = await selfservice.runningSidecar().catch(() => null);
    if (sidecar) markReplacing(selfservice.SIDECARS[sidecar], sidecar, { booted: true });

    // Decide the proxy's state once, for installs that predate it being
    // optional: if it is already running or there are hosts configured, it was
    // wanted. Otherwise it stays off until a name is published.
    const mgr = loadManagerConfig();
    if (mgr.proxy.enabled === null) {
        const proxyState = await dockerctl.containerState(dockerctl.PROXY_CONTAINER);
        mgr.proxy.enabled = proxyState.running || loadProxies().length > 0;
        saveManagerConfig(mgr);
        log(`reverse proxy: ${mgr.proxy.enabled ? 'on (already in use)' : 'off (nothing configured)'}`);
    }

    await runBootJobs();
    // A tunnel gRPC change that failed last time (or was saved with the proxy off) is retried
    // at every start (audit #12). In the background: it may call Cloudflare and restart the connector.
    if (mgr.proxy.enabled) cloudflare.syncGrpc(log).catch((e) => log(`The tunnel route for gRPC was not updated: ${e.message}`));
    syncProgress.start(log);
    for (const node of Object.values(testnetNodes)) node.sync.start(log);
    scheduleExternalIpWatch(log);
    backup.scheduleBackup(log, { deferWhile: () => jobs.busy || Boolean(replacing) });
    startHashrateWatch();
    startLowBalanceWatch();
    startMiningStatsPersist();
    startPanelUpdateCheck();
    // K Nextcloud is gone too: its containers and images go, its data volumes stay (lib/nextcloud-cleanup.js).
    removeNextcloudLeftovers(log).catch((e) => log(`K Nextcloud's leftovers were not removed: ${e.message}`));
    // The NFC Card tab is gone; what its helper left on an older install goes (lib/nfc-cleanup.js).
    removeNfcLeftovers(log).catch((e) => log(`the NFC helper's leftovers were not removed: ${e.message}`));
    // A KasSigner rebuild cut off by a restart (an update, say) leaves its builder and tens of
    // GB of cache behind; nothing else would ever remove them.
    kassigner.removeLeftoverBuilder().catch(() => {});

    // Custom targets whose name now points somewhere they may not (audit X2).
    recheckCustomTargets().catch((e) => log(`publishing: custom targets were not checked: ${e.message}`));
    setInterval(() => recheckCustomTargets().catch(() => {}), CUSTOM_RECHECK_MS).unref?.();

    // The names paths follow whether each Usernames server is really running (KQS-013).
    reconcileNamesRoutes().catch((e) => log('names route', e));
    setInterval(() => reconcileNamesRoutes().catch(() => {}), 60_000).unref?.();
    // .kachat offer refund keeper: every 6 h per network with a running names server.
    refundKeeper.start({ alert: (text) => botSendMessage(text), log });

}

bootstrap()
    .then(() => {
        server.listen(PORT, '0.0.0.0', () => log(`Kaspa Node Control listening on :${PORT}`));
    })
    .catch((err) => {
        console.error('failed to start', err);
        process.exit(1);
    });

for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
        log(`received ${signal}, shutting down`);
        rpc.close();
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 3000).unref();
    });
}
