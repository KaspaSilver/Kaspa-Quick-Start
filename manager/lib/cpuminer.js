import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { logs } from './dockerctl.js';
import { CONF_DIR } from './paths.js';
import { updateEnvFile, writeFileAtomic } from './store.js';
import { testnetSpec } from './testnets.js';

/**
 * The testnet CPU miners (kaspanet/cpuminer, the "kaspa-miner" Kaspa core maintains for
 * testnets), one per testnet chain: cpuminer-testnet mines Testnet 10 through
 * kaspad-testnet:16210, cpuminer-testnet14 mines Testnet 14 through kaspad-testnet14:16810.
 * Testnet is mined on CPUs, not ASICs: each needs nothing but a reward address and a thread
 * count, which its compose service reads from .env (lib/testnets.js names the keys).
 *
 * Testnet 14 is new and thinly mined, so its node often counts itself unsynced, and a miner
 * that waits for sync never starts: its compose services carry kaspa-miner
 * --mine-when-not-synced and the bridge's --enable-unsynced-mining (a flag only the tn14
 * builds have), and its node takes those blocks (kaspad-args.js).
 */
export const CONTAINER = testnetSpec('testnet-10').cpu.container;
export const containerFor = (chain) => testnetSpec(chain).cpu.container;

export const cpuCount = () => Math.max(1, os.cpus()?.length || 1);

/** Half the cores by default: the same machine runs the node and the indexer. */
const defaultThreads = () => Math.max(1, Math.floor(cpuCount() / 2));

export function loadConfig(chain = 'testnet-10') {
    try {
        const cfg = JSON.parse(fs.readFileSync(testnetSpec(chain).cpu.configFile, 'utf8'));
        return { address: String(cfg.address ?? ''), threads: Number(cfg.threads) || defaultThreads() };
    } catch {
        return { address: '', threads: defaultThreads() };
    }
}

// A testnet address: kaspatest: + bech32 payload (schnorr q…, ECDSA q…, P2SH p…).
const ADDRESS_RE = /^kaspatest:[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{40,90}$/;

export function validate(input) {
    const errors = [];
    const address = String(input.address ?? '').trim().toLowerCase();
    const threads = Number(input.threads);
    if (!ADDRESS_RE.test(address)) {
        errors.push('The reward address must be a testnet address (kaspatest:…). Mainnet kaspa: addresses cannot receive testnet rewards.');
    }
    if (!Number.isInteger(threads) || threads < 1 || threads > cpuCount()) {
        errors.push(`Threads must be a whole number from 1 to ${cpuCount()} (this machine's cores).`);
    }
    return { cfg: { address, threads }, errors };
}

export function saveConfig(cfg, chain = 'testnet-10') {
    fs.mkdirSync(CONF_DIR, { recursive: true });
    writeFileAtomic(testnetSpec(chain).cpu.configFile, `${JSON.stringify(cfg, null, 2)}\n`);
    writeEnv(cfg, chain);
}

/**
 * An older version ran one testnet node on either chain, and gave its miners Testnet 14's
 * commands through this override while it was on Testnet 14. Each chain has miners of its own
 * now, so the file only ever got in the way of Testnet 10's: removed at start (and by the
 * compose file list, which no longer reads it).
 */
export const OLD_CHAIN_OVERRIDE = path.join(CONF_DIR, 'mining-testnet.yml');
export const removeOldChainOverride = () => {
    const had = fs.existsSync(OLD_CHAIN_OVERRIDE);
    fs.rmSync(OLD_CHAIN_OVERRIDE, { force: true });
    return had;
};

/** What the chain's compose service reads (TESTNET_MINING_* for Testnet 10, TESTNET14_MINING_* for 14). */
export function writeEnv(cfg = loadConfig(), chain = 'testnet-10') {
    const { envAddress, envThreads } = testnetSpec(chain).cpu;
    updateEnvFile({ [envAddress]: cfg.address, [envThreads]: String(cfg.threads) });
}

/**
 * Live figures from the miner's own log: its latest hashrate line, blocks it found,
 * and whether the node says it is not synced (the miner waits until it is).
 */
export async function stats(chain = 'testnet-10') {
    const text = await logs(containerFor(chain), 3000).catch(() => '');
    const lines = text.split('\n');
    let hashrate = null;
    let lastLine = null;
    let notSynced = false;
    let blocks = 0;
    for (const line of lines) {
        const rate = /Current hashrate is: ([\d.]+) (\S+)/.exec(line);
        if (rate) {
            hashrate = { value: Number(rate[1]), unit: rate[2] };
            notSynced = false;
        }
        if (/Found a block/.test(line)) blocks += 1;
        if (/not synced/i.test(line)) notSynced = true;
        if (line.trim()) lastLine = line.replace(/^\S+\s+/, '').trim().slice(0, 200);
    }
    return { hashrate, blocks, notSynced, lastLine };
}
