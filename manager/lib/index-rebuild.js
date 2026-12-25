import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { docker } from './dockerctl.js';
import { CONF_DIR } from './paths.js';

/**
 * Signs of life during kaspad's UTXO index rebuild (sync-progress.js INDEX_REBUILD_LINE).
 *
 * kaspad says nothing from the rebuild's first line until it is done, and answers no RPC
 * meanwhile, so the panel looks for progress from outside:
 *
 *   - the index's size on disk, read with the rest of the volume's breakdown (about once
 *     a minute), kept as a short history: how fast it grows and when it last did;
 *   - the node container's CPU use and disk writes from `docker stats`, which keep moving
 *     while the database compacts and the size on disk holds still.
 *
 * Once a node has a full index, its size is saved (conf/index-rebuild.json), and the next
 * rebuild of that network is shown as an estimated share of it, never past 99%.
 */

const HISTORY_MAX = 300; // one point a minute at most: five hours
const RATE_WINDOW_MS = 10 * 60_000;
const STATS_EVERY_MS = 10_000;
const BASELINE_FILE = path.join(CONF_DIR, 'index-rebuild.json');

/**
 * Parses one side of `docker stats` BlockIO ("1.2GB", "512kB", "0B"): docker writes decimal
 * units (kB = 1000 B). Returns bytes, or null.
 */
export function parseDockerBytes(text) {
    const m = /^([\d.]+)\s*([kKMGTP]?i?)B$/.exec(String(text ?? '').trim());
    if (!m) return null;
    const unit = m[2].toLowerCase();
    const binary = unit.endsWith('i');
    const power = { '': 0, k: 1, m: 2, g: 3, t: 4, p: 5 }[unit.replace('i', '')];
    if (power === undefined) return null;
    return Math.round(Number(m[1]) * (binary ? 1024 : 1000) ** power);
}

/** `docker stats` CPUPerc and BlockIO ("read / written") for one container, or null. */
export function parseStatsLine(line) {
    const [cpu, io] = String(line ?? '').trim().split('|');
    const percent = Number(String(cpu ?? '').replace('%', ''));
    const written = parseDockerBytes(String(io ?? '').split('/')[1]);
    if (!Number.isFinite(percent) && written === null) return null;
    return { cpuPercent: Number.isFinite(percent) ? percent : null, writtenBytes: written };
}

function readBaselines() {
    try {
        return JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')) || {};
    } catch {
        return {};
    }
}

