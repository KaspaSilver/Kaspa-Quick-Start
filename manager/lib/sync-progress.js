import { streamLogs, KASPAD_CONTAINER } from './dockerctl.js';

/**
 * Real sync progress, reconstructed from kaspad's own log.
 *
 * RPC alone cannot answer "how far along is it": getBlockDagInfo reports
 * blockCount 0 for the whole of the header and UTXO-set phases, which is why a
 * naive blocks/headers ratio sits at 0.0% for the first hour and then jumps.
 *
 * kaspad does report its progress -- it just does it to the log. Its
 * ProgressReporter (protocol/flows/src/ibd/progress.rs) prints a real
 * percentage derived from DAA score for the two long phases:
 *
 *     IBD: Processed 947934 block headers (64%) last block timestamp: ...
 *     IBD: Processed 12345 blocks (7%) last block timestamp: ...
 *
 * and the UTXO-set stream (ibd/streams.rs) prints running counts. Following the
 * log and parsing those lines is the only way to show honest progress, so that
 * is what this does.
 */

// Each phase owns a slice of the overall bar, so the number only ever moves
// forward even though the phases measure completely different things. The
// widths are rough proportions of wall-clock time on mainnet, not guarantees.
export const PHASES = [
    { key: 'starting', label: 'Starting up', start: 0, end: 1 },
    { key: 'connecting', label: 'Connecting to peers', start: 1, end: 3 },
    { key: 'proof', label: 'Verifying the pruning point proof', start: 3, end: 8 },
    { key: 'trusted', label: 'Processing trusted blocks', start: 8, end: 12 },
    { key: 'smt', label: 'Downloading commitment state', start: 12, end: 15 },
    { key: 'headers', label: 'Downloading block headers', start: 15, end: 55 },
    { key: 'utxoset', label: 'Downloading the UTXO set', start: 55, end: 70 },
    { key: 'blocks', label: 'Downloading and validating blocks', start: 70, end: 99 },
    { key: 'synced', label: 'Synced with the network', start: 100, end: 100 },
];

const phaseIndex = (key) => PHASES.findIndex((p) => p.key === key);

/**
 * The UTXO set has no announced total, so its share of the bar is filled by an
 * asymptotic curve on the chunk count: always rising, never reaching the end of
 * its band, never claiming a precision that does not exist. The detail line
 * carries the real counts so nothing is hidden behind the estimate.
 */
const utxoFraction = (chunks) => 1 - Math.exp(-chunks / 45_000);

/**
 * `docker logs --timestamps` puts an RFC 3339 time with nanoseconds before each
 * line. Milliseconds alone would call two lines from the same millisecond the
 * same line, so the rest of the fraction is kept beside them.
 */
const DOCKER_STAMP = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)) /;

function parseStamp(text) {
    const ms = Date.parse(text);
    if (!Number.isFinite(ms)) return null;
    const fraction = (/\.(\d+)/.exec(text)?.[1] ?? '').padEnd(9, '0');
    return { ms, ns: Number(fraction.slice(3, 9)) };
}

const isAfter = (a, b) => a.ms > b.ms || (a.ms === b.ms && a.ns > b.ns);

/**
 * kaspad v2.3.0 changed the UTXO index's on-disk format, so a node's first start on it
 * (and any start after the index was left incomplete) rebuilds the whole index. It
 * logs this one line, then nothing at all until it is done: no RPC, no P2P, no
 * progress, for anywhere from minutes to hours. The index is only marked finished at
 * the very end, so stopping or recreating the node part-way starts it over. Anything
 * logged after this line means the rebuild is over (or the node restarted).
 */
export const INDEX_REBUILD_LINE = /Resyncing the utxoindex/;

/** Whether a tail of kaspad's log ends in a UTXO index rebuild that is still running. */
export function rebuildingInTail(text) {
    const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return lines.length > 0 && INDEX_REBUILD_LINE.test(lines[lines.length - 1]);
}

