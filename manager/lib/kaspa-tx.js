import crypto from 'node:crypto';

/**
 * Just enough of Kaspa to make and sign a plain payment, with nothing but the Node standard
 * library (the manager has no npm dependencies, see its Dockerfile). Used by the testnet
 * wallet (testnet-wallet.js) on the Mining tab.
 *
 * Everything here follows rusty-kaspa v2.3.0 (and its v2.3.0-tn14.1 Testnet 14 build, which
 * changes none of it):
 * - keys and signatures: BIP340 Schnorr over secp256k1, x-only public keys. Node computes the
 *   curve points (k*G, through ECDH); the rest is arithmetic mod n.
 * - hashes: TransactionSigningHash is BLAKE2b-256 keyed with its own name. Node has no keyed or
 *   256-bit BLAKE2b, so blake2b() below implements it (checked against rusty-kaspa's vectors).
 * - transactions: version 0 (sig op counts, no covenants), SIGHASH_ALL, the native subnetwork.
 *   consensus/core/src/hashing/sighash.rs calc_schnorr_signature_hash.
 * - mass and fee: consensus/core/src/mass/mod.rs and the mempool's relay fee (100 sompi a gram).
 *
 * Each part was checked against the upstream test vectors (BLAKE2b and signing-hash vectors and
 * the sighash tests in rusty-kaspa, its address vectors, and BIP340's own vectors).
 */

// ------------------------------------------------------------------ BLAKE2b --

