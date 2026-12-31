import fs from 'node:fs';
import path from 'node:path';

import * as K from './kaspa-tx.js';
import { ports } from './kaspad-args.js';
import { CONF_DIR } from './paths.js';
import { rpcForChain } from './rpc.js';
import { loadTestnetNodeConfig, writeFileAtomic } from './store.js';
import { chainParam, testnetSpec } from './testnets.js';

/**
 * A basic testnet wallet on the Mining tab (Testnet view): one address per testnet chain, its
 * balance, receive (the address and its QR code) and send. It exists so a testnet miner has
 * somewhere to mine to and a way to move what it mined, without another wallet app.
 *
 * Testnet coins are worth nothing, and this is built for that: the private key is kept on this
 * machine in conf/testnet-wallet.json (owner-only), unencrypted, and the panel signs with it
 * (kaspa-tx.js). Mainnet is never offered: addresses must be kaspatest:, and the node it talks to
 * is that chain's own testnet node (kaspad-testnet, kaspad-testnet14).
 *
 * Testnet 10 and Testnet 14 each get their own key, and every call names the chain it is about
 * (the Testnet view's chain buttons), so the two never mix. Balances come from that chain's
 * node's UTXO index (on by default), so they are the node's view: up to date once it is synced.
 */
const WALLET_FILE = path.join(CONF_DIR, 'testnet-wallet.json');

// Coinbase outputs (mining rewards) can be spent 100 seconds of blocks later: 10 BPS * 100.
const COINBASE_MATURITY = 1000;
// Inputs per transaction: each adds ~1,100 grams of compute mass. 80 stays well inside a block.
const MAX_INPUTS = 80;
// The mempool rejects a transaction whose storage mass (KIP-9) is over the block's 500,000;
// staying under a fifth of it leaves room. It is what makes tiny outputs expensive.
const STORAGE_MASS_LIMIT = 100_000;
// Outpoints just spent stay out of the balance this long, while the node has not yet dropped them.
const PENDING_MS = 10 * 60_000;
const SOMPI = 100_000_000;

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

const WALLET_BAK = `${WALLET_FILE}.bak`;

/** The node this chain's wallet reads: that chain's own testnet node. */
function testnetNode(network) {
    const spec = testnetSpec(network);
    const client = rpcForChain(spec.chain);
    client.setUrl(`ws://${spec.service}:${ports(loadTestnetNodeConfig(spec.chain)).json}`);
    return client;
}

/** One file's wallets, or why not: missing (no wallets yet) or broken (unreadable, not JSON). */
function readFile(file) {
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
        return e.code === 'ENOENT' ? { missing: true } : { broken: `could not be read (${e.code || e.message})` };
    }
    try {
        const value = JSON.parse(raw);
        if (value && typeof value === 'object' && !Array.isArray(value)) return { value };
    } catch {
        /* below */
    }
    return { broken: 'is not valid JSON' };
}

/**
 * Every chain's wallet. Only a file that is not there at all means "none yet": one that cannot
 * be read or parsed falls back to the copy from before the last save, else is refused, so a
 * Create never writes a fresh key over keys that are still in it.
 */
function readAll() {
    const got = readFile(WALLET_FILE);
    if (got.value) return got.value;
    if (got.missing) return {};
    const bak = readFile(WALLET_BAK);
    if (bak.value) return bak.value;
    throw fail(`The testnet wallet file (conf/testnet-wallet.json) ${got.broken}. Nothing is changed until it is put right: it may still hold your keys.`, 500);
}

function writeAll(all) {
    // Each write is atomic, so the .bak is a second copy of the same keys rather than the state
    // before: a key made in the last save is in both, and a later damaged file loses nothing.
    const text = `${JSON.stringify(all, null, 2)}\n`;
    writeFileAtomic(WALLET_FILE, text, { mode: 0o600 });
    writeFileAtomic(WALLET_BAK, text, { mode: 0o600 });
}


