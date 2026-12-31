/**
 * Minimal client for kaspad's wRPC JSON endpoint.
 *
 * The wire format comes from workflow-rpc's JSON protocol:
 *   request  {"id": <n>, "method": "getInfo", "params": {...}}
 *   response {"id": <n>, "method": "getInfo", "params": {...}}
 *            {"id": <n>, "method": "getInfo", "error": {code, message, data}}
 * Method names are the camelCase form of the RpcApiOps variants, and payloads
 * are the plain serde representation of the Rpc*Request / Rpc*Response types.
 *
 * Uses the global WebSocket shipped with Node 22 so the manager stays
 * dependency free.
 */

const CONNECT_TIMEOUT_MS = 6000;
const CALL_TIMEOUT_MS = 8000;

export class RpcError extends Error {
    constructor(message) {
        super(message);
        this.name = 'RpcError';
    }
}

class WrpcClient {
    #url = null;
    #socket = null;
    #connecting = null;
    // The socket #connecting waits on. A socket's late events (the close of one replaced by
    // setUrl, or of one that timed out) must touch only that socket, never its successor.
    #connectingSocket = null;
    #nextId = 1;
    #pending = new Map();

    setUrl(url) {
        if (url === this.#url) return;
        this.#url = url;
        this.#teardown(new RpcError('rpc endpoint changed'));
    }

    #teardown(reason) {
        const socket = this.#socket;
        const opening = this.#connectingSocket;
        this.#socket = null;
        this.#connecting = null;
        this.#connectingSocket = null;
        for (const { reject, timer } of this.#pending.values()) {
            clearTimeout(timer);
            reject(reason);
        }
        this.#pending.clear();
        for (const s of [socket, opening]) {
            try {
                s?.close();
            } catch {
                /* already closing */
            }
        }
    }

    #connect() {
        if (this.#socket?.readyState === WebSocket.OPEN) return Promise.resolve(this.#socket);
        if (this.#connecting) return this.#connecting;

        this.#connecting = new Promise((resolve, reject) => {
            let socket;
            try {
                socket = new WebSocket(this.#url);
            } catch (err) {
                this.#connecting = null;
                this.#connectingSocket = null;
                reject(new RpcError(`cannot open ${this.#url}: ${err.message}`));
                return;
            }

            this.#connectingSocket = socket;
            const stillConnecting = () => this.#connectingSocket === socket;
            const abandon = () => {
                if (!stillConnecting()) return false;
                this.#connecting = null;
                this.#connectingSocket = null;
                return true;
            };

            const timer = setTimeout(() => {
                try {
                    socket.close();
                } catch {
                    /* noop */
                }
                abandon();
                reject(new RpcError(`timed out connecting to ${this.#url}`));
            }, CONNECT_TIMEOUT_MS);

            socket.addEventListener('open', () => {
                clearTimeout(timer);
                // Given up on already (timed out, or the endpoint changed): not ours to keep.
                if (!abandon()) {
                    try {
                        socket.close();
                    } catch {
                        /* noop */
                    }
                    return;
                }
                this.#socket = socket;
                resolve(socket);
            });

            socket.addEventListener('message', (event) => {
                let msg;
                try {
                    msg = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString());
                } catch {
                    return;
                }
                // Notifications arrive without an id; we do not subscribe to any.
                if (msg.id === undefined || msg.id === null) return;
                const entry = this.#pending.get(msg.id);
                if (!entry) return;
                this.#pending.delete(msg.id);
                clearTimeout(entry.timer);
                if (msg.error) entry.reject(new RpcError(msg.error.message || JSON.stringify(msg.error)));
                else entry.resolve(msg.params ?? {});
            });

            socket.addEventListener('error', () => {
                clearTimeout(timer);
                if (abandon()) reject(new RpcError(`websocket error talking to ${this.#url}`));
            });

            socket.addEventListener('close', () => {
                clearTimeout(timer);
                // Only the connection in use ends the calls waiting on it.
                if (socket === this.#socket) this.#teardown(new RpcError('rpc connection closed'));
                else if (abandon()) reject(new RpcError(`rpc connection to ${this.#url} closed while opening`));
            });
        });

        return this.#connecting;
    }

    async call(method, params = {}, timeoutMs = CALL_TIMEOUT_MS) {
        if (!this.#url) throw new RpcError('rpc endpoint not configured');
        const socket = await this.#connect();
        const id = this.#nextId++;

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#pending.delete(id);
                reject(new RpcError(`rpc call ${method} timed out`));
            }, timeoutMs);
            this.#pending.set(id, { resolve, reject, timer });
            try {
                socket.send(JSON.stringify({ id, method, params }));
            } catch (err) {
                clearTimeout(timer);
                this.#pending.delete(id);
                reject(new RpcError(`failed to send ${method}: ${err.message}`));
            }
        });
    }

    close() {
        this.#teardown(new RpcError('client closed'));
    }
}

export const rpc = new WrpcClient();
// The testnet nodes run beside mainnet; the Testnet view reads them here: kaspad-testnet
// (Testnet 10) through rpcTestnet, kaspad-testnet14 (Testnet 14) through rpcTestnet14.
export const rpcTestnet = new WrpcClient();
export const rpcTestnet14 = new WrpcClient();
/** The client for a testnet chain's node. */
export const rpcForChain = (chain) => (chain === 'testnet-14' ? rpcTestnet14 : rpcTestnet);

/**
 * Collects everything the dashboard shows in one shot. Each call is optional --
 * a node that is still opening its database answers nothing, and the UI should
 * show "starting" rather than an error page.
 */
export async function nodeSnapshot(client = rpc) {
    const out = {
        reachable: false,
        info: null,
        dag: null,
        sync: null,
        peers: null,
        sinkBlueScore: null,
        pruningPointBlueScore: null,
        error: null,
    };
    try {
        out.info = await client.call('getInfo', {});
        out.reachable = true;
    } catch (err) {
        out.error = err.message;
        return out;
    }
    const optional = [
        ['dag', 'getBlockDagInfo'],
        ['sync', 'getSyncStatus'],
        ['peers', 'getConnectedPeerInfo'],
        ['sinkBlueScore', 'getSinkBlueScore'],
    ];
    await Promise.all(
        optional.map(async ([key, method]) => {
            try {
                out[key] = await client.call(method, {});
            } catch {
                out[key] = null;
            }
        }),
    );
    out.pruningPointBlueScore = await pruningPointBlueScore(client, out.dag?.pruningPointHash);
    return out;
}

/**
 * The pruning point's blue score, which getBlockDagInfo does not carry: it only
 * names the block. Reading the header for it costs one extra round trip, but
 * the pruning point only moves every twelve hours or so, so the answer is kept
 * against its hash and the call really happens about twice a day.
 */
// Asked of the node the hash came from, and kept per node: asking mainnet for
// a testnet block failed on every testnet poll, and one shared cache had each
// network evict the other's answer.
const pruningPointCache = new WeakMap();

async function pruningPointBlueScore(client, hash) {
    if (!hash) return null;
    const cached = pruningPointCache.get(client);
    if (cached?.hash === hash) return cached.blueScore;
    try {
        const res = await client.call('getBlock', { hash, includeTransactions: false });
        const score = Number(res?.block?.header?.blueScore ?? res?.header?.blueScore);
        if (!Number.isFinite(score)) return null;
        pruningPointCache.set(client, { hash, blueScore: score });
        return score;
    } catch {
        return null;
    }
}