const MASK64 = (1n << 64n) - 1n;
const IV = [
    0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
    0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
];
const SIGMA = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
    [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
    [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
    [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
    [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
    [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
    [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
    [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
    [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
];
const rotr = (x, n) => ((x >> n) | (x << (64n - n))) & MASK64;

function compress(h, block, t, last) {
    const m = [];
    for (let i = 0; i < 16; i++) m.push(block.readBigUInt64LE(i * 8));
    const v = [...h, ...IV];
    v[12] ^= t & MASK64;
    v[13] ^= t >> 64n;
    if (last) v[14] ^= MASK64;
    const g = (a, b, c, d, x, y) => {
        v[a] = (v[a] + v[b] + x) & MASK64;
        v[d] = rotr(v[d] ^ v[a], 32n);
        v[c] = (v[c] + v[d]) & MASK64;
        v[b] = rotr(v[b] ^ v[c], 24n);
        v[a] = (v[a] + v[b] + y) & MASK64;
        v[d] = rotr(v[d] ^ v[a], 16n);
        v[c] = (v[c] + v[d]) & MASK64;
        v[b] = rotr(v[b] ^ v[c], 63n);
    };
    for (let r = 0; r < 12; r++) {
        const s = SIGMA[r % 10];
        g(0, 4, 8, 12, m[s[0]], m[s[1]]);
        g(1, 5, 9, 13, m[s[2]], m[s[3]]);
        g(2, 6, 10, 14, m[s[4]], m[s[5]]);
        g(3, 7, 11, 15, m[s[6]], m[s[7]]);
        g(0, 5, 10, 15, m[s[8]], m[s[9]]);
        g(1, 6, 11, 12, m[s[10]], m[s[11]]);
        g(2, 7, 8, 13, m[s[12]], m[s[13]]);
        g(3, 4, 9, 14, m[s[14]], m[s[15]]);
    }
    for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8];
}

/** BLAKE2b (RFC 7693) with an output length and an optional key, over one buffer. */
export function blake2b(data, { outLen = 32, key = Buffer.alloc(0) } = {}) {
    const h = [...IV];
    h[0] ^= 0x01010000n ^ (BigInt(key.length) << 8n) ^ BigInt(outLen);
    // A key is hashed as a first, zero-padded block of its own.
    const input = key.length ? Buffer.concat([key, Buffer.alloc(128 - key.length), data]) : Buffer.from(data);
    let t = 0n;
    let off = 0;
    while (input.length - off > 128) {
        t += 128n;
        compress(h, input.subarray(off, off + 128), t, false);
        off += 128;
    }
    const rest = input.subarray(off);
    t += BigInt(rest.length);
    compress(h, Buffer.concat([rest, Buffer.alloc(128 - rest.length)]), t, true);
    const out = Buffer.alloc(64);
    h.forEach((w, i) => out.writeBigUInt64LE(w, i * 8));
    return out.subarray(0, outLen);
}

const SIGNING_KEY = Buffer.from('TransactionSigningHash');
export const signingHash = (data) => blake2b(data, { key: SIGNING_KEY });

// --------------------------------------------------------------- secp256k1 --

export const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const toBig = (buf) => BigInt(`0x${Buffer.from(buf).toString('hex') || '0'}`);
const to32 = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
const sha256 = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts)).digest();
const taggedHash = (tag, ...parts) => {
    const t = sha256(Buffer.from(tag));
    return sha256(t, t, ...parts);
};

/** k*G as { x, y } (32-byte buffers). Node's ECDH does the point multiplication. */
function pointOf(k) {
    const ecdh = crypto.createECDH('secp256k1');
    ecdh.setPrivateKey(to32(k));
    const p = ecdh.getPublicKey(); // 04 || x || y
    return { x: p.subarray(1, 33), y: p.subarray(33, 65) };
}

export function newPrivateKey() {
    for (;;) {
        const k = crypto.randomBytes(32);
        const n = toBig(k);
        if (n > 0n && n < N) return k;
    }
}

/** The x-only public key (32 bytes) of a 32-byte private key. */
export function publicKey(priv) {
    const d = toBig(priv);
    if (d <= 0n || d >= N) throw new Error('invalid private key');
    return pointOf(d).x;
}

/** BIP340 Schnorr signature (64 bytes) of a 32-byte message. */
export function schnorrSign(msg, priv, aux = crypto.randomBytes(32)) {
    const d0 = toBig(priv);
    if (d0 <= 0n || d0 >= N) throw new Error('invalid private key');
    const P = pointOf(d0);
    const d = P.y[31] & 1 ? N - d0 : d0;
    const t = to32(d ^ toBig(taggedHash('BIP0340/aux', aux)));
    const k0 = toBig(taggedHash('BIP0340/nonce', t, P.x, msg)) % N;
    if (k0 === 0n) throw new Error('signing failed, try again');
    const R = pointOf(k0);
    const k = R.y[31] & 1 ? N - k0 : k0;
    const e = toBig(taggedHash('BIP0340/challenge', R.x, P.x, msg)) % N;
    return Buffer.concat([R.x, to32((k + e * d) % N)]);
}

// ---------------------------------------------------------------- addresses --

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x98f2bc8e61n, 0x79b76d99e2n, 0xf33e5fb3c4n, 0xae2eabe2a8n, 0x1e4f43e470n];

function polymod(values) {
    let c = 1n;
    for (const d of values) {
        const c0 = c >> 35n;
        c = ((c & 0x07ffffffffn) << 5n) ^ BigInt(d);
        for (let i = 0; i < 5; i++) if ((c0 >> BigInt(i)) & 1n) c ^= GEN[i];
    }
    return c ^ 1n;
}
const prefixValues = (prefix) => [...prefix].map((ch) => ch.charCodeAt(0) & 0x1f);

function convertBits(data, from, to, pad) {
    let acc = 0;
    let bits = 0;
    const out = [];
    const maxv = (1 << to) - 1;
    for (const value of data) {
        acc = (acc << from) | value;
        bits += from;
        while (bits >= to) {
            bits -= to;
            out.push((acc >> bits) & maxv);
        }
    }
    if (pad && bits) out.push((acc << (to - bits)) & maxv);
    else if (!pad && (bits >= from || ((acc << (to - bits)) & maxv))) throw new Error('bad padding');
    return out;
}

// Address versions: 0 Schnorr public key (32 bytes), 1 ECDSA public key (33), 8 script hash (32).
const PAYLOAD_LEN = { 0: 32, 1: 33, 8: 32 };

export function encodeAddress(prefix, version, payload) {
    const data = convertBits([version, ...payload], 8, 5, true);
    const checksum = polymod([...prefixValues(prefix), 0, ...data, 0, 0, 0, 0, 0, 0, 0, 0]);
    const check = [];
    for (let i = 7; i >= 0; i--) check.push(Number((checksum >> BigInt(i * 5)) & 31n));
    return `${prefix}:${[...data, ...check].map((d) => CHARSET[d]).join('')}`;
}

/** { prefix, version, payload } of a valid address, or throws. */
export function decodeAddress(address) {
    const text = String(address).trim();
    if (text !== text.toLowerCase()) throw new Error('addresses are lower case');
    const [prefix, body, extra] = text.split(':');
    if (extra !== undefined || !prefix || !body || body.length < 9) throw new Error('not an address');
    const values = [...body].map((ch) => {
        const i = CHARSET.indexOf(ch);
        if (i < 0) throw new Error(`"${ch}" cannot be in an address`);
        return i;
    });
    if (polymod([...prefixValues(prefix), 0, ...values]) !== 0n) throw new Error('the checksum does not match: check for a typo');
    const bytes = convertBits(values.slice(0, -8), 5, 8, false);
    const [version, ...payload] = bytes;
    if (PAYLOAD_LEN[version] !== payload.length) throw new Error('unknown address type');
    return { prefix, version, payload: Buffer.from(payload) };
}

/** The locking script an address pays to (script public key version 0). */
export function scriptFor(address) {
    const { version, payload } = decodeAddress(address);
    if (version === 0) return Buffer.concat([Buffer.from([0x20]), payload, Buffer.from([0xac])]); // OP_CHECKSIG
    if (version === 1) return Buffer.concat([Buffer.from([0x21]), payload, Buffer.from([0xab])]); // OP_CHECKSIGECDSA
    return Buffer.concat([Buffer.from([0xaa, 0x20]), payload, Buffer.from([0x87])]); // OP_BLAKE2B .. OP_EQUAL
}

// -------------------------------------------------------------- transactions --

const SIGHASH_ALL = 0x01;
const u8 = (n) => Buffer.from([n]);
const u16 = (n) => {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(n);
    return b;
};
const u32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
};
const u64 = (n) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(n));
    return b;
};
const varBytes = (buf) => Buffer.concat([u64(buf.length), buf]);
const ZERO32 = Buffer.alloc(32);
const NATIVE_SUBNETWORK = Buffer.alloc(20);