function walletFor(network) {
    const w = readAll()[network];
    return w?.privateKey ? w : null;
}

/** Makes this chain's address. Refuses when it already has one. */
export function create(chain) {
    const network = chainParam(chain);
    const all = readAll();
    if (all[network]?.privateKey) throw fail(`There is already a ${label(network)} address.`, 409);
    const priv = K.newPrivateKey();
    const address = K.encodeAddress('kaspatest', 0, K.publicKey(priv));
    all[network] = { address, privateKey: priv.toString('hex'), createdAt: new Date().toISOString() };
    writeAll(all);
    return { network, address };
}

/** Forgets this chain's address. Its coins stay on the chain, out of reach without the key. */
export function remove(chain) {
    const network = chainParam(chain);
    const all = readAll();
    if (!all[network]) throw fail(`There is no ${label(network)} address.`, 404);
    delete all[network];
    writeAll(all);
    return { network };
}

/** The private key, for importing the address into another wallet. */
export function exportKey(chain) {
    const network = chainParam(chain);
    const w = walletFor(network);
    if (!w) throw fail(`There is no ${label(network)} address.`, 404);
    return { network, address: w.address, privateKey: w.privateKey };
}

const label = (network) => (network === 'testnet-14' ? 'Testnet 14' : 'Testnet 10');

// outpoint "txid:index" -> time it was spent here
const pending = new Map();
const keyOf = (e) => `${e.outpoint.transactionId}:${e.outpoint.index}`;

/**
 * The node's answer for this chain's address: what is spendable, what is still maturing,
 * and the UTXOs behind it. Throws with a plain reason when the node cannot answer.
 */
async function read(network, w) {
    let info;
    try {
        info = await testnetNode(network).call('getServerInfo', {});
    } catch {
        throw fail(`The ${label(network)} node is not answering. Start it under Kaspad (Testnet view, ${label(network)}).`, 503);
    }
    if (info.networkId && info.networkId !== network) {
        throw fail(`The ${label(network)} node reports ${info.networkId}, not ${network}. Try again in a minute.`, 503);
    }
    if (info.hasUtxoIndex === false) {
        throw fail('The testnet node runs without its UTXO index, so it cannot tell balances. Turn it on under Kaspad, Settings.', 503);
    }
    const { entries = [] } = await testnetNode(network).call('getUtxosByAddresses', { addresses: [w.address] });
    const daa = Number(info.virtualDaaScore ?? 0);
    const now = Date.now();
    for (const [k, at] of pending) if (now - at > PENDING_MS) pending.delete(k);
    const utxos = entries.map((e) => {
        const u = e.utxoEntry;
        const spk = typeof u.scriptPublicKey === 'string' ? u.scriptPublicKey : `${String(u.scriptPublicKey?.version ?? 0).padStart(4, '0')}${u.scriptPublicKey?.script ?? ''}`;
        return {
            txid: e.outpoint.transactionId,
            index: e.outpoint.index,
            amount: Number(u.amount),
            script: Buffer.from(spk.slice(4), 'hex'),
            mature: !u.isCoinbase || Number(u.blockDaaScore) + COINBASE_MATURITY <= daa,
            pending: pending.has(keyOf(e)),
        };
    });
    const sum = (list) => list.reduce((s, u) => s + u.amount, 0);
    const spendable = utxos.filter((u) => u.mature && !u.pending);
    return {
        synced: info.isSynced !== false,
        spendable,
        balance: {
            spendable: sum(spendable),
            maturing: sum(utxos.filter((u) => !u.mature && !u.pending)),
            pending: sum(utxos.filter((u) => u.pending)),
        },
        count: utxos.length,
    };
}

