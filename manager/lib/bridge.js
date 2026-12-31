import fs from 'node:fs';
import path from 'node:path';
import { BRIDGE_MOUNT_DIR, CONF_DIR } from './paths.js';
import { ports } from './kaspad-args.js';
import { readJson, writeJson, loadTestnetNodeConfig, readEnvFile, writeFileAtomic } from './store.js';
import { allTestnets, testnetSpec } from './testnets.js';
import { reservedHostPorts, loadAppsConfig } from './apps.js';

export const BRIDGE_CONFIG_FILE = path.join(CONF_DIR, 'bridge.yaml');
export const BRIDGE_PORTS_OVERRIDE = path.join(CONF_DIR, 'bridge-ports.yml');
export const MINING_STATE_FILE = path.join(CONF_DIR, 'mining.json');
// Testnet mining runs beside mainnet, one bridge per testnet chain: its own config + published
// ports, pointed at that chain's node. Stratum ports are offset (+100 Testnet 10, +200 Testnet 14,
// lib/testnets.js) so no two bridges collide, and each publishes its dashboard at 3030 + offset.
export const BRIDGE_TESTNET_CONFIG_FILE = testnetSpec('testnet-10').bridge.configFile;
export const BRIDGE_TESTNET_PORTS_OVERRIDE = testnetSpec('testnet-10').bridge.portsFile;
const TESTNET_OFFSETS = allTestnets().map((t) => ({ offset: t.bridge.stratumOffset, label: `${t.label} mining` }));
const MAX_OFFSET = Math.max(...TESTNET_OFFSETS.map((o) => o.offset));

// Reached over the internal docker network, so it needs no published port.
// Overridable so the stats plumbing can be exercised without a live bridge.
export const DASHBOARD_PORT = 3030;
const STATS_URL = process.env.BRIDGE_STATS_URL || `http://bridge:${DASHBOARD_PORT}/api/stats`;

export const DEFAULT_BRIDGE_CONFIG = {
    enabled: false,
    // One listener is the common case. Each entry gets its own stratum port and
    // its own starting difficulty, which is how you separate an S19-class ASIC
    // from a small home miner.
    instances: [{ stratumPort: 5555, minShareDiff: 2048, publish: true }],
    varDiff: true,
    sharesPerMin: 30,
    varDiffStats: true,
    pow2Clamp: true,
    extranonceSize: 2,
    blockWaitTimeMs: 1000,
    coinbaseTagSuffix: '',
    logToFile: false,
    // The bridge's own dashboard. Off by default: the Mining tab already shows
    // these numbers, and this would be a second unauthenticated web port.
    publishDashboard: false,
};

export const loadBridgeConfig = () => readJson(MINING_STATE_FILE, DEFAULT_BRIDGE_CONFIG);
export const saveBridgeConfig = (cfg) => writeJson(MINING_STATE_FILE, cfg);

// -------------------------------------------------------------- validation --

/**
 * Host ports the rest of the stack publishes, which a stratum listener (published on
 * 0.0.0.0) would collide with: docker refuses the second binding, and the bridge, or
 * whatever started after it, does not come up. The panel's own port is the one compose
 * publishes (GUI_PORT), and KaChat Desktop's is the one its settings chose.
 */
function stackHostPorts() {
    const taken = reservedHostPorts();
    // The stratum default is in there for the other apps' benefit, not against the bridge itself.
    for (const [port, what] of taken) if (/stratum/.test(what)) taken.delete(port);
    const gui = Number(readEnvFile().GUI_PORT || process.env.GUI_PORT || 8080);
    if (Number.isInteger(gui)) taken.set(gui, 'this control panel');
    try {
        const desktop = loadAppsConfig().desktop;
        if (desktop?.enabled && Number.isInteger(desktop.hostPort)) taken.set(desktop.hostPort, 'K-Desktop');
    } catch {
        /* no apps config yet: nothing of theirs is published */
    }
    return taken;
}

