import { compose, containerState, docker, imageVersion, KASPAD_CONTAINER, BRIDGE_CONTAINER } from './dockerctl.js';
import { readEnvFile, updateEnvFile, loadManagerConfig, saveManagerConfig } from './store.js';
import { rpc, rpcForChain } from './rpc.js';
import { isTestnetChain, testnetSpec } from './testnets.js';
import { loadBridgeConfig } from './bridge.js';
import { github } from './github.js';
import { jobs } from './jobs.js';
import { jobContext } from './jobcontext.js';

const REPO = process.env.UPSTREAM_REPO || 'kaspanet/rusty-kaspa';
const API = `https://api.github.com/repos/${REPO}`;
const TAG_RE = /^v?\d+\.\d+\.\d+/;

// Chains with kaspad builds of their own (vX.Y.Z-tn14.N). Mainnet and testnet-10 run the
// regular releases; a node is only ever offered the builds made for its chain.
const OWN_BUILDS = new Set(['testnet-14']);

/** The chain a release was built for: 'testnet-14' for a -tn14 build, null for a regular release. */
export function releaseChain(tag) {
    const m = /-tn(\d+)(?=[.-]|$)/i.exec(String(tag ?? ''));
    return m ? `testnet-${Number(m[1])}` : null;
}

/** Whether release `tag` is one a node on `chain` runs. */
export const releaseFits = (tag, chain) => releaseChain(tag) === (OWN_BUILDS.has(chain) ? chain : null);

/**
 * Which node a call is about: `testnet` is false (mainnet), true (the Testnet 10 node, as
 * older callers say it) or a testnet chain ('testnet-10', 'testnet-14'). Null for mainnet.
 */
const testnetOf = (testnet) => (testnet === true ? 'testnet-10' : isTestnetChain(testnet) ? testnet : null);

/** The chain the node being asked about is on. */
const chainOf = (testnet) => testnetOf(testnet) ?? 'mainnet';

/**
 * Compares tags like v2.0.1 / v1.3.0-toc.5; pre-release tags sort below their release.
 *
 * Pre-release parts are compared the semver way, one dot-separated identifier
 * at a time: numbers as numbers, so toc.10 is newer than toc.9 (as text it sorted
 * below, which offered a toc.10 node toc.9 as its "update"). A number sorts
 * below a word, and when every shared identifier is equal the shorter list is
 * the older one. Build metadata (+...) is ignored. A word with a number on the
 * end and no dot before it (rc9, rc10) compares its number as a number too, so
 * rc10 is newer than rc9; semver alone would sort it as text.
 */
export function compareVersions(a, b) {
    const parse = (v) => {
        const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(v || '').trim());
        return m ? { nums: [+m[1], +m[2], +m[3]], pre: m[4] ? m[4].split('.') : null } : null;
    };
    const pa = parse(a);
    const pb = parse(b);
    if (!pa || !pb) return 0;
    for (let i = 0; i < 3; i++) {
        if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] < pb.nums[i] ? -1 : 1;
    }
    if (!pa.pre && !pb.pre) return 0;
    if (!pa.pre) return 1; // 2.0.0 > 2.0.0-rc1
    if (!pb.pre) return -1;
    const numeric = (id) => /^\d+$/.test(id);
    for (let i = 0; i < Math.min(pa.pre.length, pb.pre.length); i++) {
        const x = pa.pre[i];
        const y = pb.pre[i];
        if (x === y) continue;
        if (numeric(x) && numeric(y)) {
            if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
            continue;
        }
        if (numeric(x)) return -1;
        if (numeric(y)) return 1;
        const wx = /^(.*?)(\d+)$/.exec(x);
        const wy = /^(.*?)(\d+)$/.exec(y);
        if (wx && wy && wx[1] === wy[1] && Number(wx[2]) !== Number(wy[2])) return Number(wx[2]) < Number(wy[2]) ? -1 : 1;
        return x < y ? -1 : 1;
    }
    return Math.sign(pa.pre.length - pb.pre.length);
}

/**
 * The version the node is actually running. The RPC answer is authoritative
 * because it comes from the process itself; the image label is the fallback for
 * a node that is stopped or still starting.
 */