function writeBaselines(all) {
    try {
        const tmp = `${BASELINE_FILE}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
        fs.renameSync(tmp, BASELINE_FILE);
    } catch {
        /* the estimate is a nicety: no file, no estimate */
    }
}

/**
 * The growth of `history` ([{ at, bytes }], oldest first) over the last `windowMs`, in bytes
 * a minute, and when the size last went up. Null rate with fewer than two points that far apart.
 */
export function growth(history, now = Date.now(), windowMs = RATE_WINDOW_MS) {
    let lastGrowthAt = null;
    for (let i = history.length - 1; i > 0; i--) {
        if (history[i].bytes > history[i - 1].bytes) {
            lastGrowthAt = history[i].at;
            break;
        }
    }
    const last = history[history.length - 1];
    const first = history.find((p) => p.at >= now - windowMs) ?? null;
    if (!last || !first || last.at - first.at < 60_000) return { bytesPerMinute: null, lastGrowthAt };
    const perMinute = ((last.bytes - first.bytes) / (last.at - first.at)) * 60_000;
    return { bytesPerMinute: Math.max(0, Math.round(perMinute)), lastGrowthAt };
}

/**
 * The share of `baseline` written, as a whole percent from 0 to 99 (the index can end a
 * little smaller or larger than last time, so it never reads done before kaspad says so).
 */
export function estimatePercent(bytes, baseline) {
    if (!(bytes > 0) || !(baseline > 0)) return null;
    return Math.max(0, Math.min(99, Math.floor((bytes / baseline) * 100)));
}

/** Whether a version string ("v2.2.1", "2.3.0-rc2") is older than [major, minor]. Unknown = no. */
export function olderThan(version, [major, minor]) {
    const m = /(\d+)\.(\d+)/.exec(String(version ?? ''));
    if (!m) return false;
    return Number(m[1]) < major || (Number(m[1]) === major && Number(m[2]) < minor);
}

/**
 * One monitor per node container. `network` keys the saved full-index size.
 */
export function createRebuildMonitor(container, network) {
    let history = [];
    let since = null;
    let stats = null; // { at, cpuPercent, writtenBytes, writeBytesPerSec }
    let statsInFlight = false;

    function sampleStats(now) {
        if (statsInFlight || (stats && now - stats.at < STATS_EVERY_MS)) return;
        statsInFlight = true;
        docker(['stats', '--no-stream', '--format', '{{.CPUPerc}}|{{.BlockIO}}', container], { timeoutMs: 20_000 })
            .then(({ stdout }) => {
                const read = parseStatsLine(stdout.split('\n').find((l) => l.includes('|')));
                if (!read) return;
                const at = Date.now();
                let writeBytesPerSec = null;
                if (stats?.writtenBytes != null && read.writtenBytes != null && at > stats.at) {
                    // A restarted container counts from zero again.
                    const delta = read.writtenBytes - stats.writtenBytes;
                    writeBytesPerSec = delta >= 0 ? Math.round(delta / ((at - stats.at) / 1000)) : null;
                }
                stats = { at, cpuPercent: read.cpuPercent, writtenBytes: read.writtenBytes, writeBytesPerSec };
            })
            .catch(() => {})
            .finally(() => {
                statsInFlight = false;
            });
    }

    /**
     * Called on every status poll. `rebuild` is sync-progress's `indexRebuild` (or null),
     * `bytes` the index's size on disk if known, `synced` whether the node is synced.
     * Returns what the panel shows during a rebuild, or null.
     */
    function observe({ rebuild, bytes, synced, version = null }) {
        const now = Date.now();
        if (!rebuild) {
            history = [];
            since = null;
            stats = null;
            // A synced node with a full index: remember its size for the next rebuild.
            if (synced && bytes > 0) {
                const all = readBaselines();
                const saved = all[network]?.bytes;
                if (!(saved > 0) || Math.abs(bytes - saved) / saved > 0.01) {
                    all[network] = { bytes, at: new Date(now).toISOString(), version };
                    writeBaselines(all);
                }
            }
            return null;
        }
        if (since !== rebuild.since) {
            // A new rebuild (or the first poll of one): its own history.
            history = [];
            since = rebuild.since;
        }
        if (Number.isFinite(bytes)) {
            const last = history[history.length - 1];
            if (!last || (last.bytes !== bytes && now - last.at >= 20_000) || now - last.at >= 60_000) {
                history.push({ at: now, bytes });
                if (history.length > HISTORY_MAX) history = history.slice(-HISTORY_MAX);
            }
        }
        sampleStats(now);
        const { bytesPerMinute, lastGrowthAt } = growth(history, now);
        const saved = readBaselines()[network] ?? null;
        // kaspad v2.3.0 changed the index's format: a size saved before it is no guide.
        const baseline = saved && !olderThan(saved.version, [2, 3]) ? saved : null;
        const current = history.length ? history[history.length - 1].bytes : null;
        const statsFresh = stats && now - stats.at < 60_000;
        return {
            since: rebuild.since,
            bytes: current,
            bytesPerMinute,
            lastGrowthAt: lastGrowthAt ? new Date(lastGrowthAt).toISOString() : null,
            history: history.map((p) => [p.at, p.bytes]),
            cpuPercent: statsFresh ? stats.cpuPercent : null,
            cores: os.cpus().length || null,
            writeBytesPerSec: statsFresh ? stats.writeBytesPerSec : null,
            statsAt: statsFresh ? new Date(stats.at).toISOString() : null,
            estimate:
                baseline?.bytes > 0 && current != null
                    ? { percent: estimatePercent(current, baseline.bytes), baselineBytes: baseline.bytes, baselineAt: baseline.at }
                    : null,
        };
    }

    return { observe };
}