export function validateBridgeConfig(input) {
    const errors = [];
    const cfg = structuredClone(DEFAULT_BRIDGE_CONFIG);

    cfg.enabled = Boolean(input.enabled);
    cfg.varDiff = Boolean(input.varDiff);
    cfg.varDiffStats = Boolean(input.varDiffStats);
    cfg.pow2Clamp = Boolean(input.pow2Clamp);
    cfg.logToFile = Boolean(input.logToFile);
    cfg.publishDashboard = Boolean(input.publishDashboard);

    const int = (name, value, min, max, fallback) => {
        if (value === null || value === undefined || `${value}`.trim() === '') return fallback;
        const n = Number(value);
        if (!Number.isInteger(n) || n < min || n > max) {
            errors.push(`${name} must be a whole number between ${min} and ${max}.`);
            return fallback;
        }
        return n;
    };

    cfg.sharesPerMin = int('Target shares per minute', input.sharesPerMin, 1, 600, 30);
    cfg.extranonceSize = int('Extranonce size', input.extranonceSize, 0, 3, 2);
    cfg.blockWaitTimeMs = int('Block wait time', input.blockWaitTimeMs, 10, 60_000, 1000);

    const suffix = String(input.coinbaseTagSuffix ?? '').trim();
    // Ends up in the coinbase of blocks you find, and in a YAML scalar.
    if (suffix && !/^[A-Za-z0-9 ._-]{1,32}$/.test(suffix)) {
        errors.push('Coinbase tag suffix may only contain letters, digits, spaces and . _ -');
    }
    cfg.coinbaseTagSuffix = suffix;

    const rawInstances = Array.isArray(input.instances) ? input.instances : [];
    if (!rawInstances.length) errors.push('Add at least one stratum port.');
    if (rawInstances.length > 8) errors.push('At most 8 stratum ports are supported.');

    const seenPorts = new Set();
    const stackPorts = stackHostPorts();
    cfg.instances = rawInstances.slice(0, 8).map((raw, index) => {
        const label = `Stratum port #${index + 1}`;
        // Testnet mining listens on the same ports + 100 (Testnet 10) and + 200 (Testnet 14), so they have to fit too.
        const port = int(label, raw?.stratumPort, 1024, 65535 - MAX_OFFSET, 5555);
        if (seenPorts.has(port)) errors.push(`Port ${port} is listed more than once.`);
        seenPorts.add(port);

        // The bridge serves its dashboard on 3030 and a Prometheus endpoint per
        // instance from 2114 up; a stratum listener on those would collide.
        if (port === DASHBOARD_PORT) errors.push(`Port ${port} is used by the bridge dashboard.`);
        if (port >= 2114 && port <= 2114 + 8) errors.push(`Port ${port} is reserved for the bridge's metrics endpoints.`);
        for (const { offset, label: what } of TESTNET_OFFSETS) {
            // Where that testnet bridge publishes its dashboard on the host (writeTestnetBridgeFiles).
            if (port === DASHBOARD_PORT + offset) errors.push(`Port ${port} is where the ${what} dashboard is published. Pick another.`);
            if (port + offset === DASHBOARD_PORT) errors.push(`Port ${port} would put ${what} on ${DASHBOARD_PORT}, the bridge's dashboard.`);
            for (const other of TESTNET_OFFSETS) {
                if (port + offset === DASHBOARD_PORT + other.offset) {
                    errors.push(`Port ${port} would put ${what} on ${port + offset}, where the ${other.label} dashboard is published.`);
                }
            }
        }
        if (stackPorts.has(port)) errors.push(`Port ${port} is already used by ${stackPorts.get(port)}. Pick another.`);
        else {
            for (const { offset, label: what } of TESTNET_OFFSETS) {
                if (!stackPorts.has(port + offset)) continue;
                errors.push(`Port ${port} would put ${what} on ${port + offset}, which ${stackPorts.get(port + offset)} already uses. Pick another.`);
                break;
            }
        }

        const diff = int(`${label} starting difficulty`, raw?.minShareDiff, 1, 1_000_000_000, 2048);
        return { stratumPort: port, minShareDiff: diff, publish: raw?.publish !== false };
    });
    for (const port of seenPorts) {
        for (const { offset, label: what } of TESTNET_OFFSETS) {
            if (seenPorts.has(port + offset)) {
                errors.push(`Ports ${port} and ${port + offset} clash: ${what} uses each port + ${offset}.`);
            }
        }
    }

    return { cfg, errors };
}

/**
 * Reasons mining cannot start right now. The node's gRPC listener used to be one
 * -- the user had to switch it on first -- but it now comes on automatically
 * whenever mining is enabled (the listener follows what needs it), so there is
 * nothing here to block on. Kept as a function so callers stay unchanged and a
 * future prerequisite has a home.
 */
export function miningBlockers(_bridgeCfg, _nodeCfg) {
    return [];
}

// --------------------------------------------------------------- rendering --