// Each testnet node has its own version pin: KASPAD_TESTNET_VERSION (Testnet 10, defaulting to
// mainnet's: testnet runs Toccata and may need a different, often prerelease, kaspad) and
// KASPAD_TESTNET14_VERSION (Testnet 14, its own vX.Y.Z-tn14.N builds, never mainnet's).
const target = (testnet) => {
    const chain = testnetOf(testnet);
    if (!chain) return { client: rpc, container: KASPAD_CONTAINER, envKey: 'KASPAD_VERSION', fallbackKey: null };
    const spec = testnetSpec(chain);
    return {
        client: rpcForChain(chain),
        container: spec.container,
        envKey: spec.versionEnv,
        fallbackKey: chain === 'testnet-10' ? 'KASPAD_VERSION' : null,
    };
};

export async function runningVersion({ testnet = false } = {}) {
    const t = target(testnet);
    try {
        const info = await t.client.call('getInfo', {}, 4000);
        if (info?.serverVersion) return { version: `v${String(info.serverVersion).replace(/^v/, '')}`, source: 'rpc' };
    } catch {
        /* fall through to the image label */
    }
    const label = await imageVersion(t.container);
    if (label) return { version: label, source: 'image' };
    const env = readEnvFile();
    const pinned = env[t.envKey] || (t.fallbackKey ? env[t.fallbackKey] : null);
    return pinned ? { version: pinned, source: 'env' } : { version: null, source: 'unknown' };
}

/**
 * Asks the official rusty-kaspa repository what the newest release is.
 * `includePrereleases` walks the release list instead of /releases/latest,
 * which GitHub defines as the newest non-prerelease, non-draft release.
 */
export async function checkLatest({ includePrereleases = false, testnet = false, chain = chainOf(testnet) } = {}) {
    // A chain with builds of its own has only prereleases (tn14 is one), so the list is walked.
    const own = OWN_BUILDS.has(chain);
    const url = includePrereleases || own ? `${API}/releases?per_page=50` : `${API}/releases/latest`;
    const res = await github(url);
    if (!res.ok) {
        const hint = res.status === 403 ? ' (GitHub API rate limit - try again in a few minutes)' : '';
        throw new Error(`GitHub returned ${res.status}${hint}`);
    }
    const body = await res.json();

    const releases = (Array.isArray(body) ? body : [body])
        .filter((r) => r && !r.draft && TAG_RE.test(r.tag_name || ''))
        .filter((r) => releaseFits(r.tag_name, chain))
        .filter((r) => own || includePrereleases || !r.prerelease);

    if (!releases.length) throw new Error(own ? `No ${chain} release found upstream.` : 'No usable release found upstream.');

    releases.sort((a, b) => compareVersions(b.tag_name, a.tag_name));
    const latest = releases[0];

    // Only versions that ship a linux archive can be installed on amd64 without
    // a source build, so surface that up front instead of failing mid-update.
    const hasLinuxAsset = (latest.assets || []).some((a) => /linux-amd64\.zip$/.test(a.name || ''));

    const current = await runningVersion({ testnet });
    const cfg = loadManagerConfig();
    cfg.updates.lastCheckedAt = new Date().toISOString();
    // The mainnet node's answer; a testnet build is not news for it.
    if (!testnet) cfg.updates.latestKnown = latest.tag_name;
    saveManagerConfig(cfg);

    return {
        repo: REPO,
        chain,
        latest: latest.tag_name,
        name: latest.name,
        publishedAt: latest.published_at,
        prerelease: Boolean(latest.prerelease),
        url: latest.html_url,
        notes: (latest.body || '').slice(0, 4000),
        hasLinuxAsset,
        current: current.version,
        currentSource: current.source,
        updateAvailable: Boolean(current.version) && compareVersions(current.version, latest.tag_name) < 0,
        checkedAt: cfg.updates.lastCheckedAt,
    };
}

/**
 * Rebuilds the kaspad image at `version` and restarts the container.
 * The chain data lives in a named volume that is never touched, so an update is
 * a binary swap, not a resync.
 */
/**
 * Every release available upstream, newest first.
 *
 * The node is built from a release archive, not from source, so a branch is not
 * something it can be pointed at -- there would be no zip to download. The
 * equivalent choice here is which release to run, which also covers pinning to
 * an older one or trying a prerelease.
 */
let releasesCache = { at: 0, value: null };
const RELEASES_CACHE_MS = 10 * 60_000;

