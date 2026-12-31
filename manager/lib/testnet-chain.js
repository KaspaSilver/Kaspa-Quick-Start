import { NETWORKS, TESTNETS, loadTestnetNodeConfig, readEnvFile, saveTestnetNodeConfig, updateEnvFile } from './store.js';
import { pinnedNodeVersion, renderTestnetPortsOverride, unsupportedOptions, writeTestnetArgsFile } from './kaspad-args.js';
import * as updater from './updater.js';
import * as lifecycle from './lifecycle.js';
import { loadAppsConfig } from './apps.js';
import { writeChainOverride } from './cpuminer.js';

/**
 * Which chain the one testnet node runs: testnet-10 or testnet-14 (TESTNETS).
 *
 * Testnet-14 is a post-quantum testnet with kaspad builds of its own (vX.Y.Z-tn14.N), so a
 * node moved onto it is rebuilt on the newest of those, and moved back onto the newest
 * regular release. kaspad keeps each chain in its own folder of the data volume
 * (<appdir>/kaspa-testnet-10, kaspa-testnet-14), so a switch keeps both, and switching back
 * picks up where that chain left off.
 *
 * The testnet indexer, its Usernames server and a testnet bot are built around testnet-10
 * and keep that chain's data, so they run only while the node is on it: switching away asks
 * for them to be stopped first, and they cannot be started on testnet-14. Mining (the
 * bridge ships in the same release, the CPU miner talks gRPC) runs on either; on testnet-14
 * it mines before the node counts itself synced (cpuminer.js writeChainOverride), and a
 * switch restarts whichever testnet miner is running so it takes the new chain's command.
 */

const TESTNET_MINERS = ['cpuminer-testnet', 'mining-testnet'];

const TN10_ONLY = ['kachat-testnet', 'kachat-domains-testnet'];

export const chainLabel = (network) => NETWORKS[network]?.label ?? network;

/** The chain the testnet node is set to. */
export const testnetChain = () => loadTestnetNodeConfig().network || 'testnet-10';

const botOnTestnet = () => loadAppsConfig().bot?.network === 'testnet-10';

/** Why `key` cannot be installed or started now, or null. Only while the node is off testnet-10. */
export function tn10OnlyRefusal(key) {
    const chain = testnetChain();
    if (chain === 'testnet-10') return null;
    const unit = lifecycle.unitFor(key);
    if (TN10_ONLY.includes(key) || (key === 'bot' && botOnTestnet())) {
        return `${unit?.label ?? key} runs on testnet-10 only, and the testnet node is on ${chainLabel(chain)}. Switch it back under Kaspad, Settings, on the Testnet view first.`;
    }
    return null;
}

/** The testnet-10-only services that are running now, by label. */
export async function tn10OnlyRunning() {
    const keys = [...TN10_ONLY, ...(botOnTestnet() ? ['bot'] : [])];
    const running = [];
    for (const key of keys) {
        const st = await lifecycle.status(key).catch(() => null);
        if (st?.running) running.push(st.label ?? key);
    }
    return running;
}

/** The release a node on `network` should run: what it is pinned to if that fits, else the newest that does. */
async function releaseFor(network, onLine) {
    const pinned = pinnedNodeVersion(readEnvFile(), { testnet: true });
    if (updater.releaseFits(pinned, network)) return pinned;
    const { latest } = await updater.checkLatest({ testnet: true, chain: network });
    onLine?.(
        updater.releaseChain(latest)
            ? `${chainLabel(network)} runs kaspad builds of its own: using ${latest}.`
            : `${chainLabel(network)} runs the regular kaspad releases: using ${latest}.`,
    );
    return latest;
}

/**
 * Before the testnet node is installed: set the chain it is installed on, and the kaspad
 * release to build for it. The unit's prepare writes the args from this config.
 */
export async function chooseChainForInstall(network, onLine) {
    if (!TESTNETS.includes(network)) throw Object.assign(new Error(`Unknown testnet "${network}".`), { status: 400 });
    const version = await releaseFor(network, onLine);
    const cfg = loadTestnetNodeConfig();
    cfg.network = network;
    saveTestnetNodeConfig(cfg);
    if (readEnvFile().KASPAD_TESTNET_VERSION !== version) updateEnvFile({ KASPAD_TESTNET_VERSION: version });
    onLine?.(`Installing the testnet node on ${chainLabel(network)}, kaspad ${version}.`);
}

