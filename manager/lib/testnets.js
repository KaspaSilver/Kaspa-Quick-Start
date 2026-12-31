import path from 'node:path';
import {
    CONF_DIR,
    KASPAD_TESTNET14_ARGS_FILE,
    KASPAD_TESTNET_ARGS_FILE,
    NODE_TESTNET14_CONFIG_FILE,
    NODE_TESTNET_CONFIG_FILE,
    PORTS_TESTNET14_OVERRIDE,
    PORTS_TESTNET_OVERRIDE,
} from './paths.js';

/**
 * The two testnets, side by side: Testnet 10 and Testnet 14 each have a node, a CPU miner and
 * a stratum bridge of their own, so both can be installed and run at once. The Testnet view's
 * chain buttons pick which one the panel shows; every testnet route takes `?chain=`.
 *
 * Testnet 10 keeps the names it always had (node-testnet, kaspad-testnet, ...), so an install
 * from before needs nothing renamed. The indexer, Usernames and a testnet bot are Testnet 10's
 * only: K-Digital-Freedom-Indexer and the .kachat registry exist on that chain alone.
 *
 * Both nodes keep their chains in the one testnet volume: kaspad puts each chain in its own
 * folder there (kaspa-testnet-10, kaspa-testnet-14), so a Testnet 14 chain synced by the one
 * node of an older version is picked up where it left off.
 */
export const TESTNET_CHAINS = ['testnet-10', 'testnet-14'];

// The data volume both testnet nodes mount at /data.
export const TESTNET_DATA_VOLUME = 'kaspa-node-testnet-data';

const SPECS = {
    'testnet-10': {
        chain: 'testnet-10',
        label: 'Testnet 10',
        nodeUnit: 'node-testnet',
        service: 'kaspad-testnet',
        container: 'kaspa-node-kaspad-testnet',
        profile: 'testnet',
        configFile: NODE_TESTNET_CONFIG_FILE,
        argsFile: KASPAD_TESTNET_ARGS_FILE,
        portsFile: PORTS_TESTNET_OVERRIDE,
        versionEnv: 'KASPAD_TESTNET_VERSION',
        dataDir: 'kaspa-testnet-10',
        cpu: {
            unit: 'cpuminer-testnet',
            service: 'cpuminer-testnet',
            container: 'kaspa-node-cpuminer-testnet',
            profile: 'testnet-cpuminer',
            configFile: path.join(CONF_DIR, 'cpuminer-testnet.json'),
            envAddress: 'TESTNET_MINING_ADDRESS',
            envThreads: 'TESTNET_MINING_THREADS',
        },
        bridge: {
            unit: 'mining-testnet',
            service: 'bridge-testnet',
            container: 'kaspa-node-bridge-testnet',
            profile: 'testnet-mining',
            configFile: path.join(CONF_DIR, 'bridge-testnet.yaml'),
            portsFile: path.join(CONF_DIR, 'bridge-ports-testnet.yml'),
            volume: 'kaspa-node-bridge-testnet-data',
            // Its stratum ports are mainnet's + this, and so is its published dashboard.
            stratumOffset: 100,
        },
    },
    'testnet-14': {
        chain: 'testnet-14',
        label: 'Testnet 14',
        nodeUnit: 'node-testnet14',
        service: 'kaspad-testnet14',
        container: 'kaspa-node-kaspad-testnet14',
        profile: 'testnet14',
        configFile: NODE_TESTNET14_CONFIG_FILE,
        argsFile: KASPAD_TESTNET14_ARGS_FILE,
        portsFile: PORTS_TESTNET14_OVERRIDE,
        versionEnv: 'KASPAD_TESTNET14_VERSION',
        dataDir: 'kaspa-testnet-14',
        cpu: {
            unit: 'cpuminer-testnet14',
            service: 'cpuminer-testnet14',
            container: 'kaspa-node-cpuminer-testnet14',
            profile: 'testnet14-cpuminer',
            configFile: path.join(CONF_DIR, 'cpuminer-testnet14.json'),
            envAddress: 'TESTNET14_MINING_ADDRESS',
            envThreads: 'TESTNET14_MINING_THREADS',
        },
        bridge: {
            unit: 'mining-testnet14',
            service: 'bridge-testnet14',
            container: 'kaspa-node-bridge-testnet14',
            profile: 'testnet14-mining',
            configFile: path.join(CONF_DIR, 'bridge-testnet14.yaml'),
            portsFile: path.join(CONF_DIR, 'bridge-ports-testnet14.yml'),
            volume: 'kaspa-node-bridge-testnet14-data',
            stratumOffset: 200,
        },
    },
};

/** A testnet chain's names and files. Anything that is not one is Testnet 10. */
export const testnetSpec = (chain) => (Object.hasOwn(SPECS, String(chain)) ? SPECS[chain] : SPECS['testnet-10']);

/** Whether `value` names a testnet chain. */
export const isTestnetChain = (value) => Object.hasOwn(SPECS, String(value));

/** The chain a request or a body names (`?chain=testnet-14`); Testnet 10 when it names none. */
export const chainParam = (value) => (isTestnetChain(value) ? String(value) : 'testnet-10');

/** The chain a lifecycle unit belongs to, or null for a unit that is not one of the per-chain ones. */
export function chainOfUnit(key) {
    for (const s of Object.values(SPECS)) {
        if ([s.nodeUnit, s.cpu.unit, s.bridge.unit].includes(key)) return s.chain;
    }
    return null;
}

/** Every chain's spec, Testnet 10 first. */
export const allTestnets = () => TESTNET_CHAINS.map((c) => SPECS[c]);