// Hand-rolled so the manager keeps its zero-dependency rule. Safe because every
// value below is either a validated integer, a boolean, or a string already
// constrained to [A-Za-z0-9 ._-] -- none of which can break out of a YAML
// scalar. Do not widen those patterns without revisiting this.
export function renderBridgeYaml(bridgeCfg, nodeCfg, { nodeHost = 'kaspad', stratumOffset = 0 } = {}) {
    const p = ports(nodeCfg);
    const lines = [
        '# Generated by the Kaspa Node Control panel - edits here are overwritten.',
        '',
        `kaspad_address: "${nodeHost}:${p.grpc}"`,
        `block_wait_time: ${bridgeCfg.blockWaitTimeMs}`,
        'print_stats: true',
        `log_to_file: ${bridgeCfg.logToFile}`,
        'health_check_port: ""',
        `web_dashboard_port: ":${DASHBOARD_PORT}"`,
        `var_diff: ${bridgeCfg.varDiff}`,
        `shares_per_min: ${bridgeCfg.sharesPerMin}`,
        `var_diff_stats: ${bridgeCfg.varDiffStats}`,
        `pow2_clamp: ${bridgeCfg.pow2Clamp}`,
        `extranonce_size: ${bridgeCfg.extranonceSize}`,
        `coinbase_tag_suffix: "${bridgeCfg.coinbaseTagSuffix}"`,
        '',
        'instances:',
    ];

    bridgeCfg.instances.forEach((instance, index) => {
        lines.push(`  - stratum_port: ":${instance.stratumPort + stratumOffset}"`);
        lines.push(`    min_share_diff: ${instance.minShareDiff}`);
        lines.push(`    prom_port: ":${2114 + stratumOffset + index}"`);
        lines.push(`    log_to_file: ${bridgeCfg.logToFile}`);
    });

    return `${lines.join('\n')}\n`;
}

export function renderBridgePortsOverride(bridgeCfg) {
    const published = bridgeCfg.instances.filter((i) => i.publish).map((i) => i.stratumPort);
    const lines = [
        '# Generated by the Kaspa Node Control panel - edits here are overwritten.',
        '# Published stratum ports. Miners outside this machine connect to these.',
        'services:',
        '  bridge:',
        '    ports:',
    ];
    if (!published.length && !bridgeCfg.publishDashboard) lines.push('      []');
    for (const port of published) lines.push(`      - "0.0.0.0:${port}:${port}/tcp"`);
    if (bridgeCfg.publishDashboard) lines.push(`      - "0.0.0.0:${DASHBOARD_PORT}:${DASHBOARD_PORT}/tcp"`);

    fs.mkdirSync(CONF_DIR, { recursive: true });
    writeFileAtomic(BRIDGE_PORTS_OVERRIDE, `${lines.join('\n')}\n`);
    return published;
}

export function writeBridgeFiles(bridgeCfg, nodeCfg) {
    // Callers reach this from bootstrap, node re-config and the mining route;
    // not all of them are guaranteed to run after ensureDirs().
    fs.mkdirSync(CONF_DIR, { recursive: true });
    writeFileAtomic(BRIDGE_CONFIG_FILE, renderBridgeYaml(bridgeCfg, nodeCfg));
    mirrorBridgeFiles();
    return renderBridgePortsOverride(bridgeCfg);
}

/**
 * Copies both bridges' config files into conf/bridge/, the only part of conf/ the bridge
 * containers mount (paths.js BRIDGE_MOUNT_DIR). Both on every write, so a copy that predates
 * this is there too; mainnet's is written at every panel start. Only a changed copy is rewritten.
 */
export function mirrorBridgeFiles() {
    for (const source of [BRIDGE_CONFIG_FILE, ...allTestnets().map((t) => t.bridge.configFile)]) {
        let body;
        try {
            body = fs.readFileSync(source);
        } catch {
            continue; // not written yet
        }
        const copy = path.join(BRIDGE_MOUNT_DIR, path.basename(source));
        let current = null;
        try {
            current = fs.readFileSync(copy);
        } catch {
            /* first copy */
        }
        if (!current || !current.equals(body)) writeFileAtomic(copy, body);
    }
}

/**
 * A testnet bridge's files: bridge-testnet.yaml for bridge-testnet (Testnet 10, pointed at
 * kaspad-testnet:16210, stratum ports + 100) or bridge-testnet14.yaml for bridge-testnet14
 * (Testnet 14, kaspad-testnet14:16810, + 200), read through each container's `--config`. Same
 * miner settings as mainnet, so a host running every bridge never collides.
 */