export async function listReleases({ force = false } = {}) {
    if (!force && releasesCache.value && Date.now() - releasesCache.at < RELEASES_CACHE_MS) {
        return releasesCache.value;
    }
    const res = await github(`${API}/releases?per_page=50`);
    if (!res.ok) {
        const hint = res.status === 403 ? ' (GitHub rate limit, try again shortly)' : '';
        throw new Error(`GitHub returned ${res.status}${hint}`);
    }
    const value = (await res.json())
        .filter((r) => !r.draft && r.tag_name)
        // `chain`: what it was built for (releaseChain), so a picker offers each node only its own.
        .map((r) => ({ tag: r.tag_name, prerelease: Boolean(r.prerelease), publishedAt: r.published_at, chain: releaseChain(r.tag_name) }))
        .sort((a, b) => compareVersions(b.tag, a.tag));

    releasesCache = { at: Date.now(), value };
    return value;
}

/**
 * Whether the job running this was cancelled. After a cancel every docker call is refused, and
 * a refused `docker inspect` once read as "absent": a cancelled update then took the "node is
 * stopped" path and kept the new pin while the old container ran on.
 */
function cancelled() {
    const id = jobContext.getStore()?.id;
    return Boolean(id && jobs.current?.id === id && jobs.current.cancelled);
}

/** The node's state, or a throw when the job was cancelled, so the caller puts the pin back. */
async function nodeState(container) {
    const state = await containerState(container);
    if (cancelled()) throw new Error('Cancelled.');
    return state;
}

/**
 * Whether a recreate that was cancelled or failed partway still left the node on the old image.
 * `compose up --force-recreate` removes the old container and creates the new one from the new
 * image before it is done, so a cancel or a failure after that leaves the node on the new
 * version. Putting the old pin back then made the next recreate quietly downgrade it (audit S2).
 * Only a container that is still there and was created from another tag is the old node. One
 * that is gone was removed by the recreate, and the new image it would come back from is built.
 * Read outside the job: after a cancel, the job's own docker calls are refused.
 */
async function stillOnOldImage(container, version) {
    try {
        const { stdout } = await jobContext.exit(() => docker(['inspect', '--format', '{{.Config.Image}}', container], { timeoutMs: 30_000 }));
        return !stdout.trim().endsWith(`:${version}`);
    } catch (err) {
        if (/no such (object|container)/i.test(`${err.stderr || ''} ${err.message || ''}`)) return false;
        return true; // Docker did not answer: put back the pin the node was last started with, as before
    }
}

export async function applyUpdate(version, onLine = () => {}, { testnet = false } = {}) {
    if (!TAG_RE.test(version)) throw new Error(`Refusing to install "${version}": not a release tag.`);
    if (testnetOf(testnet)) return applyTestnetUpdate(version, onLine, testnetOf(testnet));

    const previous = readEnvFile().KASPAD_VERSION || null;
    onLine(`Updating kaspad ${previous ?? '(unknown)'} -> ${version}`);

    updateEnvFile({ KASPAD_VERSION: version });

    // Once the node runs the new image, or is stopped and will boot from it, the new pin is
    // right whatever happens after. `recreating` is the stretch in between: see stillOnOldImage.
    let applied = false;
    let recreating = false;
    try {
        onLine('Building the kaspad image...');
        await compose(['build', '--pull', 'kaspad'], { onLine, timeoutMs: 90 * 60_000 });

        // An update is not a reason to start a node that is switched off. The
        // new image is simply what it boots from whenever that happens.
        if ((await nodeState(KASPAD_CONTAINER)).running) {
            onLine('Restarting the node...');
            recreating = true;
            await compose(['up', '-d', '--force-recreate', 'kaspad'], { onLine, timeoutMs: 10 * 60_000 });
            applied = true;
            onLine(`kaspad is now running ${version}.`);
        } else {
            applied = true;
            onLine(`The node is stopped, so it stays stopped. It runs ${version} when you start it.`);
        }

        // The stratum bridge is built from the same release archive and pinned
        // to the same KASPAD_VERSION, so leaving it alone here would quietly
        // leave mining on the old binary with nothing to say so. It only exists
        // while mining is on, hence the check.
        if (loadBridgeConfig().enabled) {
            onLine('Rebuilding the stratum bridge, which ships in the same release...');
            try {
                await compose(['build', '--pull', 'bridge'], { onLine, profile: 'mining', timeoutMs: 90 * 60_000 });
                // Same rule as the node above: build the new image either way,
                // and only restart what was already running.
                if ((await containerState(BRIDGE_CONTAINER)).running) {
                    await compose(['up', '-d', '--no-deps', '--force-recreate', 'bridge'], {
                        onLine,
                        profile: 'mining',
                        timeoutMs: 10 * 60_000,
                    });
                    onLine(`The bridge is on ${version} too.`);
                } else {
                    onLine(`The bridge is stopped, so it stays stopped. It runs ${version} when you start it.`);
                }
            } catch (err) {
                // The node is already up and correct; a bridge that failed to
                // rebuild is worth reporting but not worth undoing that.
                onLine(`The bridge did not rebuild: ${err.message}`);
                onLine('Mining is still on the previous version. Restarting it from the Mining tab will retry.');
            }
        }

        return { ok: true, version, previous };
    } catch (err) {
        if (applied) throw err;
        if (recreating && !(await stillOnOldImage(KASPAD_CONTAINER, version))) {
            onLine(`Update ${cancelled() ? 'cancelled' : `failed: ${err.message}`}`);
            onLine(`The node had already been recreated on ${version}, so that stays the configured version.`);
            throw err;
        }
        // Put the pin back so a failed or cancelled build does not leave the stack
        // claiming a version the running node is not on. Empty when .env had none:
        // compose then uses its default, as before.
        updateEnvFile({ KASPAD_VERSION: previous ?? '' });
        onLine(`Update ${cancelled() ? 'cancelled' : `failed: ${err.message}`}`);
        onLine(previous ? `Reverted the configured version to ${previous}.` : 'Removed the new version pin again.');
        throw err;
    }
}