/*
 * A transaction here: { inputs: [{ txid (hex), index, sequence, sigOpCount, amount, script (Buffer) }],
 * outputs: [{ value, script (Buffer) }] }, version 0, lock time 0, native subnetwork, no payload.
 * Inputs carry the spent entry's amount and script, which the signature commits to.
 */
const outputBytes = (o) => Buffer.concat([u64(o.value), u16(0), varBytes(o.script)]);

/** The Schnorr signature hash of input `i` (SIGHASH_ALL, version 0). */
export function sighash(tx, i) {
    const ins = tx.inputs;
    const prevOuts = signingHash(Buffer.concat(ins.flatMap((x) => [Buffer.from(x.txid, 'hex'), u32(x.index)])));
    const sequences = signingHash(Buffer.concat(ins.map((x) => u64(x.sequence))));
    const sigOps = signingHash(Buffer.concat(ins.map((x) => u8(x.sigOpCount))));
    const outputs = signingHash(Buffer.concat(tx.outputs.map(outputBytes)));
    const input = ins[i];
    return signingHash(
        Buffer.concat([
            u16(0), // version
            prevOuts,
            sequences,
            sigOps,
            Buffer.from(input.txid, 'hex'),
            u32(input.index),
            u16(0), // spent script's version
            varBytes(input.script),
            u64(input.amount),
            u64(input.sequence),
            u8(input.sigOpCount),
            outputs,
            u64(0), // lock time
            NATIVE_SUBNETWORK,
            u64(0), // gas
            ZERO32, // payload hash: native and empty
            u8(SIGHASH_ALL),
        ]),
    );
}