export function writeTestnetBridgeFiles(bridgeCfg, chain = 'testnet-10') {
    const spec = testnetSpec(chain);
    const offset = spec.bridge.stratumOffset;
    fs.mkdirSync(CONF_DIR, { recursive: true });
    const nodeCfg = loadTestnetNodeConfig(spec.chain);
    writeFileAtomic(spec.bridge.configFile, renderBridgeYaml(bridgeCfg, nodeCfg, { nodeHost: spec.service, stratumOffset: offset }));
    mirrorBridgeFiles();
    const published = bridgeCfg.instances.filter((i) => i.publish).map((i) => i.stratumPort + offset);
    const lines = [
        '# Generated by the Kaspa Node Control panel - edits here are overwritten.',
        `# Published ${spec.label} stratum ports (offset +${offset} from mainnet).`,
        'services:',
        `  ${spec.bridge.service}:`,
        '    ports:',
    ];
    if (!published.length && !bridgeCfg.publishDashboard) lines.push('      []');
    for (const port of published) lines.push(`      - "0.0.0.0:${port}:${port}/tcp"`);
    if (bridgeCfg.publishDashboard) {
        lines.push(`      - "0.0.0.0:${DASHBOARD_PORT + offset}:${DASHBOARD_PORT}/tcp"`);
    }
    writeFileAtomic(spec.bridge.portsFile, `${lines.join('\n')}\n`);
    return published;
}

// ---------------------------------------------------------- connected IPs --

/**
 * Miner addresses the bridge has actually seen, scraped from its log.
 *
 * The stats API reports workers by name and wallet but never by address, and
 * connects are logged at debug level while disconnects are at info -- so this
 * is best-effort. It is used only to corroborate a LAN scan, never as the sole
 * source of truth.
 */
export async function connectedMinerIps(logs) {
    const ips = new Set();
    for (const match of String(logs || '').matchAll(/\[CONNECTION\][^\n]*?(\d+\.\d+\.\d+\.\d+)/g)) {
        ips.add(match[1]);
    }
    return [...ips];
}

/**
 * Which address each worker is mining from, learned from the handshake the
 * bridge logs once per connection:
 *
 *   [HANDSHAKE] authorized 192.168.3.88:50132 worker='KS7LITE' app='IceRiverMiner-v1.1'
 *
 * That line scrolls out of a tail after a while, so what is seen is remembered:
 * a miner connected for hours logged its address once, long ago, and the panel
 * should still be able to link to its dashboard. Merging into a kept map means a
 * single reconnect is enough to learn an address, and it is never unlearned
 * until the worker reconnects from somewhere else.
 */
const workerIps = new Map();

export function learnWorkerIps(logs) {
    for (const m of String(logs || '').matchAll(/\[HANDSHAKE\]\s+authorized\s+(\d+\.\d+\.\d+\.\d+):\d+\s+worker='([^']*)'/g)) {
        const [, ip, worker] = m;
        if (worker) workerIps.set(worker, ip);
    }
    return workerIps;
}

/** The address last seen for a worker, or null if none has been observed. */
export const workerIp = (worker) => workerIps.get(worker) ?? null;

/**
 * Blocks the node turned down, learned from the bridge log. The stats API only
 * counts the ones it accepted (totalBlocks), so a rejected block is invisible
 * without this -- and a miner that finds blocks only to have them rejected is
 * exactly the case worth surfacing. The bridge names it precisely:
 *
 *   ===== BLOCK REJECTED BY KASPA NODE: STALE ===== Hash: <hash>
 *   ===== BLOCK REJECTED BY KASPA NODE: INVALID ===== Hash: <hash>
 *
 * Kept by hash so re-reading the same tail never double-counts, and so the
 * count outlives the line scrolling past the end of the tail it was seen in.
 * STALE means it was found a beat too late; INVALID means it failed validation.
 */
const rejectedBlocks = new Map();

export function learnBlockOutcomes(logs) {
    for (const m of String(logs || '').matchAll(/BLOCK REJECTED BY KASPA NODE:\s*(\w+)\s*=+\s*Hash:\s*([0-9a-fA-F]+)/g)) {
        rejectedBlocks.set(m[2].toLowerCase(), m[1].toLowerCase());
    }
    return rejectedBlocks;
}

export const rejectedBlockCount = () => rejectedBlocks.size;

// ------------------------------------------------------------------- stats --

/**
 * Pulls the bridge's own aggregated stats. Shapes come from StatsResponse in
 * bridge/src/prom.rs. Everything is optional -- a bridge that just started has
 * no workers and no blocks, which is a normal state, not an error.
 */