/** What stops a switch to `network` right now, as sentences (empty when it can go ahead). */
export async function switchBlockers(network) {
    if (!TESTNETS.includes(network)) return [`Unknown testnet "${network}".`];
    if (network === testnetChain()) return [`The testnet node is already on ${chainLabel(network)}.`];
    const st = await lifecycle.status('node-testnet').catch(() => null);
    if (!st?.installed) return ['The testnet node is not installed. Install it on the chain you want instead.'];
    if (network !== 'testnet-10') {
        const running = await tn10OnlyRunning();
        if (running.length) {
            return [`Stop ${running.join(', ')} first: ${running.length === 1 ? 'it runs' : 'they run'} on testnet-10 only, and ${running.length === 1 ? 'its' : 'their'} data is kept for when you switch back.`];
        }
    }
    return [];
}

/**
 * Moves the testnet node to `network`: its args and ports, then a rebuild on that chain's
 * kaspad (updater.applyUpdate, which also recreates it if it is running and rebuilds the
 * testnet bridge). A failed build leaves it on the chain it was on.
 */
export async function switchChain(network, onLine = () => {}) {
    const problems = await switchBlockers(network);
    if (problems.length) throw new Error(problems.join(' '));

    const before = loadTestnetNodeConfig();
    const pinBefore = pinnedNodeVersion(readEnvFile(), { testnet: true });
    const version = await releaseFor(network, onLine);
    const blocking = unsupportedOptions({ ...before, network }, version);
    if (blocking.length) {
        throw new Error(`kaspad ${version} would not start with this node's settings: ${blocking.map(({ what, min }) => `${what} needs ${min} or newer`).join(', ')}. Switch it off under Settings first.`);
    }

    onLine(`Moving the testnet node from ${chainLabel(before.network)} to ${chainLabel(network)}. Each chain keeps its own data in the volume.`);
    const cfg = { ...before, network };
    const put = (c) => {
        saveTestnetNodeConfig(c);
        const args = writeTestnetArgsFile(c);
        renderTestnetPortsOverride(c);
        writeChainOverride(c.network);
        return args;
    };
    onLine(`kaspad (testnet) arguments: ${put(cfg).join(' ')}`);

    try {
        if (version !== pinBefore) {
            await updater.applyUpdate(version, onLine, { testnet: true });
        } else if ((await lifecycle.status('node-testnet'))?.running) {
            onLine(`Recreating the testnet node on ${chainLabel(network)}.`);
            await lifecycle.setRunning('node-testnet', true, onLine);
        } else {
            onLine(`The testnet node is stopped, so it stays stopped. It starts on ${chainLabel(network)}.`);
        }
    } catch (err) {
        // The update puts its pin back when the node never moved to the new build. Then the
        // chain goes back too, so the node is not left on args its kaspad does not run.
        if (pinnedNodeVersion(readEnvFile(), { testnet: true }) === pinBefore) {
            put(before);
            onLine(`The testnet node stays on ${chainLabel(before.network)}.`);
        }
        throw err;
    }
    // A miner keeps the command it was started with: restart a running one on the new chain's.
    for (const key of TESTNET_MINERS) {
        if (!(await lifecycle.status(key).catch(() => null))?.running) continue;
        const label = lifecycle.unitFor(key)?.label ?? key;
        onLine(`Restarting ${label} on ${chainLabel(network)}.`);
        // The node has moved either way; a miner that does not come back says so on its own.
        await lifecycle.setRunning(key, true, onLine).catch((e) => onLine(`${label} did not restart: ${e.message} Switch it off and on under Mining.`));
    }
    onLine(
        network === 'testnet-10'
            ? 'Done. The testnet indexer, Usernames and a testnet bot can be started again.'
            : `Done. It syncs ${chainLabel(network)} from where it left off, or from the start the first time.`,
    );
}