/**
 * A testnet node's update: its own pin, its own image tag, and only that chain's node and
 * bridge are rebuilt/recreated -- the mainnet node, the other testnet and their bridges are
 * never touched.
 */
async function applyTestnetUpdate(version, onLine, chain = 'testnet-10') {
    const spec = testnetSpec(chain);
    const env = readEnvFile();
    const previous = env[spec.versionEnv] || null;
    const shown = previous ?? (chain === 'testnet-10' ? env.KASPAD_VERSION : null) ?? '(unknown)';
    onLine(`Updating the ${spec.label} kaspad ${shown} -> ${version}`);
    updateEnvFile({ [spec.versionEnv]: version });
    let applied = false;
    let recreating = false;
    try {
        onLine(`Building the ${spec.label} kaspad image...`);
        await compose(['build', '--pull', spec.service], { onLine, profile: spec.profile, timeoutMs: 90 * 60_000 });
        if ((await nodeState(spec.container)).running) {
            onLine(`Restarting the ${spec.label} node...`);
            recreating = true;
            await compose(['up', '-d', '--no-deps', '--force-recreate', spec.service], {
                onLine,
                profile: spec.profile,
                timeoutMs: 10 * 60_000,
            });
            applied = true;
            onLine(`The ${spec.label} node is now running ${version}.`);
        } else {
            applied = true;
            onLine(`The ${spec.label} node is stopped, so it stays stopped. It runs ${version} when you start it.`);
        }
        // Its stratum bridge ships in the same release; rebuild it only if it exists.
        if ((await containerState(spec.bridge.container)).exists) {
            onLine(`Rebuilding the ${spec.label} stratum bridge, which ships in the same release...`);
            try {
                await compose(['build', '--pull', spec.bridge.service], { onLine, profile: spec.bridge.profile, timeoutMs: 90 * 60_000 });
                if ((await containerState(spec.bridge.container)).running) {
                    await compose(['up', '-d', '--no-deps', '--force-recreate', spec.bridge.service], {
                        onLine,
                        profile: spec.bridge.profile,
                        timeoutMs: 10 * 60_000,
                    });
                }
            } catch (err) {
                onLine(`The ${spec.label} bridge did not rebuild: ${err.message}`);
            }
        }
        return { ok: true, version, previous, testnet: true, chain };
    } catch (err) {
        if (applied) throw err;
        if (recreating && !(await stillOnOldImage(spec.container, version))) {
            onLine(`Update ${cancelled() ? 'cancelled' : `failed: ${err.message}`}`);
            onLine(`The ${spec.label} node had already been recreated on ${version}, so that stays its configured version.`);
            throw err;
        }
        updateEnvFile({ [spec.versionEnv]: previous ?? '' });
        onLine(`Update ${cancelled() ? 'cancelled' : `failed: ${err.message}`}`);
        onLine(
            previous
                ? `Reverted the ${spec.label} version to ${previous}.`
                : chain === 'testnet-10'
                  ? 'The testnet node stays on the mainnet version.'
                  : 'Removed the new version pin again.',
        );
        throw err;
    }
}