/** Signs every input with `priv` (all of them pay to its own key). Returns the signature scripts. */
export function signAll(tx, priv) {
    return tx.inputs.map((_, i) => {
        const sig = schnorrSign(sighash(tx, i), priv);
        return Buffer.concat([u8(0x41), sig, u8(SIGHASH_ALL)]); // OP_DATA_65 <sig || hash type>
    });
}

// Each signature script is OP_DATA_65 + 64-byte signature + hash type.
const SIG_SCRIPT_LEN = 66;

/** Compute and transient mass of a signed transaction (mass/mod.rs calc_non_contextual_masses). */
export function masses(tx) {
    const inputSize = 32 + 4 + 8 + SIG_SCRIPT_LEN + 8;
    const outputSize = (o) => 8 + 2 + 8 + o.script.length;
    const size = 2 + 8 + tx.inputs.length * inputSize + 8 + tx.outputs.reduce((s, o) => s + outputSize(o), 0) + 8 + 20 + 8 + 32 + 8;
    const spk = tx.outputs.reduce((s, o) => s + 2 + o.script.length, 0);
    const sigOps = tx.inputs.reduce((s, x) => s + x.sigOpCount, 0);
    return { compute: size + spk * 10 + sigOps * 1000, transient: size * 4 };
}

// Mainnet and both testnets: compute 500,000, transient 1,000,000, so transient counts half.
const TRANSIENT_COFACTOR = 0.5;
// The mempool's minimum relay fee, in sompi per gram (100,000 per kilogram).
export const RELAY_FEE_PER_GRAM = 100;

/** The lowest fee the mempool relays this transaction for. */
export function minimumFee(tx) {
    const m = masses(tx);
    return Math.max(m.compute, Math.ceil(m.transient * TRANSIENT_COFACTOR)) * RELAY_FEE_PER_GRAM;
}

const STORAGE_MASS_PARAMETER = 10n ** 12n; // SOMPI_PER_KASPA * 10_000

/** KIP-9 storage mass, for standard scripts (one storage unit each). */
export function storageMass(inputAmounts, outputValues) {
    const harmonic = (values) => values.reduce((s, v) => s + STORAGE_MASS_PARAMETER / BigInt(v), 0n);
    const outs = harmonic(outputValues);
    const relaxed = outputValues.length === 1 || inputAmounts.length === 1 || (outputValues.length === 2 && inputAmounts.length === 2);
    let ins;
    if (relaxed) {
        ins = harmonic(inputAmounts);
    } else {
        const sum = inputAmounts.reduce((s, v) => s + BigInt(v), 0n);
        let mean = sum / BigInt(inputAmounts.length);
        if (mean < 1n) mean = 1n;
        ins = BigInt(inputAmounts.length) * (STORAGE_MASS_PARAMETER / mean);
    }
    return Number(outs > ins ? outs - ins : 0n);
}

/** The transaction as wRPC (JSON) submitTransaction takes it. */
export function toRpc(tx, signatureScripts) {
    return {
        version: 0,
        inputs: tx.inputs.map((x, i) => ({
            previousOutpoint: { transactionId: x.txid, index: x.index },
            signatureScript: signatureScripts[i].toString('hex'),
            sequence: x.sequence,
            sigOpCount: x.sigOpCount,
            computeBudget: 0,
        })),
        outputs: tx.outputs.map((o) => ({ value: o.value, scriptPublicKey: `0000${o.script.toString('hex')}` })),
        lockTime: 0,
        subnetworkId: NATIVE_SUBNETWORK.toString('hex'),
        gas: 0,
        payload: '',
        // The node works the storage mass out itself.
        mass: 0,
    };
}