/** What the Mining tab's wallet card shows. Never throws: a node problem comes back as `error`. */
export async function status(chain) {
    const network = chainParam(chain);
    let w;
    try {
        w = walletFor(network);
    } catch (e) {
        return { network, label: label(network), address: null, error: e.message, fileProblem: true };
    }
    const out = { network, label: label(network), address: w?.address ?? null };
    if (!w) return out;
    try {
        const r = await read(network, w);
        return { ...out, synced: r.synced, balance: r.balance, utxos: r.count };
    } catch (e) {
        return { ...out, error: e.message };
    }
}

/** "1.5" KAS -> sompi, exactly. */
function parseKas(text) {
    const s = String(text ?? '').trim();
    if (!/^\d+(\.\d{1,8})?$/.test(s)) throw fail('Enter the amount in KAS, with up to 8 decimals (for example 12.5).');
    const [whole, frac = ''] = s.split('.');
    const sompi = BigInt(whole) * BigInt(SOMPI) + BigInt(frac.padEnd(8, '0'));
    if (sompi <= 0n) throw fail('The amount must be more than 0.');
    if (sompi > BigInt(Number.MAX_SAFE_INTEGER)) throw fail('That amount is too large.');
    return Number(sompi);
}

const kas = (sompi) => (sompi / SOMPI).toLocaleString('en-US', { maximumFractionDigits: 8 });

let sending = null;

/**
 * Sends `amount` KAS (or everything spendable, with `max`) to `to`, a testnet address.
 * The fee is the mempool's minimum for the transaction's mass, plus a tenth.
 */
export async function send({ to, amount, max = false, chain } = {}) {
    if (sending) throw fail('A send is already on its way. Wait for it to finish.', 409);
    sending = doSend({ to, amount, max, chain }).finally(() => {
        sending = null;
    });
    return sending;
}

