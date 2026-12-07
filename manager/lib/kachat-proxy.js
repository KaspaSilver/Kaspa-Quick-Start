/**
 * Pass-through to the K-Digital-Freedom-Indexer's admin API.
 *
 * The panel used to frame upstream's own dashboard page, which meant rewriting
 * its HTML so its absolute `/api/...` calls did not land on this panel instead.
 * The dashboard is now built natively here, so none of that is needed: what
 * crosses this boundary is JSON, and the panel's own KaChat screens are the
 * only thing that calls it.
 *
 * kachat-admin has no login of its own and listens on the kaspa network
 * (kachat/run-admin.sh binds 0.0.0.0:3081 so the panel can reach it), where
 * every other container can reach it too. What protects it is ADMIN_TOKEN: the
 * panel generates it (KACHAT_ADMIN_TOKEN in .env), compose hands it to both
 * indexers, and only this proxy sends it, after the panel's own sign-in. Its
 * port is never published on the host.
 */

import { once } from 'node:events';

import { readEnvFile } from './store.js';

const ADMIN_ORIGIN = process.env.KACHAT_ADMIN_ORIGIN || 'http://kachat-app:3081';
export const MOUNT = '/kachat';
// The testnet-10 indexer's admin API, for the Testnet view's Indexer tab. A separate
// mount so nothing the Testnet view does can reach the mainnet indexer.
const TESTNET_ADMIN_ORIGIN = process.env.KACHAT_TESTNET_ADMIN_ORIGIN || 'http://kachat-app-testnet:3081';
export const TESTNET_MOUNT = '/kachat-testnet';

/** Headers that describe a hop, not the payload, and must not be forwarded. */
const HOP_BY_HOP = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'content-encoding',
    'content-length',
]);

/**
 * Set on every answer, whatever the indexer sent. These answers come from this panel's origin,
 * so one the browser rendered as a page (HTML from an error, a name echoed back) would run
 * with the panel's cookie. Nothing here is meant to be rendered: JSON is read by the page's
 * own code and anything else is a download.
 */
const SAFE_HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
};

/** Ours instead of the indexer's, or never passed on: the indexer has no cookie to set here. */
const REPLACED = new Set(['content-type', 'content-security-policy', 'x-content-type-options', 'set-cookie', 'set-cookie2']);

// How long to wait for the indexer to start answering. Not for the whole answer: a large chat
// export streams for longer than that, and was cut off half way (audit S8). These few answer
// only once the work is done (an import read in full, a purge or reindex), so they get longer.
const HEADERS_MS = 120_000;
const SLOW_HEADERS_MS = 30 * 60_000;
const SLOW = /^\/api\/(chat-export|chat-import|chat\/purge|word-filter\/purge|kaposts\/reindex)(\/|$)/;
// Once it is answering, only an indexer that sends nothing at all for this long is given up on.
const IDLE_MS = 5 * 60_000;

const adminToken = () => String(readEnvFile().KACHAT_ADMIN_TOKEN || '').trim();

export const handle = (req, res, url) => proxy(req, res, url, MOUNT, ADMIN_ORIGIN);
export const handleTestnet = (req, res, url) => proxy(req, res, url, TESTNET_MOUNT, TESTNET_ADMIN_ORIGIN);

async function proxy(req, res, url, mount, origin) {
    const target = url.pathname.slice(mount.length) || '/';

    // Only the API is reachable. Upstream's own page is no longer served through
    // here, and nothing else on that port should be exposed by accident.
    if (!target.startsWith('/api/')) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', ...SAFE_HEADERS });
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
    }

    const upstream = `${origin}${target}${url.search}`;

    let body;
    if (!['GET', 'HEAD'].includes(req.method)) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        body = Buffer.concat(chunks);
    }

    const abort = new AbortController();
    let timer = setTimeout(() => abort.abort(new Error('timed out')), SLOW.test(target) ? SLOW_HEADERS_MS : HEADERS_MS);
    let response;
    try {
        response = await fetch(upstream, {
            method: req.method,
            headers: {
                // Only what the API actually needs; this panel's session cookie
                // has no business reaching the indexer.
                ...(req.headers['content-type'] ? { 'content-type': req.headers['content-type'] } : {}),
                ...(req.headers.accept ? { accept: req.headers.accept } : {}),
                // Read live, so a token generated at boot is sent without a restart.
                ...(adminToken() ? { 'x-admin-token': adminToken() } : {}),
            },
            body,
            redirect: 'manual',
            signal: abort.signal,
        });
    } catch (err) {
        clearTimeout(timer);
        // A shape the panel can read, so every KaChat screen can say "not
        // running yet" rather than failing to parse an error page.
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', ...SAFE_HEADERS });
        res.end(JSON.stringify({ error: `The K-Digital-Freedom-Indexer is not answering: ${err.message}`, unreachable: true }));
        return;
    }
    clearTimeout(timer);

    const headers = {};
    for (const [key, value] of response.headers) {
        const name = key.toLowerCase();
        if (!HOP_BY_HOP.has(name) && !REPLACED.has(name)) headers[key] = value;
    }
    // JSON stays JSON; anything else (the chat export) goes out as bytes to save, never as a
    // type the browser would render.
    const type = response.headers.get('content-type') || '';
    headers['Content-Type'] = /^application\/([\w.+-]+\+)?json\b/i.test(type) ? 'application/json; charset=utf-8' : 'application/octet-stream';
    Object.assign(headers, SAFE_HEADERS);

    res.writeHead(response.status, headers);
    if (response.body) {
        // The browser gone (a download cancelled): stop reading, so the indexer stops sending.
        res.on('close', () => !res.writableFinished && abort.abort(new Error('the browser went away')));
        const reader = response.body.getReader();
        try {
            for (;;) {
                timer = setTimeout(() => abort.abort(new Error('the indexer stopped sending')), IDLE_MS);
                const { done, value } = await reader.read();
                clearTimeout(timer);
                if (done) break;
                // Waits for the browser to take it, so a large export is not held in memory.
                if (!res.write(Buffer.from(value))) await Promise.race([once(res, 'drain'), once(res, 'close')]);
            }
        } catch {
            clearTimeout(timer);
            // Cut, not ended: the headers are gone, and an answer ended normally here would
            // hand the browser half an export as if it were the whole file. A cut connection
            // is what makes the download fail, and say so.
            res.destroy();
            return;
        }
    }
    res.end();
}