/**
 * One tracker per node container: the mainnet node and the testnet-10 node each
 * follow their own log. Same phases and matchers -- testnet's kaspad logs the
 * same IBD lines.
 */
export function createSyncTracker(container) {
    const state = {
        phase: 'starting',
        phasePercent: null, // kaspad's own figure, where it reports one
        processed: null,
        objectName: null,
        lastBlockTime: null,
        utxoChunks: 0,
        utxoCount: 0,
        utxoTotal: null,
        trustedBlocks: null,
        peer: null,
        updatedAt: null,
        lastLine: null,
        indexRebuildSince: null, // ms; set while the UTXO index rebuild is running
    };

    // Never let the reported phase go backwards during a session. Peers drop and
    // IBD restarts mid-sync; showing the bar snap back to 8% every time it does
    // would look like the node was losing its work, which it is not.
    function enterPhase(key) {
        if (phaseIndex(key) > phaseIndex(state.phase)) {
            state.phase = key;
            state.phasePercent = null;
        }
    }

    const MATCHERS = [
        [/IBD: Processed ([\d,]+) (block headers|blocks) \((\d+)%\)(?:.*last block timestamp: (.+))?/, (m) => {
            enterPhase(m[2] === 'block headers' ? 'headers' : 'blocks');
            state.processed = Number(m[1].replace(/,/g, ''));
            state.objectName = m[2];
            state.phasePercent = Number(m[3]);
            if (m[4]) state.lastBlockTime = m[4].trim();
        }],
        [/Received (\d+) UTXO set chunks so far, totaling in (\d+) UTXOs/, (m) => {
            enterPhase('utxoset');
            state.utxoChunks = Number(m[1]);
            state.utxoCount = Number(m[2]);
        }],
        [/Finished receiving the UTXO set\. Total UTXOs: (\d+)/, (m) => {
            enterPhase('utxoset');
            state.utxoTotal = Number(m[1]);
            state.utxoCount = Number(m[1]);
            state.phasePercent = 100;
        }],
        [/Starting IBD with headers proof with peer (\S+)/, (m) => {
            enterPhase('proof');
            state.peer = m[1];
        }],
        [/IBD started with peer (\S+)/, (m) => {
            enterPhase('connecting');
            state.peer = m[1];
        }],
        [/validating pruning points consistency/, () => enterPhase('proof')],
        [/Starting to process (\d+) trusted blocks/, (m) => {
            enterPhase('trusted');
            state.trustedBlocks = Number(m[1]);
        }],
        [/Done processing trusted blocks/, () => enterPhase('trusted')],
        [/downloading the pruning point SMT state/, () => enterPhase('smt')],
        [/IBD with peer \S+ completed successfully/, () => enterPhase('blocks')],
    ];

    // The log is followed with docker's own timestamps, and this is the newest
    // one consumed. Reattaching every minute replays the last 50 lines: read
    // again, they refreshed `updatedAt` (so "stale" could never turn on) and
    // could put an older percentage back over a newer one. A line at or before
    // this one has been seen. Kept across reset(): a recreated node's lines are
    // all newer, and the old container's are exactly the ones to skip.
    let lastStamp = null;

    function consume(raw) {
        const t = DOCKER_STAMP.exec(raw);
        const line = t ? raw.slice(t[0].length) : raw;
        let at = Date.now();
        if (t) {
            const stamp = parseStamp(t[1]);
            if (stamp) {
                if (lastStamp && !isAfter(stamp, lastStamp)) return;
                lastStamp = stamp;
                // When kaspad wrote it, not when it was read: the 400 lines
                // replayed at start-up are not fresh progress either.
                at = stamp.ms;
            }
        }
        if (line.trim()) state.indexRebuildSince = INDEX_REBUILD_LINE.test(line) ? at : null;
        for (const [re, apply] of MATCHERS) {
            const m = re.exec(line);
            if (!m) continue;
            apply(m);
            state.updatedAt = at;
            state.lastLine = line.replace(/^\S+\s+/, '').trim().slice(0, 200);
            return;
        }
    }

    // ------------------------------------------------------------------ follow --

    let stop = null;
    let restartTimer = null;

    function start(log = () => {}) {
        if (stop) return;
        try {
            stop = streamLogs(container, consume, { tail: 400, timestamps: true });
        } catch (err) {
            log(`sync progress: cannot follow kaspad logs: ${err.message}`);
        }
        // `docker logs -f` ends when the container stops or is recreated, which
        // happens on every settings change, so reattach rather than going blind.
        clearInterval(restartTimer);
        restartTimer = setInterval(() => {
            if (!stop) return;
            try {
                stop();
            } catch {
                /* already gone */
            }
            stop = streamLogs(container, consume, { tail: 50, timestamps: true });
        }, 60_000);
        restartTimer.unref?.();
    }

    /** Called when the node is recreated, so the next session starts clean. */
    function reset() {
        Object.assign(state, {
            phase: 'starting',
            phasePercent: null,
            processed: null,
            objectName: null,
            utxoChunks: 0,
            utxoCount: 0,
            utxoTotal: null,
            lastLine: null,
            indexRebuildSince: null,
        });
        if (stop) {
            try {
                stop();
            } catch {
                /* noop */
            }
            stop = null;
        }
        start();
    }

    // ---------------------------------------------------------------- snapshot --

    function snapshot({ synced = false } = {}) {
        const indexRebuild = state.indexRebuildSince ? { since: new Date(state.indexRebuildSince).toISOString() } : null;
        if (indexRebuild) {
            return {
                phase: 'starting',
                label: 'Rebuilding the UTXO index',
                percent: 0,
                estimated: false,
                detail: null,
                phasePercent: null,
                lastLine: state.lastLine,
                stale: false,
                indexRebuild,
            };
        }
        if (synced) {
            return {
                phase: 'synced',
                label: 'Synced with the network',
                percent: 100,
                estimated: false,
                detail: null,
                phasePercent: 100,
                lastLine: state.lastLine,
            };
        }

        const phase = PHASES.find((p) => p.key === state.phase) ?? PHASES[0];
        const width = phase.end - phase.start;
        let within = 0;
        let estimated = false;
        let detail = null;

        if (state.phase === 'headers' || state.phase === 'blocks') {
            within = (state.phasePercent ?? 0) / 100;
            if (state.processed != null) {
                detail = `${state.processed.toLocaleString()} ${state.objectName}` +
                    (state.phasePercent != null ? ` · ${state.phasePercent}% of this stage` : '');
            }
        } else if (state.phase === 'utxoset') {
            within = state.utxoTotal ? 1 : utxoFraction(state.utxoChunks);
            estimated = !state.utxoTotal;
            detail = `${state.utxoCount.toLocaleString()} UTXOs in ${state.utxoChunks.toLocaleString()} chunks`;
        } else if (state.phase === 'trusted' && state.trustedBlocks) {
            detail = `${state.trustedBlocks.toLocaleString()} trusted blocks`;
        }

        return {
            phase: phase.key,
            label: phase.label,
            percent: Math.min(99.9, phase.start + width * Math.max(0, Math.min(1, within))),
            estimated,
            detail,
            phasePercent: state.phasePercent,
            lastBlockTime: state.lastBlockTime,
            lastLine: state.lastLine,
            stale: state.updatedAt ? Date.now() - state.updatedAt > 120_000 : true,
        };
    }

    return { start, reset, snapshot, consume };
}

// The mainnet node's tracker, with the module's original API.
const mainnet = createSyncTracker(KASPAD_CONTAINER);
export const start = mainnet.start;
export const reset = mainnet.reset;
export const snapshot = mainnet.snapshot;