async function doSend({ to, amount, max, chain }) {
    const network = chainParam(chain);
    const w = walletFor(network);
    if (!w) throw fail(`Create a ${label(network)} address first.`, 404);

    let dest;
    try {
        dest = K.decodeAddress(String(to ?? '').trim().toLowerCase());
    } catch (e) {
        throw fail(`That is not a valid address: ${e.message}.`);
    }
    if (dest.prefix !== 'kaspatest') throw fail('Send to a testnet address (kaspatest:…). Testnet coins cannot go to a mainnet address.');
    const toScript = K.scriptFor(String(to).trim().toLowerCase());
    const want = max ? null : parseKas(amount);

    const r = await read(network, w);
    // Testnet 10 waits for the node to catch up. A Testnet 14 node, on a chain few people mine,
    // often counts itself unsynced at the tip for good (the reason its miners mine regardless),
    // so there a send goes ahead: coins the node does not have yet are simply refused by it.
    if (!r.synced && network !== 'testnet-14') {
        throw fail(`The ${label(network)} node is still syncing, so its balance may be out of date. Send once it has caught up.`, 409);
    }
    const utxos = [...r.spendable].sort((a, b) => b.amount - a.amount);
    if (!utxos.length) {
        throw fail(r.balance.maturing ? 'Everything here is newly mined and still maturing: mining rewards can be spent after about 100 seconds.' : 'There is nothing to send yet.', 409);
    }

    const priv = Buffer.from(w.privateKey, 'hex');
    const ownScript = K.scriptFor(w.address);
    const build = (inputs, outputs) => ({
        inputs: inputs.map((u) => ({ txid: u.txid, index: u.index, sequence: 0, sigOpCount: 1, amount: u.amount, script: u.script })),
        outputs,
    });
    // For picking coins: the fee on compute mass, before the outputs' values are known.
    const computeFee = (inputs, outputs) => Math.ceil(K.minimumFee(build(inputs, outputs)) * 1.1);
    // The fee the mempool asks for the finished transaction: on the heaviest of its masses, the
    // KIP-9 storage mass of its outputs included, so a send with small change is not underpaid.
    const feeFor = (inputs, outputs) => {
        const storage = K.storageMass(inputs.map((u) => u.amount), outputs.map((o) => o.value));
        return Math.ceil(Math.max(K.minimumFee(build(inputs, outputs)), storage * K.RELAY_FEE_PER_GRAM) * 1.1);
    };

    let chosen;
    let outputs;
    let fee;
    if (want === null) {
        // Everything (up to MAX_INPUTS of the largest coins) to one output.
        chosen = utxos.slice(0, MAX_INPUTS);
        const total = chosen.reduce((s, u) => s + u.amount, 0);
        fee = computeFee(chosen, [{ value: 1, script: toScript }]);
        for (let i = 0; i < 8 && total > fee; i++) {
            const need = feeFor(chosen, [{ value: total - fee, script: toScript }]);
            if (need <= fee) break;
            fee = need;
        }
        if (total <= fee) throw fail(`The balance (${kas(total)} KAS) does not cover the fee (${kas(fee)} KAS).`, 409);
        outputs = [{ value: total - fee, script: toScript }];
    } else {
        chosen = [];
        let total = 0;
        for (const u of utxos) {
            if (chosen.length >= MAX_INPUTS) break;
            chosen.push(u);
            total += u.amount;
            fee = computeFee(chosen, [{ value: want, script: toScript }, { value: 1, script: ownScript }]);
            if (total >= want + fee) break;
        }
        if (total < want + fee) {
            const all = r.balance.spendable;
            throw fail(
                chosen.length >= MAX_INPUTS && all >= want + fee
                    ? `That needs more than ${MAX_INPUTS} of this address's coins in one go. Send a smaller amount, or send the maximum to this same address first to merge them.`
                    : `Not enough to send ${kas(want)} KAS plus the ${kas(fee)} KAS fee: ${kas(all)} KAS can be spent.`,
                409,
            );
        }
        // The fee again, on the real outputs: the change's storage mass can raise it.
        let change = total - want - fee;
        outputs = null;
        for (let i = 0; i < 8 && !outputs; i++) {
            const outs = [{ value: want, script: toScript }, ...(change > 0 ? [{ value: change, script: ownScript }] : [])];
            const need = feeFor(chosen, outs);
            if (need <= fee) outputs = outs;
            else {
                fee = need;
                change = total - want - fee;
                if (change < 0) break;
            }
        }
        if (!outputs) {
            // Change whose own storage mass costs more than it holds: none, and what is left is fee.
            const bare = feeFor(chosen, [{ value: want, script: toScript }]);
            if (total - want < bare) {
                throw fail(`Not enough to send ${kas(want)} KAS plus the ${kas(bare)} KAS fee: ${kas(r.balance.spendable)} KAS can be spent.`, 409);
            }
            fee = total - want;
            change = 0;
            outputs = [{ value: want, script: toScript }];
        }
        // A small change output costs a lot of storage mass (KIP-9): give it to the fee instead.
        const tooHeavy = (outs) => K.storageMass(chosen.map((u) => u.amount), outs.map((o) => o.value)) > STORAGE_MASS_LIMIT;
        if (change > 0 && tooHeavy(outputs) && !tooHeavy([outputs[0]]) && change < SOMPI) {
            outputs = [outputs[0]];
            fee += change;
        }
    }
    if (K.storageMass(chosen.map((u) => u.amount), outputs.map((o) => o.value)) > STORAGE_MASS_LIMIT) {
        throw fail('Kaspa makes very small payments expensive to store, and this one is over the limit. Send a larger amount (0.2 KAS or more is always fine).');
    }

    const tx = build(chosen, outputs);
    const transaction = K.toRpc(tx, K.signAll(tx, priv));
    let result;
    try {
        result = await testnetNode(network).call('submitTransaction', { transaction, allowOrphan: false });
    } catch (e) {
        throw fail(`The node refused the transaction: ${e.message}`, 502);
    }
    const now = Date.now();
    for (const u of chosen) pending.set(`${u.txid}:${u.index}`, now);
    return { network, txid: result.transactionId, sent: outputs[0].value, fee, to: String(to).trim().toLowerCase() };
}