// Each testnet bridge (bridge-testnet, bridge-testnet14) serves the same dashboard API on the same port.
export const TESTNET_STATS_URL = `http://bridge-testnet:${DASHBOARD_PORT}/api/stats`;
export const testnetStatsUrl = (chain) => `http://${testnetSpec(chain).bridge.service}:${DASHBOARD_PORT}/api/stats`;

export async function fetchStats(url = STATS_URL) {
    let raw;
    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) throw new Error(`bridge returned ${res.status}`);
        raw = await res.json();
    } catch (err) {
        return { reachable: false, error: err.message, summary: null, workers: [], blocks: [] };
    }

    const workers = Array.isArray(raw.workers) ? raw.workers : [];
    const blocks = Array.isArray(raw.blocks) ? raw.blocks : [];

    return {
        reachable: true,
        error: null,
        summary: {
            totalBlocks: raw.totalBlocks ?? 0,
            totalShares: raw.totalShares ?? 0,
            activeWorkers: raw.activeWorkers ?? 0,
            networkHashrate: raw.networkHashrate ?? 0,
            networkDifficulty: raw.networkDifficulty ?? 0,
            networkBlockCount: raw.networkBlockCount ?? 0,
            bridgeUptime: raw.bridgeUptime ?? null,
            // The bridge reports per-worker hashrate but no pool total; summing
            // the workers is the number an operator actually wants to see.
            poolHashrate: workers.reduce((sum, w) => sum + (Number(w.hashrate) || 0), 0),
            internalCpu: raw.internalCpu ?? null,
        },
        workers,
        blocks,
    };
}

// Where the persistent mining tally lives. conf/ is bind-mounted from the install
// dir, so it survives container recreates and computer restarts alike.
export const MINING_STATS_FILE = path.join(CONF_DIR, 'mining-stats.json');
const MAX_BLOCK_HISTORY = 500;
const EMPTY_MINING_ACC = {
    baselineBlocks: 0, lastBlocks: 0,
    baselineShares: 0, lastShares: 0,
    baselineUptime: 0, lastUptime: 0,
    blocks: [],
};

/**
 * Fold a fresh fetchStats() result into a persistent tally so the headline mining
 * numbers -- blocks found, accepted shares, mining uptime -- and the found-block
 * history survive a bridge (or computer) restart. The bridge keeps these in memory
 * and zeroes them when it restarts, so we bank each session before it is lost:
 * when a counter drops below what we last saw, the bridge restarted, and its
 * previous total is added to the running baseline.
 *
 * Fully synchronous (read-modify-write), so overlapping callers can't interleave.
 * Mutates `stats` in place: the summary carries the accumulated totals and the
 * block list the full deduped history. Instantaneous figures (pool hashrate,
 * active workers) are left untouched -- they are meant to be live.
 */
export function accumulateStats(stats) {
    if (!stats?.reachable || !stats.summary) return stats;
    const acc = { ...EMPTY_MINING_ACC, ...readJson(MINING_STATS_FILE, EMPTY_MINING_ACC) };

    const curBlocks = Number(stats.summary.totalBlocks) || 0;
    const curShares = Number(stats.summary.totalShares) || 0;
    const curUptime = Number(stats.summary.bridgeUptime) || 0;

    if (curBlocks < acc.lastBlocks) acc.baselineBlocks += acc.lastBlocks;
    if (curShares < acc.lastShares) acc.baselineShares += acc.lastShares;
    if (curUptime < acc.lastUptime) acc.baselineUptime += acc.lastUptime;
    acc.lastBlocks = curBlocks;
    acc.lastShares = curShares;
    acc.lastUptime = curUptime;

    // Merge freshly-reported found blocks into the history, deduped by hash and
    // kept newest-first (highest blue score), bounded so the file can't grow
    // without limit.
    const byHash = new Map((acc.blocks || []).filter((b) => b?.hash).map((b) => [b.hash, b]));
    for (const b of Array.isArray(stats.blocks) ? stats.blocks : []) {
        if (b?.hash && !byHash.has(b.hash)) byHash.set(b.hash, b);
    }
    acc.blocks = [...byHash.values()]
        .sort((a, b) => (Number(b.bluescore) || 0) - (Number(a.bluescore) || 0))
        .slice(0, MAX_BLOCK_HISTORY);

    writeJson(MINING_STATS_FILE, acc);

    stats.summary.totalBlocks = acc.baselineBlocks + curBlocks;
    stats.summary.totalShares = acc.baselineShares + curShares;
    stats.summary.bridgeUptime = acc.baselineUptime + curUptime;
    stats.blocks = acc.blocks;
    return stats;
}
