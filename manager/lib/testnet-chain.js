import { NETWORKS, TESTNETS, loadTestnetNodeConfig, readEnvFile, updateEnvFile } from './store.js';
import { pinnedNodeVersion, ports } from './kaspad-args.js';
import { rpcForChain } from './rpc.js';
import { testnetSpec } from './testnets.js';
import * as updater from './updater.js';

/**
 * The two testnets run side by side, each on a node of its own (lib/testnets.js): Testnet 10 on
 * node-testnet (kaspad-testnet), Testnet 14 on node-testnet14 (kaspad-testnet14). The Testnet
 * view's chain buttons pick which one the panel shows; nothing has to be switched or rebuilt.
 *
 * Testnet 14 is a post-quantum testnet with kaspad builds of its own (vX.Y.Z-tn14.N), so its
 * node is installed on the newest of those, and Testnet 10's on the newest regular release.
 * The testnet indexer, its Usernames server and a testnet bot run on Testnet 10 only, against
 * its node: K-Digital-Freedom-Indexer and the .kachat registry exist on that chain alone.
 */

export const chainLabel = (network) => NETWORKS[network]?.label ?? network;

/** The services that run on Testnet 10 only (and the bot, while it is set to testnet-10). */
export const TN10_ONLY = ['kachat-testnet', 'kachat-domains-testnet'];

/** The wRPC client for a testnet chain's node, pointed at that node. */
export function rpcFor(chain) {
    const spec = testnetSpec(chain);
    const client = rpcForChain(spec.chain);
    client.setUrl(`ws://${spec.service}:${ports(loadTestnetNodeConfig(spec.chain)).json}`);
    return client;
}

/** The release a node on `chain` should run: what it is pinned to if that fits, else the newest that does. */
async function releaseFor(chain, onLine) {
    const env = readEnvFile();
    // What .env itself pins, never the compose file's built-in default: with nothing pinned, a
    // fresh node goes on the newest build for its chain.
    const pinned = String((chain === 'testnet-14' ? env.KASPAD_TESTNET14_VERSION : env.KASPAD_TESTNET_VERSION || env.KASPAD_VERSION) || '').trim();
    if (pinned && updater.releaseFits(pinned, chain)) return pinned;
    let latest;
    try {
        ({ latest } = await updater.checkLatest({ testnet: chain, chain }));
    } catch (err) {
        // GitHub out of reach: the build this panel knows, rather than no install at all.
        const fallback = pinnedNodeVersion({}, { testnet: chain });
        onLine?.(`Could not ask GitHub for the newest ${chainLabel(chain)} build (${err.message}); using ${fallback}.`);
        return fallback;
    }
    onLine?.(
        updater.releaseChain(latest)
            ? `${chainLabel(chain)} runs kaspad builds of its own: using ${latest}.`
            : `${chainLabel(chain)} runs the regular kaspad releases: using ${latest}.`,
    );
    return latest;
}

/**
 * Before a testnet node is installed: the kaspad release to build for its chain. The unit's
 * prepare writes the args from that chain's config.
 */
export async function chooseChainForInstall(chain, onLine) {
    if (!TESTNETS.includes(chain)) throw Object.assign(new Error(`Unknown testnet "${chain}".`), { status: 400 });
    const spec = testnetSpec(chain);
    const version = await releaseFor(chain, onLine);
    if (readEnvFile()[spec.versionEnv] !== version) updateEnvFile({ [spec.versionEnv]: version });
    onLine?.(`Installing the ${spec.label} node, kaspad ${version}.`);
}
