import { qrSvg } from './qr.js';

const $ = (id) => document.getElementById(id);
const el = (sel, root = document) => root.querySelector(sel);

// The QR is generated from the address already in the markup rather than from a
// second copy of it here. There is then no way for the code and the text under
// it to disagree, which for an address is the failure that matters.
{
    const shown = el('#donate-card .addr');
    if (shown) $('donate-qr').innerHTML = qrSvg(shown.textContent.trim(), { title: 'Kaspa donation address' });
}

// ------------------------------------------------------------------- api ---

/**
 * A poller that never stacks: while the previous call is still waiting, the next tick is
 * skipped. A slow /api/status (a node restarting) used to start a new request every few
 * seconds until the browser's six connections per origin were all taken, and every click
 * queued behind them, so the panel looked frozen (docs/HANDOFF-PANEL-STATUS-SPEED.md).
 */
// Overview's live BlockDAG view (see setDagView); here so selectTab can reach it at any point.
const dag = { blocks: new Map(), reds: new Set(), next: null, active: false, timer: null, frame: null, view: null, arrivals: [] };

function noOverlap(fn) {
    let running = false;
    return async (...args) => {
        if (running) return;
        running = true;
        try {
            return await fn(...args);
        } finally {
            running = false;
        }
    };
}

async function api(path, { method = 'GET', body, headers = {} } = {}) {
    const res = await fetch(path, {
        method,
        headers: body ? { 'Content-Type': 'application/json', ...headers } : headers,
        body: body ? JSON.stringify(body) : undefined,
    });
    let data = {};
    try {
        data = await res.json();
    } catch {
        /* empty body */
    }
    if (res.status === 401) {
        // Signed out while the panel was open (Sign out everywhere, a new password): start
        // the page over, so no stream, timer or secret it had loaded lives on behind the form.
        if (!$('app').classList.contains('hidden')) location.reload();
        // With no password set yet, everything answers 401: stay on (or return to) the
        // set-password screen rather than offering a sign-in nobody can complete.
        else if (needsSetup) showFirstRun();
        else showLogin();
        throw new Error('Not signed in.');
    }
    if (!res.ok) {
        const detail = Array.isArray(data.details) ? `\n• ${data.details.join('\n• ')}` : '';
        throw new Error(`${data.error || res.statusText}${detail}`);
    }
    // Saved, but something that should have followed did not (the tunnel's gRPC route,
    // say). Said wherever it was asked from, since every caller would otherwise drop it.
    if (Array.isArray(data.warnings) && data.warnings.length) toast(data.warnings.join(' '), 'bad');
    return data;
}

// How this browser reached the panel, from the server's point of view: whether
// the request came through the reverse proxy, and the panel's own direct address
// to fall back on. Set once from /api/session. Used to warn before stopping the
// proxy would disconnect the very page asking for it.
let panelAccess = { viaProxy: false, directUrl: '' };

// No admin password is set yet (from /api/session): the panel only shows the screen to set
// one, and a 401 from any background request must not flip it to the sign-in screen.
let needsSetup = false;

let toastTimer;
function toast(message, kind = '') {
    const node = $('toast');
    node.textContent = message;
    node.className = `toast ${kind}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.add('hidden'), kind === 'bad' ? 8000 : 3500);
}

function debounce(fn, ms) {
    let timer;
    return (...args) => {
        clearTimeout(timer);
        timer = setTimeout(() => fn(...args), ms);
    };
}

const fmtNum = (n) => (n === null || n === undefined || n === '' ? '–' : Number(n).toLocaleString());

// Worker names, wallets and block hashes come from whatever a miner sent, so
// they are untrusted input on their way into innerHTML.
const escapeHtml = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Every Kaspa address the panel shows reads kaspa:xxxx...xxxx: the prefix, then the first and
// last four. The whole address stays in the tooltip or behind Copy.
function kasShort(addr) {
    const s = String(addr ?? '');
    const m = /^([a-z]+):([a-z0-9]{12,})$/.exec(s);
    return m ? `${m[1]}:${m[2].slice(0, 4)}...${m[2].slice(-4)}` : s;
}

// Posts name their author by public key. A K account's address is that key's x-only part
// (the 02/03 dropped) as a version-0 address, which is how the indexer matches the two.
const KAS_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const KAS_GENERATORS = [0x98f2bc8e61n, 0x79b76d99e2n, 0xf33e5fb3c4n, 0xae2eabe2a8n, 0x1e4f43e470n];

function kasPolymod(values) {
    let c = 1n;
    for (const d of values) {
        const c0 = c >> 35n;
        c = ((c & 0x07ffffffffn) << 5n) ^ BigInt(d);
        for (let i = 0; i < 5; i += 1) if ((c0 >> BigInt(i)) & 1n) c ^= KAS_GENERATORS[i];
    }
    return c ^ 1n;
}

/** The Kaspa address of a public key in hex, on the network on screen; '' when it isn't one. */
function pubkeyAddress(hex) {
    const x = /^(?:0[23])?([0-9a-f]{64})$/.exec(String(hex ?? '').toLowerCase());
    if (!x) return '';
    const hrp = networkView === 'testnet' ? 'kaspatest' : 'kaspa';
    const data = [];
    let acc = 0;
    let bits = 0;
    for (const b of [0, ...x[1].match(/../g).map((h) => parseInt(h, 16))]) {
        acc = ((acc << 8) | b) & 0xfff;
        bits += 8;
        while (bits >= 5) {
            bits -= 5;
            data.push((acc >> bits) & 31);
        }
    }
    if (bits) data.push((acc << (5 - bits)) & 31);
    const mod = kasPolymod([...[...hrp].map((c) => c.charCodeAt(0) & 31), 0, ...data, 0, 0, 0, 0, 0, 0, 0, 0]);
    const sum = Array.from({ length: 8 }, (_, i) => Number((mod >> BigInt(5 * (7 - i))) & 31n));
    return `${hrp}:${[...data, ...sum].map((v) => KAS_CHARSET[v]).join('')}`;
}

// .kachat names of the addresses on screen, from the panel's /api/names/identities: address ->
// { label, at }, label null for none. Kept for ten minutes, a miss for two, so the 8-second
// refreshes draw names straight away and ask only for addresses not seen lately.
const kasNames = new Map();
const kasNamesWanted = new Set();
let kasNamesTimer = null;

function kasName(address) {
    const kept = kasNames.get(address);
    const fresh = kept && Date.now() - kept.at < (kept.label ? 10 : 2) * 60_000;
    if (!fresh) {
        kasNamesWanted.add(address);
        kasNamesTimer ??= setTimeout(fetchKasNames, 0);
    }
    return kept?.label || '';
}

/** One request per network for every address the last render wanted, then the names drawn in. */
async function fetchKasNames() {
    kasNamesTimer = null;
    const wanted = [...kasNamesWanted];
    kasNamesWanted.clear();
    for (const net of ['mainnet', 'testnet']) {
        const list = wanted.filter((a) => a.startsWith('kaspatest:') === (net === 'testnet')).slice(0, 200);
        if (!list.length) continue;
        let names;
        try {
            names = (await api(`/api/names/identities?net=${net}`, { method: 'POST', body: { addresses: list } })).names ?? {};
        } catch {
            continue;
        }
        const now = Date.now();
        for (const a of list) if (a in names) kasNames.set(a, { label: names[a], at: now });
    }
    for (const el of document.querySelectorAll('[data-name-for]')) {
        const label = kasNames.get(el.dataset.nameFor)?.label;
        if (label && el.textContent !== label) el.textContent = label;
    }
}

/**
 * An author's cell: Copy, then the author's .kachat name, or the short address when it has
 * none (the whole address in its tooltip either way). Copy always copies the address, so it
 * can be pasted into Block or Time out. `link` makes the text a link with those attributes.
 */
function addrCell(address, link = '') {
    if (!address) return '<td class="muted">–</td>';
    const a = escapeHtml(address);
    const text = escapeHtml(kasName(address) || kasShort(address));
    const tag = link ? 'a' : 'span';
    return `<td class="mono addr-cell"><button type="button" class="copy-btn" data-copy="${a}" aria-label="Copy the address">Copy</button><${tag}${
        link ? ` href="#" ${link}` : ` title="${a}"`
    } data-name-for="${a}">${text}</${tag}></td>`;
}

function fmtBytes(text) {
    if (!text) return '–';
    return text; // docker already reports a human-readable size
}

// Binary units, because that is what a filesystem and a kernel both report:
// a "16 GB" stick of RAM is 16 GiB, and rendering it as 17.2 GB to be decimally
// correct only makes people think something is missing.
function fmtSize(bytes) {
    if (bytes === null || bytes === undefined || !Number.isFinite(Number(bytes))) return '–';
    let value = Number(bytes);
    const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    // Sub-10 values keep a decimal so a bar that is creeping still visibly moves.
    return `${value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

function fmtUptime(seconds) {
    if (!Number.isFinite(Number(seconds))) return '–';
    const secs = Math.max(0, Math.floor(Number(seconds)));
    const d = Math.floor(secs / 86400);
    const h = Math.floor((secs % 86400) / 3600);
    const m = Math.floor((secs % 3600) / 60);
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    return `${m}m`;
}

function fmtDuration(iso) {
    if (!iso || iso.startsWith('0001')) return '–';
    const secs = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    const d = Math.floor(secs / 86400);
    const h = Math.floor((secs % 86400) / 3600);
    const m = Math.floor((secs % 3600) / 60);
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    return `${m}m`;
}

// ------------------------------------------------------------------ auth ---

function showLogin() {
    $('login').classList.remove('hidden');
    $('firstrun').classList.add('hidden');
    $('app').classList.add('hidden');
    stopPolling();
}

function showApp() {
    $('login').classList.add('hidden');
    $('firstrun').classList.add('hidden');
    $('app').classList.remove('hidden');
    // The heading is static markup until something navigates; seed it from
    // whichever entry starts active so it is not stale on first paint.
    $('page-title').textContent = document.querySelector('.nav-item.active .label').textContent;
    // Tab-scoped pollers are started by selectTab, which nothing has called
    // yet on first paint. Read the landing tab out of the markup rather than
    // naming it here, so moving which one starts active cannot leave its page
    // sitting empty until someone navigates away and back.
    setHostPolling(document.querySelector('.nav-item.active')?.dataset.tab === 'overview');
    setDagView(document.querySelector('.nav-item.active')?.dataset.tab === 'overview');
    startPolling();
    // A remembered Testnet view hides Kaspad's mainnet-only sub-tabs from the start.
    applyKaspadSubtabsForView();
    loadSettings();
    loadProxies();
    loadMining();
    loadApps();
    loadKassigner();
    connectJobs();
    connectLogs();
    startPanelNotice();
}

$('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const err = $('login-error');
    err.hidden = true;
    try {
        await api('/api/login', { method: 'POST', body: { password: $('login-password').value } });
        $('login-password').value = '';
        // Shown with the eye, it would still be shown at the next sign-in.
        hidePasswords();
        showApp();
    } catch (e) {
        // 409: no password is set yet (e.g. it was cleared from .env), so set one instead.
        if (/No password is set yet/.test(e.message)) {
            needsSetup = true;
            showFirstRun();
            return;
        }
        err.textContent = e.message;
        err.hidden = false;
    }
});

$('logout').addEventListener('click', async () => {
    await fetch('/api/logout', { method: 'POST' });
    // A fresh page rather than hiding this one: its log streams, timers and anything it
    // showed (a revealed key, the Nextcloud password) go with it.
    location.reload();
});

// --- first run: set the admin password on the panel, not in the terminal ---

// Where the one-time setup code is (Docker Desktop only), from the last /api/session read.
let setupCodeFile = '';

function applySetupCode(file) {
    setupCodeFile = file || '';
    $('firstrun-code-row').hidden = !setupCodeFile;
    $('firstrun-code').required = Boolean(setupCodeFile);
    $('firstrun-code-file').textContent = setupCodeFile;
}

// `known`: the caller has just read /api/session, so where the code is is already set.
function showFirstRun(known = false) {
    const arriving = $('firstrun').classList.contains('hidden');
    $('firstrun').classList.remove('hidden');
    $('login').classList.add('hidden');
    $('app').classList.add('hidden');
    stopPolling();
    applySetupCode(setupCodeFile);
    // Reached from the sign-in form too (no password set since the page loaded), when the
    // session read at load said nothing about a code: asked again, or the code field was
    // missing and the server refused the password without it. Plain fetch: api() sends a 401
    // back here.
    if (arriving && !known) {
        fetch('/api/session')
            .then((res) => (res.ok ? res.json() : null))
            .then((s) => {
                if (s?.needsSetup) applySetupCode(s.setupCodeFile);
            })
            .catch(() => {});
    }
}

$('firstrun-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const err = $('firstrun-error');
    err.hidden = true;
    const password = $('firstrun-password').value;
    const repeat = $('firstrun-repeat').value;
    if (password.length < 8) {
        err.textContent = 'Use at least 8 characters.';
        err.hidden = false;
        return;
    }
    if (password !== repeat) {
        err.textContent = 'The two passwords are not the same.';
        err.hidden = false;
        return;
    }
    const btn = event.target.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
        // No `current`: this only runs when none is set. The response carries a
        // session cookie and the password is in force at once (auth reads it live
        // from .env), so there is no restart to wait on -- just reload into the
        // panel, already signed in.
        const code = $('firstrun-code-row').hidden ? undefined : $('firstrun-code').value.trim();
        await api('/api/auth/password', { method: 'POST', body: { password, code } });
        const status = $('firstrun-status');
        status.hidden = false;
        status.textContent = 'Password set. Opening the panel…';
        location.reload();
    } catch (e) {
        err.textContent = e.message;
        err.hidden = false;
        btn.disabled = false;
    }
});


// --------------------------------------------------------- navigation ---

const SIDEBAR_KEY = 'kaspa-node-sidebar';
const MOBILE = () => window.matchMedia('(max-width: 860px)').matches;

// Why the node-dependent sections are locked, or null when they are open.
let lockReason = 'Waiting for the node…';

function selectTab(name) {
    let title = name;
    for (const item of document.querySelectorAll('.nav-item')) {
        const active = item.dataset.tab === name;
        item.classList.toggle('active', active);
        // The row carries the highlight so it wraps the switch too.
        item.closest('.nav-row')?.classList.toggle('active', active);
        if (active) title = el('.label', item).textContent;
    }
    // The System screens live in the top banner, on every page (no sidebar row).
    for (const item of document.querySelectorAll('.sys-item')) {
        const active = item.dataset.tab === name;
        item.classList.toggle('active', active);
        if (active) title = item.title;
    }
    for (const tab of document.querySelectorAll('.tab')) {
        tab.classList.toggle('active', tab.id === `tab-${name}`);
    }
    $('page-title').textContent = title;
    // Mining stats are only polled while that tab is on screen.
    setMiningPolling(name === 'mining');
    // Same for the machine's own disk/memory figures.
    setHostPolling(name === 'overview');
    setDagView(name === 'overview');
    // The KaChat panels do the same, and each one loads only itself.
    setKachatPolling(name === 'kachat');
    // A section's log streams only while it is on screen.
    syncSvcLog();
    // Read on arrival rather than polled: nothing on it changes by itself.
    if (name === 'global') {
        loadGlobal().catch(() => {});
        // Updates is the first sub-tab, so its app list starts on arrival too.
        setGlobalAppUpdates(!!$('sub-global-update')?.classList.contains('active'));
    }
    setUpdateQueueView(name === 'queue');
    if (name === 'bot') loadBot().catch(() => {});
    if (name === 'nextcloud') loadNextcloud();
    if (name === 'push') loadPush().catch(() => {});
    if (name === 'extension') loadExtension().catch(() => {});
    // NFC Card asks its helper every 2 seconds, only while it is on screen.
    setNfcPolling(name === 'nfc');
    if (name === 'names') loadNames().catch(() => {});
    if (name === 'experimental') loadExperimental().catch(() => {});
    setTunnelPolling(name === 'proxy');
    // The machine's LAN address sits beside the title on Tunnel & domains.
    $('topbar-lan').hidden = name !== 'proxy';
    if (name === 'proxy') loadLanIp().catch(() => {});
    // On the drawer layout, picking a destination should get out of the way.
    if (MOBILE()) closeDrawer();
}

for (const item of document.querySelectorAll('.nav-item, .sys-item')) {
    item.addEventListener('click', () => {
        selectTab(item.dataset.tab);
        // Back on Overview: the dashboard cycle (if it is on) starts again from here.
        if (item.dataset.tab === 'overview' && cycleEnabled()) startCycle();
    });
}

// --- Overview dashboard mode: every app's Overview in turn ---

/**
 * Overview > "Cycle through app overviews": the panel shows Overview, then each app switched on
 * in the sidebar (on its own Overview sub-tab), 8 seconds each, fading from one to the next,
 * and last All logs, scrolled smoothly from top to bottom and held 8 seconds; round and round. Any click or key pauses it, so it never moves a page out from under someone
 * using the panel; Resume in the top bar, or coming back to Overview, starts it again. The
 * setting is this browser's (localStorage); a hidden tab does not cycle.
 */
const CYCLE_KEY = 'kqs-cycle-overviews';
const CYCLE_MS = 8_000;
const CYCLE_FADE_MS = 450;
// Not shown: settings pages, and the Push Service and Tunnel & domains screens (owner's choice).
// kassigner and desktop are out by request: a hardware flasher and a static web app, with
// nothing live to glance at.
const NOT_CYCLED = new Set(['overview', 'logs', 'experimental', 'global', 'support', 'push', 'proxy', 'kassigner', 'desktop', 'extension']);
const CYCLE_SCROLL_PX_PER_S = 120;       // All logs scrolls at a pace you can follow
let cycleRunning = false;
let cycleTimer = null;
let cycleScroll = null;                  // the All logs scroll in progress (an animation frame)
let cycleTab = 'overview';
// The switch's state; this browser's localStorage keeps it across reloads when it can.
let cycleSetting = (() => {
    try {
        return localStorage.getItem(CYCLE_KEY) === '1';
    } catch {
        return false;
    }
})();

function cycleEnabled() {
    return cycleSetting;
}

/** Overview, then every app switched on in the sidebar that this network view shows. */
function cycleScreens() {
    const out = ['overview'];
    for (const row of document.querySelectorAll('.nav-row')) {
        const item = row.querySelector('.nav-item');
        const tab = item?.dataset.tab;
        if (!tab || NOT_CYCLED.has(tab) || out.includes(tab)) continue;
        if (!row.querySelector('input[data-service]')?.checked) continue;
        if (row.offsetParent === null || item.classList.contains('locked')) continue;
        out.push(tab);
    }
    out.push('logs');
    return out;
}

/** A tab on its Overview sub-tab (the first one this view shows). */
function showOverviewOf(tab) {
    selectTab(tab);
    const section = document.getElementById(`tab-${tab}`);
    const buttons = [...(section?.querySelectorAll('.subtab-btn') ?? [])].filter((b) => b.offsetParent !== null);
    const pick = buttons.find((b) => /overview$/.test(b.dataset.subtab)) ?? buttons[0];
    if (pick) selectSubtab(section, pick.dataset.subtab);
    cycleTab = tab;
}

function updateCyclePill() {
    const pill = $('topbar-cycle');
    if (!pill) return;
    pill.hidden = !cycleEnabled();
    const screens = cycleScreens();
    const i = Math.max(0, screens.indexOf(cycleTab));
    // A sidebar item's label, or a topbar System button's name (All logs ends every cycle);
    // never a body-wide lookup, which found the sidebar brand for an unmatched tab (KQS-036).
    const label =
        document.querySelector(`.nav-item[data-tab="${cycleTab}"] .label`)?.textContent ??
        document.querySelector(`.sys-item[data-tab="${cycleTab}"]`)?.title ??
        cycleTab;
    $('cycle-now').textContent = cycleRunning ? `Cycling: ${label} (${i + 1} of ${screens.length})` : 'Cycling paused';
    $('cycle-pause').textContent = cycleRunning ? 'Pause' : 'Resume';
}

function scheduleCycle() {
    clearTimeout(cycleTimer);
    if (cycleRunning && !document.hidden && cycleScroll == null) cycleTimer = setTimeout(cycleStep, CYCLE_MS);
}

/** All logs: once it has faded in, scroll smoothly to the bottom, then the usual 8 seconds. */
function cycleScrollLogs() {
    const from = window.scrollY;
    const to = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    if (to - from < 20) return scheduleCycle();
    const ms = Math.min(45_000, Math.max(2_500, ((to - from) / CYCLE_SCROLL_PX_PER_S) * 1000));
    const ease = (p) => (p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2);
    let start = null;
    const frame = (t) => {
        if (!cycleRunning) return;
        start ??= t;
        const p = Math.min(1, (t - start) / ms);
        window.scrollTo(0, from + (to - from) * ease(p));
        if (p < 1) {
            cycleScroll = requestAnimationFrame(frame);
        } else {
            cycleScroll = null;
            scheduleCycle();
        }
    };
    cycleScroll = requestAnimationFrame(frame);
}

function cycleStep() {
    if (!cycleRunning) return;
    const screens = cycleScreens();
    const next = screens[(screens.indexOf(cycleTab) + 1) % screens.length] ?? 'overview';
    document.body.classList.add('cycle-leaving');
    setTimeout(() => {
        if (!cycleRunning) return;
        try {
            showOverviewOf(next);
        } catch (e) {
            // One app's page failing to draw must not leave the screen faded out and the cycle
            // stopped (it did on the Indexer): note it, show what there is, and carry on.
            console.warn(`overview cycle: ${next}:`, e);
            cycleTab = next;
        } finally {
            window.scrollTo({ top: 0 });
            document.body.classList.remove('cycle-leaving');
            updateCyclePill();
            if (cycleTab === 'logs') {
                // The dashboard look: every tile follows its newest line while the page drifts
                // past, so each log is visibly moving.
                const follow = $('log-follow');
                if (follow && !follow.checked) {
                    follow.checked = true;
                    for (const key of logBuffers.keys()) renderLogTile(key);
                }
                // Let it fade in and the tiles fill first, then scroll.
                cycleScroll = -1;
                setTimeout(() => {
                    cycleScroll = null;
                    for (const pre of document.querySelectorAll('[data-tilelog]')) pre.scrollTop = pre.scrollHeight;
                    if (cycleRunning) cycleScrollLogs();
                }, 1200);
            } else {
                scheduleCycle();
            }
        }
    }, CYCLE_FADE_MS);
}

function startCycle() {
    if (!cycleEnabled()) return;
    cycleRunning = true;
    cycleTab = document.querySelector('.tab.active')?.id?.replace(/^tab-/, '') || 'overview';
    document.body.classList.add('cycling');
    updateCyclePill();
    scheduleCycle();
}

function pauseCycle() {
    cycleRunning = false;
    clearTimeout(cycleTimer);
    if (cycleScroll > 0) cancelAnimationFrame(cycleScroll);
    cycleScroll = null;
    document.body.classList.remove('cycling', 'cycle-leaving');
    updateCyclePill();
}

// Someone is using the panel: stop moving it (the pill's own button excepted).
for (const type of ['pointerdown', 'keydown', 'wheel']) {
    document.addEventListener(
        type,
        (e) => {
            if (cycleRunning && !e.target.closest?.('#topbar-cycle')) pauseCycle();
        },
        { capture: true, passive: true },
    );
}
document.addEventListener('visibilitychange', () => (document.hidden ? clearTimeout(cycleTimer) : scheduleCycle()));
$('cycle-pause')?.addEventListener('click', () => (cycleRunning ? pauseCycle() : startCycle()));
$('cycle-enabled')?.addEventListener('change', (e) => {
    cycleSetting = e.target.checked;
    try {
        localStorage.setItem(CYCLE_KEY, cycleSetting ? '1' : '0');
    } catch {
        /* this browser keeps no settings: it cycles until the page is reloaded */
    }
    if (e.target.checked) startCycle();
    else pauseCycle();
    updateCyclePill();
});
if ($('cycle-enabled')) $('cycle-enabled').checked = cycleEnabled();
// Opened on Overview with the cycle on: start once the sidebar knows which apps are on.
setTimeout(() => {
    if (cycleEnabled() && $('tab-overview')?.classList.contains('active')) startCycle();
}, 3000);

// --- in-page confirm ---

/**
 * A yes/no question asked inside the page, in place of window.confirm().
 *
 * Browsers can block or auto-dismiss native dialogs (Chrome's "prevent this page
 * from creating additional dialogs", embedded views), and window.confirm then
 * answers "cancel" without showing anything: buttons looked dead. This cannot be
 * suppressed. The first line of the message is the question; the rest is detail.
 */
function askConfirm(message) {
    // Update all has already asked about every app it presses Update for.
    if (bulkConfirmed) return Promise.resolve(true);
    return new Promise((resolve) => {
        const [question, ...rest] = String(message).split('\n');
        // A real modal <dialog>, not a positioned div: other screens (the publish wizard,
        // the proxy editor) are <dialog>s opened with showModal(), which sit in the
        // browser's top layer above every z-index. Opening this one with showModal() too
        // puts it on top of whichever dialog asked the question.
        const dlg = document.createElement('dialog');
        dlg.className = 'ask-dialog';
        dlg.setAttribute('aria-labelledby', 'ask-q');
        dlg.innerHTML = `<div class="ask-box card" role="alertdialog">
            <h3 id="ask-q"></h3>
            <p class="ask-detail muted"></p>
            <div class="row ask-actions">
              <button type="button" class="ghost" data-ask="no">Cancel</button>
              <button type="button" class="primary" data-ask="yes">Continue</button>
            </div>
          </div>`;
        dlg.querySelector('#ask-q').textContent = question;
        dlg.querySelector('.ask-detail').textContent = rest.join('\n').trim();
        let settled = false;
        const done = (answer) => {
            if (settled) return;
            settled = true;
            if (dlg.open) dlg.close();
            dlg.remove();
            resolve(answer);
        };
        // Escape: answer "no" and close only this dialog, not the one underneath.
        dlg.addEventListener('cancel', (event) => {
            event.preventDefault();
            done(false);
        });
        dlg.addEventListener('click', (event) => {
            // A click on the backdrop lands on the <dialog> element itself.
            if (event.target === dlg) return done(false);
            const answer = event.target.closest?.('[data-ask]')?.dataset.ask;
            if (answer) done(answer === 'yes');
        });
        document.body.appendChild(dlg);
        dlg.showModal();
        dlg.querySelector('[data-ask="yes"]').focus();
    });
}

/**
 * askConfirm's shape with a password box: resolves with what was typed, or null on
 * Cancel, Escape or a click outside. For the few things that need the password again
 * even with a session, like showing a wallet key.
 */
function askPassword(message) {
    return new Promise((resolve) => {
        const [question, ...rest] = String(message).split('\n');
        const dlg = document.createElement('dialog');
        dlg.className = 'ask-dialog';
        dlg.setAttribute('aria-labelledby', 'ask-q');
        dlg.innerHTML = `<form class="ask-box card" method="dialog">
            <h3 id="ask-q"></h3>
            <p class="ask-detail muted"></p>
            <label>Panel password <input type="password" autocomplete="current-password" required></label>
            <div class="row ask-actions">
              <button type="button" class="ghost" data-ask="no">Cancel</button>
              <button type="submit" class="primary">Continue</button>
            </div>
          </form>`;
        dlg.querySelector('#ask-q').textContent = question;
        dlg.querySelector('.ask-detail').textContent = rest.join('\n').trim();
        const input = dlg.querySelector('input');
        let settled = false;
        const done = (answer) => {
            if (settled) return;
            settled = true;
            if (dlg.open) dlg.close();
            dlg.remove();
            resolve(answer);
        };
        dlg.addEventListener('cancel', (event) => {
            event.preventDefault();
            done(null);
        });
        dlg.addEventListener('click', (event) => {
            if (event.target === dlg || event.target.closest?.('[data-ask="no"]')) done(null);
        });
        dlg.querySelector('form').addEventListener('submit', (event) => {
            event.preventDefault();
            if (input.value) done(input.value);
        });
        document.body.appendChild(dlg);
        dlg.showModal();
        input.focus();
    });
}

// --- per-section logs ---

/**
 * Every section that runs something has a log card (`<div class="svclog"
 * data-svclog="…">`), filled in here. Which containers a card can show depends on
 * the network being viewed, so the Kaspad tab's log is kaspad-testnet's in the
 * Testnet view; a section with several containers gets a chip per container.
 * Keys are dockerctl.LOG_SOURCES keys (some are a container plus a line filter).
 *
 * Only one card streams at a time -- the one on screen. Browsers allow roughly
 * six concurrent connections to one origin, and the status poll, the all-logs
 * stream and the job console already want several of them, so a card's stream
 * is opened on demand and closed the moment you navigate away.
 */
const SVC_LOGS = {
    kaspad: { mainnet: [['kaspad', 'kaspad']], testnet: [['kaspad-testnet', 'kaspad']] },
    mining: {
        mainnet: [['bridge', 'stratum bridge']],
        testnet: [['cpuminer-testnet', 'cpu miner'], ['bridge-testnet', 'stratum bridge']],
    },
    kachat: {
        mainnet: [
            ['kachat', 'indexer'],
            ['kachat-profiles', 'profiles'],
            ['kachat-db', 'postgres'],
            ['libretranslate', 'libretranslate'],
        ],
        testnet: [['kachat-testnet', 'indexer'], ['kachat-profiles-testnet', 'profiles'], ['kachat-db-testnet', 'postgres']],
    },
    names: {
        mainnet: [['kachat-names', 'Usernames'], ['kachat-names-db', 'postgres']],
        testnet: [['kachat-names-testnet', 'Usernames'], ['kachat-names-db-testnet', 'postgres']],
    },
    desktop: { mainnet: [['kachat-desktop', 'K-Desktop']] },
    bot: { mainnet: [['kachat-bot', 'KaChat Bot']] },
    push: { mainnet: [['kachat-push', 'push service']], testnet: [['kachat-push-testnet', 'push service']] },
    nextcloud: {
        mainnet: [
            ['nextcloud', 'nextcloud'],
            ['nextcloud-db', 'mariadb'],
            ['nextcloud-redis', 'redis'],
        ],
    },
    proxy: { mainnet: [['proxy', 'nginx proxy'], ['cloudflared', 'cloudflared']] },
    global: { mainnet: [['manager', 'control panel']] },
};
const SVC_LOG_LINES = 2000;
const svcLogPick = {}; // card -> chosen source key, per network
let svcLog = null; // { card, key, stream }

const svcLogSources = (card) => {
    const nets = SVC_LOGS[card] ?? {};
    return (networkView === 'testnet' && nets.testnet) || nets.mainnet || [];
};

function renderSvcLogCard(node) {
    const card = node.dataset.svclog;
    const sources = svcLogSources(card);
    const pick = svcLogPick[`${card}:${networkView}`] ?? sources[0]?.[0];
    const title = node.dataset.title || `${sources.find(([k]) => k === pick)?.[1] ?? card} log`;
    const chips =
        sources.length > 1
            ? `<span class="svclog-chips" role="group" aria-label="Which log">${sources
                  .map(
                      ([key, label]) =>
                          `<button type="button" class="svclog-chip${key === pick ? ' active' : ''}" data-svclog-pick="${key}">${escapeHtml(label)}</button>`,
                  )
                  .join('')}</span>`
            : '';
    node.innerHTML = `<article class="card span2">
        <h3>
          ${escapeHtml(sources.length > 1 ? 'Logs' : title)}
          ${chips}
          <span class="zoom" role="group" aria-label="Log text size"><button type="button" class="zoom-btn" data-zoom="-1" data-zoom-view="${card}" title="Smaller text" aria-label="Smaller log text">−</button><button type="button" class="zoom-btn" data-zoom="1" data-zoom-view="${card}" title="Larger text" aria-label="Larger log text">+</button></span>
          <label class="check tail" title="Jump to the newest line as it arrives. Untick to scroll back through history without being pulled to the bottom."><input type="checkbox" data-svclog-follow checked> auto-scroll</label>
        </h3>
        <pre class="logview" data-logview="${card}"></pre>
      </article>`;
    restoreLogSize(card);
    return pick;
}

/** The log card on screen right now, if any (inside the active tab and sub-tab). */
function visibleSvcLog() {
    for (const node of document.querySelectorAll('section.tab.active .svclog')) {
        const sub = node.closest('.subtab');
        if (!sub || sub.classList.contains('active')) return node;
    }
    return null;
}

function stopSvcLog() {
    svcLog?.stream.close();
    svcLog = null;
}

/** Streams the visible card's chosen log; closes the stream when no card is visible. */
function syncSvcLog() {
    const node = visibleSvcLog();
    const card = node?.dataset.svclog;
    const sources = card ? svcLogSources(card) : [];
    if (!node || !sources.length) return stopSvcLog();
    const want = svcLogPick[`${card}:${networkView}`] ?? sources[0][0];
    if (svcLog && svcLog.card === card && svcLog.key === want && svcLog.node === node) return;
    stopSvcLog();

    const key = renderSvcLogCard(node);
    const view = node.querySelector('pre');
    const followBox = node.querySelector('[data-svclog-follow]');
    const stream = new EventSource(`/api/logs/stream?container=${encodeURIComponent(key)}`);
    svcLog = { card, key, node, stream };

    stream.addEventListener('line', (event) => {
        const { line } = JSON.parse(event.data);
        // Only chase the bottom when the reader is already there, so scrolling
        // back through history is not yanked away on the next line.
        const atBottom = view.scrollHeight - view.scrollTop - view.clientHeight < 40;
        view.textContent += `${line}\n`;
        // Trim from the front so a long-running container does not grow the DOM
        // node without limit.
        if (view.textContent.length > SVC_LOG_LINES * 200) {
            view.textContent = view.textContent.split('\n').slice(-SVC_LOG_LINES).join('\n');
        }
        if (followBox.checked && atBottom) view.scrollTop = view.scrollHeight;
    });
    stream.addEventListener('error', () => {
        view.textContent += '\n[the log stream dropped; reopen this tab to reconnect]\n';
        stream.close();
    });
}

document.addEventListener('click', (event) => {
    const chip = event.target.closest?.('[data-svclog-pick]');
    if (!chip) return;
    const card = chip.closest('.svclog')?.dataset.svclog;
    if (!card) return;
    svcLogPick[`${card}:${networkView}`] = chip.dataset.svclogPick;
    syncSvcLog();
});

// --- network view (Mainnet / Testnet) ---
//
// Testnet narrows the nav to the services a testnet deployment uses -- the node,
// mining, the K-Digital-Freedom-Indexer and the (shared) proxy -- and, crucially, re-points the
// shared Kaspad/Mining/Indexer switches, install buttons and health dots at the
// parallel *-testnet units, so both networks run side by side from one panel. The
// choice is remembered across reloads.
const NET_VIEW_KEY = 'kqs-network-view';
const TESTNET_TABS = new Set(['overview', 'kaspad', 'mining', 'kachat', 'names', 'proxy', 'logs', 'global', 'experimental', 'support']);

// Tunnel & domains state (filled by loadPublish). Declared up here because
// applyNetworkView runs at load and re-renders it.
let publishState = { services: [], domains: [] };
// Which lifecycle unit each shared nav switch drives in the testnet view.
// Testnet mining is the CPU miner (kaspanet/cpuminer), not the ASIC stratum bridge.
const TESTNET_UNIT = {
    node: 'node-testnet',
    mining: 'cpuminer-testnet',
    kachat: 'kachat-testnet',
    'kachat-domains': 'kachat-domains-testnet',
};
const TESTNET_UNIT_VALUES = new Set(Object.values(TESTNET_UNIT));
// The current view. Read by the service renderers + switch handler so one set of
// controls drives mainnet or testnet depending on it.
let networkView = 'mainnet';
// See untilViewSwitch(). Here, not with it: applyNetworkView runs at load, before that is reached.
const viewWaiters = new Set();
const effectiveService = (key) => (networkView === 'testnet' && TESTNET_UNIT[key] ? TESTNET_UNIT[key] : key);

function applyNetworkView(net) {
    const testnet = net === 'testnet';
    networkView = testnet ? 'testnet' : 'mainnet';
    // What waits on the other network's indexer stops waiting (kachat drops those answers).
    signalViewSwitch();
    // Hides [data-mainnet-only] / shows [data-testnet-only] parts of every tab.
    document.body.classList.toggle('testnet-view', testnet);

    // Show/hide each nav row by whether its tab belongs in the testnet view.
    // A `data-testnet-only` item (the .kachat registry) shows only in the testnet view.
    for (const row of document.querySelectorAll('.nav .nav-row')) {
        const item = el('.nav-item', row);
        const tab = item?.dataset.tab;
        row.hidden = testnet
            ? tab
                ? !TESTNET_TABS.has(tab)
                : false
            : item?.hasAttribute('data-testnet-only') ?? false;
    }
    // Hide a group heading when every row under it (up to the next heading) is hidden.
    for (const title of document.querySelectorAll('.nav .nav-group-title')) {
        let anyVisible = false;
        for (let n = title.nextElementSibling; n && !n.classList.contains('nav-group-title'); n = n.nextElementSibling) {
            if (n.classList.contains('nav-row') && !n.hidden) anyVisible = true;
        }
        title.hidden = !anyVisible;
    }

    // Reflect the choice on the switch + note.
    for (const tabBtn of document.querySelectorAll('.net-tab')) {
        const on = tabBtn.dataset.net === net;
        tabBtn.classList.toggle('active', on);
        tabBtn.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    const note = $('net-note');
    if (note) note.hidden = !testnet;

    // Tunnel & domains lists the services of the network being viewed.
    if (publishState.services.length) renderPublishServices();

    // If the tab you were on is now hidden, fall back to Overview.
    const active = document.querySelector('.nav-item.active');
    if (active && active.closest('.nav-row')?.hidden) selectTab('overview');

    try {
        localStorage.setItem(NET_VIEW_KEY, net);
    } catch {
        /* private mode / storage disabled — the view just won't persist */
    }

    // Re-render the sidebar rows so the shared switches/dots reflect the units this
    // view drives (guarded: loadServices is defined later but hoisted).
    if (typeof loadServices === 'function') loadServices().catch(() => {});
}

for (const tabBtn of document.querySelectorAll('.net-tab')) {
    tabBtn.addEventListener('click', () => {
        // The network already on screen: a switch would throw away unsaved channel edits, a
        // Word filter scan and update results for nothing.
        if ((tabBtn.dataset.net === 'testnet' ? 'testnet' : 'mainnet') === networkView) return;
        applyNetworkView(tabBtn.dataset.net);
        refreshKaspadForView();
    });
}

// Kaspad's tab follows the network being viewed: status, settings and the log
// are re-read for the other node. Only on a click -- at load everything below is
// still being declared, and the first status poll/loadSettings read the view anyway.
function refreshKaspadForView() {
    applyKaspadSubtabsForView();
    // Every log card re-reads the viewed network's containers.
    stopSvcLog();
    syncSvcLog();
    loadSettings().catch(() => {});
    refreshStatus().catch(() => {});
    uninstallSignature = null;
    renderUninstallCards();
    // The Indexer's check goes the same way: the mainnet and testnet indexers are checked apart,
    // and Update (or Update all) must not rebuild the one that was never checked. Reset before
    // the Updates sub-tab below re-checks the testnet one.
    testnetIndexerUpdate = null;
    $('kachat-update').disabled = true;
    $('kachat-update-status').className = 'update-status';
    $('kachat-update-status').textContent = 'Not checked yet.';
    // The Indexer and Mining tabs read the viewed network's containers. A channel list, saved
    // or not, and a Posts page belong to the other network's indexer: a read that then failed
    // used to leave that list on screen, and Save sent it here.
    channelState = { tracked: [], defaults: [], deleted: [], configured: false };
    setChannelsDirty(false);
    kapostsPage = { page: 1, total: 0 };
    schedPage = { page: 1, total: 0 };
    bcastPage = { page: 1, total: 0 };
    // A Word filter scan lists what the other indexer holds, and "Delete these" goes to the one
    // on screen: hide it, so nothing is deleted that was never shown.
    resetWordFilterScan();
    resetTransferForView();
    // An unsaved address or group-id list was typed for the other indexer.
    chatsDirty.addrs = false;
    chatsDirty.groups = false;
    if (activeSubtab('kachat')) refreshKachatPanel();
    if (activeSubtab('kachat') === 'kachat-kaplay') loadKaplay();
    if (activeSubtab('kachat') === 'kachat-profiles') loadProfiles().catch(() => {});
    if (activeSubtab('kachat') === 'kachat-updates') loadTestnetIndexerUpdate().catch(() => {});
    // Usernames installs and follows a registry per network.
    if (document.querySelector('.nav-item.active')?.dataset.tab === 'names') loadNames().catch(() => {});
    if (activeSubtab('names') === 'names-rules') loadNamesRules().catch(() => {});
    loadMining().catch(() => {});
    if (appsState) renderAppState('kachat', appsState.apps?.kachat ?? {});
    // A version check belongs to one node; drop it so Update cannot act on the other's.
    latestRelease = null;
    $('apply-update').disabled = true;
    $('update-status').className = 'update-status';
    $('update-status').textContent = 'Not checked yet.';
    $('release-notes').hidden = true;
}

// Sub-tabs marked data-mainnet-only (CSS hides them in the Testnet view) must not
// stay selected there: fall back to the section's first visible sub-tab.
function applyKaspadSubtabsForView() {
    if (networkView !== 'testnet') return;
    for (const section of document.querySelectorAll('section.tab')) {
        const active = section.querySelector('.subtab-btn.active');
        if (!active || !active.hasAttribute('data-mainnet-only')) continue;
        const first = section.querySelector('.subtab-btn:not([data-mainnet-only])');
        if (first) selectSubtab(section, first.dataset.subtab);
    }
}

// Restore the remembered view on load (default mainnet = full nav).
applyNetworkView((() => {
    try {
        return localStorage.getItem(NET_VIEW_KEY) === 'testnet' ? 'testnet' : 'mainnet';
    } catch {
        return 'mainnet';
    }
})());

// --- sub-tabs (panels inside one destination) ---

function selectSubtab(section, name) {
    for (const button of section.querySelectorAll('.subtab-btn')) {
        button.classList.toggle('active', button.dataset.subtab === name);
    }
    for (const panel of section.querySelectorAll(':scope > .subtab')) {
        panel.classList.toggle('active', panel.id === `sub-${name}`);
    }
    // KasSigner's Factory reset is open whether or not KasSigner is installed
    // (style.css): it is how somebody done with it gets the board back.
    if (section.id === 'tab-kassigner') section.classList.toggle('factory-open', name === 'kassigner-factory');
    // A log card only streams while it is on screen.
    syncSvcLog();
    if (section.id === 'tab-kachat') $('kachat-hero').classList.toggle('compact', name !== 'kachat-overview');
    // The world map is fetched the first time "Am I public?" is opened.
    if (name === 'public') loadPublicMap().catch(() => {});
    // The go-public wizard reads live state each time it is opened.
    if (name === 'public-howto') loadGoPublic().catch(() => {});
    // The ROI calculator seeds itself from the connected miners on open.
    if (name === 'mining-roi') loadRoi().catch(() => {});
    // A KaChat panel loads when it is opened rather than all of them upfront.
    // Arcade is its own read-only view (the chess and arcade boards the indexer replays),
    // so it loads its own data rather than the general indexer-panel refresh.
    if (name === 'kachat-kaplay') loadKaplay();
    if (name === 'kachat-profiles') loadProfiles().catch(() => {});
    if (name === 'kachat-updates') loadTestnetIndexerUpdate().catch(() => {});
    else if (name === 'kachat-transfer') { loadBackup().catch(() => {}); loadReindex().catch(() => {}); refreshKachatPanel(); }
    else if (name.startsWith('kachat-')) {
        // Opened afresh, "Recently indexed" and the public chat history start on page 1; the
        // poll after this keeps the page being read.
        if (name === 'kachat-kaposts') {
            kapostsPage = { page: 1, total: 0 };
            schedPage = { page: 1, total: 0 };
        }
        if (name === 'kachat-broadcasts') bcastPage = { page: 1, total: 0 };
        refreshKachatPanel();
    }
    // Its own call: refreshKachatPanel gives up when the indexer is not
    // running, and this screen works without it -- the engine it configures is
    // a different container.
    if (name === 'kachat-translate') loadTranslate().catch(() => {});
    // Same for the release list: it costs a GitHub call, so it is fetched when
    // the tab that shows it is opened rather than on every page load.
    if (name === 'updates') loadReleasePicker().catch(() => {});
    if (name === 'kassigner-updates') loadKassignerReleases().catch(() => {});
    if (name === 'kachat-updates' || name === 'desktop-updates') loadRefPicker(name.split('-')[0]).catch(() => {});
    setGlobalAppUpdates(name === 'global-update');
    if (name === 'names-rules') loadNamesRules().catch(() => {});
    if (name === 'names-refunds') loadKeeper().catch(() => {});
    if (name === 'global-cache') loadDiskCache().catch(() => {});
}

for (const button of document.querySelectorAll('.subtab-btn')) {
    button.addEventListener('click', () => selectSubtab(button.closest('section'), button.dataset.subtab));
}

/** The sub-tab currently showing in a section, or null if it has none. */
const activeSubtab = (tab) =>
    document.querySelector(`#tab-${tab} .subtab-btn.active`)?.dataset.subtab ?? null;

// --- service switches in the sidebar ---

const navSwitch = (service) => document.querySelector(`[data-service="${service}"]`);

/**
 * Reflects a service's real state onto its sidebar switch. Never called from a
 * click: the switches show what the containers are doing, so a failed start
 * cannot leave one sitting in the wrong position.
 */
/**
 * The health dot beside a destination.
 *
 * Three states carry meaning and a fourth deliberately does not: a service you
 * switched off is not broken, so it gets a hollow dot rather than a red one.
 * Red is reserved for "you asked for this and it is not there", which is the
 * only case worth walking over to look at.
 */
/** Where a tab's name and its lifecycle key are different words. */
const HEALTH_KEYS = { kaspad: 'node' };

/**
 * The dot beside a service.
 *
 * Red means installed and not running, which is a thing to look into. Something
 * that was never installed is not unhealthy, and saying so in red sends people
 * looking for a fault in a service they have not asked for yet.
 *
 * Every caller works this out from its own tab's data -- the node from its RPC,
 * the apps from their config -- and each of them would have to remember to ask
 * whether the thing exists first. Asking here instead means none of them can
 * forget, including the ones written later.
 */
function setNavHealth(tab, state) {
    const dot = document.querySelector(`.nav-dot[data-health="${tab}"]`);
    if (!dot) return;

    const known = serviceState[HEALTH_KEYS[tab] ?? tab];
    if (known && known.installed === false && state !== 'none') state = 'absent';

    dot.className = `nav-dot ${state === 'absent' ? '' : (state ?? '')}`.trim();
    dot.title = {
        ok: 'Running normally',
        warn: 'Running, but not fully ready',
        bad: 'Installed, but not running',
        off: 'Switched off',
        absent: 'Not installed',
        none: '',
    }[state] ?? '';
}

/**
 * Only for switches nothing else owns.
 *
 * The switch means one thing: this container is running. Several screens used
 * to write it from their own saved 'enabled' flag instead -- the mining tab
 * every five seconds, the apps tab on its own poll -- while loadServices wrote
 * what docker actually reported. A service that is installed and stopped has
 * enabled=true and running=false, so the two pollers took turns and the switch
 * flipped itself back and forth without anybody touching it. It looked exactly
 * like a service starting and stopping on its own.
 *
 * loadServices is the only writer for anything with a container now.
 */
function setNavSwitch(service, on, { disabled = false, reason = '' } = {}) {
    const input = navSwitch(service);
    if (!input || input.dataset.busy === '1') return;
    input.checked = Boolean(on);
    input.disabled = disabled;
    const label = input.closest('.switch');
    if (label) label.title = disabled && reason ? reason : label.getAttribute('aria-title') || label.title;
}

// ------------------------------------------------------- blocking actions ---

/**
 * Installing, starting, stopping and uninstalling take over the screen.
 *
 * They used to run in the background: a toast, and a log in the corner. That
 * reads as though the panel can do several of these at once, and it cannot --
 * there is one docker daemon, and the jobs queue. Clicking a switch while
 * Nextcloud was building put a five-second stop behind a twenty-minute build,
 * which from the outside is indistinguishable from a switch that does nothing.
 *
 * So: one at a time, everything else covered and blurred while it runs, the log
 * in front of you, and no way out until it is finished. Slower to look at, and
 * it never lies about what is happening.
 */
let pendingAction = null;

/**
 * Lines that arrived before we knew which job was ours.
 *
 * The server queues the job and starts streaming it before it answers the
 * request that asked for it, so the first lines of a fast job can beat their
 * own job id back to the browser. Held by id until an action claims them.
 */
const earlyLines = new Map();
const earlyEnds = new Map();

/**
 * How far along the thing in the overlay is.
 *
 * There is no honest single number for "install KaChat": it is a Rust build
 * that takes half an hour, and docker does not know how long it has left any
 * more than we do. What there is, is a log that says what has happened, so the
 * bar is driven entirely by that -- every position it takes is something the
 * job has actually reported, and it only ever moves forwards.
 *
 * Between two reports it stops, because inventing movement is how a progress
 * bar starts lying. The stripes are what say it is still working; the elapsed
 * clock beside it is the other real number on offer.
 */
const ACTION_MARKS = [
    // Our own phase lines, from lifecycle.js and the routes.
    [/^Building /i, 0.04],
    [/^Removing the .* containers/i, 0.2],
    [/^Deleting volume /i, 0.55],
    [/^Keeping \d+ volume/i, 0.55],
    [/^Starting /i, 0.35],
    [/^Stopping /i, 0.35],
    [/^Creating the .* container/i, 0.86],
    [/^Recreating /i, 0.5],
    [/removed: \d+ container/i, 0.95],
    [/is installed and switched off/i, 0.97],

    // Compose's own progress, which is the tail of nearly every job here.
    [/\bPulling fs layer\b|\bPulling\b.*\.\.\.$/i, 0.1],
    [/\bDownload complete\b|\bPull complete\b/i, 0.3],
    [/Container .* (?:Creating|Created)\b/i, 0.9],
    [/Container .* (?:Starting|Started|Running|Stopping|Stopped|Removing|Removed)\b/i, 0.94],
    [/Volume .* (?:Creating|Created|Removing|Removed)\b/i, 0.9],
    [/Network .* (?:Creating|Created)\b/i, 0.88],

    // cargo, at the end of the long one.
    [/Finished `release` profile/i, 0.82],
];

/**
 * BuildKit's own step counter: "#21 [ourbuild 9/9] RUN cargo build --release",
 * and the line that ends a stage: "#22 DONE 1889.6s".
 *
 * Kept per stage. Two of these build in parallel and report interleaved, so
 * reading whichever line arrived last as "the" progress makes the bar jump to
 * whatever the furthest-along stage has reached while the other is barely
 * started. The average across the stages seen is the honest reading.
 */
const BUILDKIT_STEP = /^(#\d+) \[[^\]]*?(\d+)\/(\d+)\]/;
const BUILDKIT_DONE = /^(#\d+) DONE\b/;

let progressTimer = null;

const ACTION_STEPS = ['start', 'work', 'finish', 'end'];

/**
 * The four steps under the bar and the percentage beside it. Both are read off the
 * bar's own position, so they claim nothing the log has not said: Starting until the
 * first mark, Working through the build or pull, Finishing once containers are being
 * made, then how it ended. `pct` null leaves the percentage out (the panel's own
 * update has no position to give).
 */
function renderActionSteps({ phase, outcome = null, pct = null }) {
    const at = ACTION_STEPS.indexOf(outcome ? 'end' : phase);
    const stoppedAt = ACTION_STEPS.indexOf(phase);
    for (const li of document.querySelectorAll('#action-steps li')) {
        const i = ACTION_STEPS.indexOf(li.dataset.step);
        let cls = i < at ? 'done' : i === at ? 'now' : '';
        if (outcome === 'succeeded' && i === at) cls = 'done';
        // A failure or a cancel marks the step it stopped in, and the end says which.
        if (outcome && outcome !== 'succeeded') cls = i < stoppedAt ? 'done' : i === stoppedAt || i === at ? 'failed' : '';
        li.className = cls;
        if (li.dataset.step === 'end') li.textContent = { failed: 'Failed', cancelled: 'Cancelled' }[outcome] ?? 'Done';
    }
    $('action-pct').textContent =
        outcome === 'failed' ? 'Failed' : outcome === 'cancelled' ? 'Cancelled' : pct === null ? '' : `${Math.round(pct * 100)}%`;
}

const phaseAt = (fraction) => (fraction >= 0.85 ? 'finish' : fraction >= 0.05 ? 'work' : 'start');

function resetProgress() {
    const bar = $('action-bar');
    const fill = $('action-bar-fill');
    bar.hidden = false;
    bar.className = 'action-bar working';
    bar.setAttribute('aria-valuenow', '0');
    fill.style.width = '0%';
    renderActionSteps({ phase: 'start', pct: 0 });

    clearInterval(progressTimer);
    progressTimer = setInterval(tickElapsed, 1000);
    tickElapsed();
}

function setProgress(fraction) {
    if (!pendingAction || pendingAction.finished) return;
    // Forwards only. Two builds run in parallel and report their steps
    // interleaved, so the raw numbers go up and down; a bar that does the same
    // is worse than no bar.
    const next = Math.max(pendingAction.progress ?? 0, Math.min(fraction, 0.99));
    if (next === pendingAction.progress) return;
    pendingAction.progress = next;
    $('action-bar-fill').style.width = `${(next * 100).toFixed(1)}%`;
    $('action-bar').setAttribute('aria-valuenow', String(Math.round(next * 100)));
    renderActionSteps({ phase: phaseAt(next), pct: next });
}

/** Reads one log line for anything that says where the job has got to. */
function progressFromLine(line) {
    if (!pendingAction) return;
    const stages = (pendingAction.stages ??= new Map());

    const step = BUILDKIT_STEP.exec(line);
    const done = BUILDKIT_DONE.exec(line);
    if (step && Number(step[3]) > 0) stages.set(step[1], Number(step[2]) / Number(step[3]));
    else if (done) stages.set(done[1], 1);

    if (step || done) {
        const mean = [...stages.values()].reduce((a, b) => a + b, 0) / stages.size;
        // The build occupies the middle of the bar: something has already
        // happened before the first step, and creating the container still has
        // to happen after the last one.
        return setProgress(0.06 + 0.74 * mean);
    }

    for (const [re, fraction] of ACTION_MARKS) {
        if (re.test(line)) return setProgress(fraction);
    }
}

function tickElapsed() {
    if (!pendingAction) return;
    const seconds = Math.round((Date.now() - pendingAction.startedAt) / 1000);
    const label = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
    $('action-elapsed').textContent = label;
}

function openAction({ key, title, note }) {
    const action = { key, title, jobId: null, finished: false, resolve: null, progress: 0, startedAt: Date.now() };
    action.done = new Promise((resolve) => {
        action.resolve = resolve;
    });
    pendingAction = action;

    $('action-title').textContent = title;
    $('action-note').textContent = note ?? '';
    $('action-log').textContent = '';
    $('action-spinner').hidden = false;
    // Docker can take a few seconds to say anything at all, and an empty black
    // box for those seconds reads as nothing having happened.
    actionAppend(`> ${title}…`);
    // Hidden rather than disabled-and-labelled: the bar says how far along this
    // is, and Cancel is the only thing to press until it finishes.
    const close = $('action-close');
    close.disabled = true;
    close.hidden = true;
    const cancel = $('action-cancel');
    cancel.hidden = true;
    cancel.disabled = false;
    cancel.textContent = 'Cancel';
    $('action-hide').hidden = true;
    resetProgress();
    $('action-overlay').hidden = false;
    return action;
}

function actionAppend(line) {
    const log = $('action-log');
    if (!log) return;
    progressFromLine(line);
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    log.textContent += `${line}\n`;
    if (atBottom) log.scrollTop = log.scrollHeight;
}

/** Ours, somebody else's, or too early to tell. */
function actionLine(jobId, line) {
    if (!pendingAction || pendingAction.finished) return;
    if (pendingAction.jobId === jobId) return actionAppend(line);
    if (pendingAction.jobId === null) {
        const held = earlyLines.get(jobId) ?? [];
        held.push(line);
        earlyLines.set(jobId, held);
    }
}

/** Takes ownership of a job id, and of anything it printed before we had it. */
function adoptActionJob(jobId) {
    if (!pendingAction) return;
    pendingAction.jobId = jobId;
    // Nothing can be cancelled until there is something to name, and some
    // things are not cancellable at all.
    $('action-cancel').hidden = pendingAction.cancellable === false;
    // A queued update runs in the manager either way, so it can be handed back to the queue.
    $('action-hide').hidden = !pendingAction.background;
    for (const line of earlyLines.get(jobId) ?? []) actionAppend(line);
    earlyLines.clear();
    const ended = earlyEnds.get(jobId);
    earlyEnds.clear();
    if (ended) finishAction(ended);
}

/** The job is over. Only now is there a way out of this. */
function finishAction(job) {
    if (!pendingAction || pendingAction.finished) return;
    const cancelled = job.status === 'cancelled';
    const ok = job.status === 'succeeded';
    actionAppend(
        cancelled
            ? '\n■ Cancelled. Anything it had already done is still done.'
            : ok
              ? '\n✓ Done.'
              : `\n✗ Failed: ${job.error ?? 'it did not finish'}`,
    );

    pendingAction.finished = true;
    $('action-spinner').hidden = true;
    $('action-cancel').hidden = true;
    $('action-hide').hidden = true;
    $('action-title').textContent = `${pendingAction.title}: ${cancelled ? 'cancelled' : ok ? 'done' : 'failed'}`;

    // Full either way: the bar tracks the job reaching its end, not the job
    // succeeding. Which of those happened is the colour, the title and the last
    // line of the log.
    clearInterval(progressTimer);
    progressTimer = null;
    tickElapsed();
    $('action-bar').className = `action-bar${ok || cancelled ? '' : ' failed'}`;
    $('action-bar-fill').style.width = '100%';
    $('action-bar').setAttribute('aria-valuenow', '100');
    renderActionSteps({
        phase: phaseAt(pendingAction.progress ?? 0),
        outcome: ok ? 'succeeded' : cancelled ? 'cancelled' : 'failed',
        pct: 1,
    });

    const close = $('action-close');
    close.disabled = false;
    close.hidden = false;
    close.focus();
    // Resolved rather than rejected even when the job failed: every caller
    // wants to know how it went, and none of them want an exception for a
    // container that would not start.
    pendingAction.resolve({ ...job, ok });
}

/** Called by the job stream when any job ends, ours or not. */
function actionJobEnded(job) {
    if (!pendingAction || pendingAction.finished) return;
    if (pendingAction.jobId === job.id) return finishAction(job);
    // A job that failed before its request came back -- 'no such service' is
    // instant. Held, or the overlay waits forever for a job that is over.
    if (pendingAction.jobId === null) earlyEnds.set(job.id, job);
}

/** Jobs the overlay has been closed on, so a reconnect does not reopen them. */
const dismissedJobs = new Set();

function closeAction() {
    // The panel's own update reloads the page when it is done, and has no other way out until
    // it says it failed: Escape and a job adopted over it would leave its result nowhere.
    if (!pendingAction?.finished || pendingAction.panelUpdate) return;
    if (pendingAction.jobId) dismissedJobs.add(pendingAction.jobId);
    clearInterval(progressTimer);
    progressTimer = null;
    $('action-overlay').hidden = true;
    pendingAction = null;
    earlyLines.clear();
    earlyEnds.clear();

    // What exists, what is running and what every tab shows can all have
    // changed while this was on screen. Failures here are the panel not
    // knowing something yet, which the next poll fixes.
    for (const reload of [loadServices, refreshStatus, loadMining, loadApps, loadKassigner, loadProxies]) {
        Promise.resolve(reload()).catch(() => {});
    }
}

$('action-close').addEventListener('click', closeAction);

// An update followed on this screen goes on running in the manager; this only stops watching
// it here. The Update Queue keeps its log, and the page is usable again at once.
$('action-hide').addEventListener('click', () => {
    const action = pendingAction;
    if (!action?.background || action.finished) return;
    if (action.jobId) dismissedJobs.add(action.jobId);
    clearInterval(progressTimer);
    progressTimer = null;
    $('action-overlay').hidden = true;
    pendingAction = null;
    earlyLines.clear();
    earlyEnds.clear();
    toast(`${action.title}: still running. System, Update Queue shows it.`);
});

// Escape is the usual way out of a dialog, and here it must not be one until
// the job has finished. Capturing, so nothing else sees the key first.
document.addEventListener(
    'keydown',
    (event) => {
        if (!pendingAction) return;
        // A question asked over the overlay ("Cancel job?") is a modal of its own: its Escape
        // answers no and its Tab stays inside it, the browser's way.
        if (document.querySelector('dialog.ask-dialog[open]')) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            if (pendingAction.finished) closeAction();
            return;
        }
        // The overlay stops the mouse reaching the page behind it; tab does not
        // care about overlays, so focus is put back by hand.
        if (event.key === 'Tab') {
            const card = el('.action-card');
            if (card && !card.contains(document.activeElement)) {
                event.preventDefault();
                $('action-close').focus();
            }
        }
    },
    true,
);



/**
 * For the one action that ends by removing the panel.
 *
 * Nothing will ever report that it finished, because the thing that would do
 * the reporting is what gets removed. So the panel going quiet is the signal,
 * and it is confirmed rather than assumed: two failed health checks in a row,
 * three seconds apart, so a single dropped request does not declare the stack
 * gone while it is still working.
 */
function watchForPanelGone() {
    let misses = 0;
    const timer = setInterval(async () => {
        if (!pendingAction?.terminal || pendingAction.finished) return clearInterval(timer);
        try {
            const res = await fetch('/healthz', { cache: 'no-store' });
            if (res.ok) {
                misses = 0;
                return;
            }
            misses += 1;
        } catch {
            misses += 1;
        }
        if (misses < 2) return;

        clearInterval(timer);
        actionAppend('');
        actionAppend('The panel has been removed, so there is nothing left here to report from.');
        actionAppend('The last steps -- its own image, the network and the install directory -- finish in the container doing the removing.');
        finishAction({ status: 'succeeded' });
    }, 3000);
}

/**
 * Stop the job the overlay is watching.
 *
 * Confirmed, and the confirmation is the honest part: cancelling does not
 * rewind. A build keeps the layers it finished, an uninstall does not put back
 * what it removed, and a container that was half-way up is left wherever the
 * kill found it. What it buys is not spending the next half hour on something
 * you no longer want.
 */
$('action-cancel').addEventListener('click', async () => {
    const action = pendingAction;
    if (!action?.jobId || action.finished) return;
    if (
        !await askConfirm(
            `Cancel "${action.title}"?\n\n` +
                'Whatever it has already done stays done -- this stops it where it is rather than undoing it. ' +
                'A build keeps the parts it finished, so starting again does not start from the beginning.',
        )
    ) {
        return;
    }

    const button = $('action-cancel');
    button.disabled = true;
    button.textContent = 'Cancelling…';
    try {
        await api(`/api/jobs/${action.jobId}/cancel`, { method: 'POST' });
    } catch (e) {
        // It finished on its own between the click and the request, most
        // likely. The end event says which, so this only reports and waits.
        actionAppend(`Could not cancel: ${e.message}`);
        button.disabled = false;
        button.textContent = 'Cancel';
    }
});

/**
 * Runs one of them: opens the overlay, starts the job, and resolves when the
 * job has finished -- not when the overlay is dismissed, which is the user's
 * own time and nothing should wait for it.
 */
async function runAction({ key, title, note, request, cancellable = true, terminal = false }) {
    if (pendingAction) {
        toast('Something else is running. Wait for it to finish.', 'bad');
        return null;
    }
    const action = openAction({ key, title, note });
    // Some things must not be stopped half way. Removing everything is the one:
    // it deletes the panel itself, so a cancel would land on a stack that is
    // partly gone with nothing left to finish taking it apart.
    action.cancellable = cancellable;
    // And this one ends by taking the panel away, so the log stopping is the
    // result rather than a fault.
    action.terminal = terminal;
    if (terminal) watchForPanelGone();

    let response;
    try {
        response = await request();
    } catch (e) {
        finishAction({ status: 'failed', error: e.message });
        return action.done;
    }

    // Something that finished inside the request itself, with no job to watch.
    // "Already on the newest version" is a real answer, and an overlay that
    // only ever says Done would hide it.
    if (!response?.jobId) {
        if (response?.message) actionAppend(response.message);
        finishAction({ status: 'succeeded' });
        return action.done;
    }
    adoptActionJob(response.jobId);
    return action.done;
}

/**
 * Updates and rebuilds go to the Update Queue (System, Update Queue) instead of
 * the overlay. A build can take half an hour, and the overlay meant watching
 * every one of them before the next could be asked for. Now each Update click
 * lines its job up and hands the page straight back; the manager runs them one
 * at a time in the order they were asked for, and the queue page shows the one
 * running (its log and how long it has been going) and what waits behind it.
 *
 * `request(headers)` must pass the headers to its api() call: they tell the
 * manager this job is a queued one, and what to call it there.
 */
const queueEnds = new Map();
// Jobs that ended before this page was waiting on them (an instant failure can
// beat its own job id back), kept briefly so the wait still settles.
const queueEnded = new Map();

/** A job ended: settle whoever is waiting on it, or keep it for whoever is about to. */
function settleQueueJob(job) {
    const waiter = queueEnds.get(job.id);
    if (waiter) {
        queueEnds.delete(job.id);
        waiter(job);
        return;
    }
    queueEnded.set(job.id, job);
    if (queueEnded.size > 50) queueEnded.delete(queueEnded.keys().next().value);
}

/**
 * Resolves with the job ({ ok, status, error, ... }) once it has finished, so a
 * switch can stay held until then and flip back on failure; the page itself
 * stays usable the whole time. `noCancel`: once started it runs to the end.
 */
let queueActionsInFlight = 0;
// How many requests have come back with a job: what Update all counts as queued.
let queueActionJobs = 0;
// What each job queued from here was told by the server's 'queued' event: how many are ahead
// of it, what runs and what it is held for (a KaChat backup or restore). Fresher than the
// queue snapshot, which can be from before a backup started or after it ended. Kept until
// queueAction reads it, or the job starts or ends.
const queuedSaid = new Map();
// Jobs whose wait for a backup has been said in the overlay, so a late 'queued' event does
// not say it twice.
const heldSaid = new Set();

async function queueAction({ title, request, onEnd, noCancel = false }) {
    const headers = { 'X-KQS-Queue': '1', 'X-KQS-Queue-Title': encodeURIComponent(title) };
    if (noCancel) headers['X-KQS-No-Cancel'] = '1';
    // An update, rebuild or install clicked anywhere opens the update screen on its job,
    // from before the request so not even its first lines are missed. Starts and stops are
    // a glance and keep the small popup, as does anything asked for while the screen is
    // already busy or from the Update Queue page, which shows the same thing itself.
    const follow =
        !bulkQueueing &&
        /^(Updating|Rebuilding|Installing)\b/.test(title) &&
        !pendingAction &&
        !$('tab-queue')?.classList.contains('active');
    if (follow) {
        const action = openAction({ key: null, title, note: 'It runs in the manager: closing this, or the tab, never stops it.' });
        action.background = true;
        action.cancellable = !noCancel;
    }
    let response;
    queueActionsInFlight += 1;
    try {
        response = await request(headers);
    } catch (e) {
        if (follow) finishAction({ status: 'failed', error: e.message });
        else toast(`${title}: ${e.message}`, 'bad');
        return { ok: false, status: 'failed', error: e.message };
    } finally {
        // A fast job's start event can beat its own request back; held a moment longer so
        // that start is not announced twice.
        setTimeout(() => (queueActionsInFlight -= 1), 1500);
    }
    // Answered on the spot ("already on the newest version"): nothing to queue.
    if (!response?.jobId) {
        if (follow) {
            actionAppend(response?.message ?? 'Nothing to do.');
            finishAction({ status: 'succeeded' });
        } else toast(response?.message ?? `${title}: nothing to do.`);
        return { ok: true, status: 'succeeded' };
    }
    queueActionJobs += 1;
    const ended = new Promise((resolve) => {
        const finish = (job) => {
            const result = { ...job, ok: job.status === 'succeeded' };
            Promise.resolve()
                .then(() => onEnd?.(result))
                .catch(() => {});
            resolve(result);
        };
        const early = queueEnded.get(response.jobId);
        if (early) {
            queueEnded.delete(response.jobId);
            finish(early);
        } else queueEnds.set(response.jobId, finish);
    });
    const said = queuedSaid.get(response.jobId);
    queuedSaid.delete(response.jobId);
    const ahead = said ? (said.running ? 1 + said.ahead : 0) : updateQueue.current ? 1 + updateQueue.pending.length : 0;
    // Jobs wait while a KaChat backup or restore runs (server.js backupHold).
    const held = said ? !said.running && said.held : !updateQueue.current && updateQueue.held;
    if (follow && pendingAction && !pendingAction.finished) {
        if (ahead) actionAppend(`Waiting: ${ahead} ahead of it in the Update Queue.`);
        else if (held) {
            actionAppend(`Waiting for ${held} to finish; this starts after it.`);
            heldSaid.add(response.jobId);
        }
        adoptActionJob(response.jobId);
    } else if (!bulkQueueing) {
        // A small log popup rather than a toast, which is easy to miss: it shows the first lines
        // and goes away on its own; the topbar badge keeps the count.
        queuePeek.show(response.jobId, title, ahead ? `waiting, ${ahead} ahead of it` : held ? `waiting for ${held} to finish` : 'starting');
    }
    loadUpdateQueue();
    return ended;
}

const ACTION_VERBS = { start: 'Starting', stop: 'Stopping', restart: 'Restarting' };

// Each service is switched on in whatever way its own API expects.
/**
 * What a switch does now: start or stop, and nothing else.
 *
 * It used to enable and disable, which for every container service meant
 * building on the way up and removing the container on the way down -- so
 * "off" and "never installed" were the same state, and an hour of building was
 * one careless click from gone. Installing and removing are their own actions
 * now, with their own buttons.
 */
const start = (key) => (on, headers) => api(`/api/services/${key}/${on ? 'start' : 'stop'}`, { method: 'POST', headers });

const SERVICE_ACTIONS = {
    node: (on, headers) => api(`/api/node/${on ? 'start' : 'stop'}`, { method: 'POST', headers }),
    // Not a container: it fetches and verifies firmware, so there is nothing to
    // install or leave running.
    kassigner: (on, headers) => api('/api/kassigner', { method: 'PUT', body: { enabled: on }, headers }),
    mining: start('mining'),
    kachat: start('kachat'),
    desktop: start('desktop'),
    nextcloud: start('nextcloud'),
    bot: start('bot'),
    // No sidebar row: its switch lives on the indexer's Translation tab.
    translate: start('translate'),
    proxy: start('proxy'),
    // Mainnet's unit (the Testnet view maps the switch to kachat-domains-testnet).
    'kachat-domains': start('kachat-domains'),
};

const SERVICE_NAMES = {
    node: 'the node',
    mining: 'mining',
    kachat: 'K-Digital-Freedom-Indexer',
    desktop: 'K-Desktop',
    kassigner: 'KasSigner',
    extension: 'the K Extension',
    nextcloud: 'K Nextcloud',
    bot: 'the KaChat Bot',
    translate: 'the translation engine',
    proxy: 'Tunnel & domains',
    'kachat-domains': 'Usernames',
};

for (const input of document.querySelectorAll('[data-service]')) {
    input.addEventListener('change', async () => {
        const service = input.dataset.service;
        const wanted = input.checked;
        const name = SERVICE_NAMES[service] ?? service;

        // Held across the whole action so the status poll cannot flip the
        // switch back and forth underneath what is happening.
        input.dataset.busy = '1';
        input.disabled = true;

        // Push is not a container: flip the indexer's master flag instead of start/stop, applied
        // on a short indexer restart (same restart "Save push settings" does).
        if (service === 'push') {
            const job = await queueAction({
                title: wanted ? 'Turning push on' : 'Turning push off',
                request: (headers) => api('/api/push/config', { method: 'POST', body: { pushEnabled: wanted }, headers }),
            });
            if (!job?.ok) input.checked = !wanted; // setting .checked fires no change event
            input.dataset.busy = '0';
            input.disabled = false;
            loadPush().catch(() => {});
            return;
        }

        // Stopping the reverse proxy while you are viewing this panel THROUGH it
        // pulls the route out from under the reply: the stop succeeds, but this
        // page hangs on "Stopping…" forever because nothing can answer it any
        // more. Warn first, and point at the panel's direct address so they can
        // get back in and turn it on again.
        // A stop part-way through the UTXO index rebuild throws it away (renderIndexRebuild).
        if (service === 'node' && !wanted && indexRebuildShown) {
            const proceed = await askConfirm(
                'The node is rebuilding its UTXO index. The rebuild is only kept once it finishes, ' +
                    'so stopping the node now starts it over from the beginning the next time it starts.\n\nStop it anyway?',
            );
            if (!proceed) {
                input.checked = !wanted; // setting .checked fires no change event
                input.dataset.busy = '0';
                input.disabled = false;
                return;
            }
        }

        if (service === 'proxy' && !wanted && panelAccess.viaProxy) {
            const where = panelAccess.directUrl || 'the panel on its own port';
            const proceed = await askConfirm(
                'You are viewing this panel through the tunnel, so stopping it will ' +
                    'disconnect you and this page will freeze on "Stopping…".\n\n' +
                    `Open the panel directly at ${where} on the machine running the node first, ` +
                    'then stop the proxy from there.\n\nStop it anyway?',
            );
            if (!proceed) {
                input.checked = !wanted; // setting .checked fires no change event
                input.dataset.busy = '0';
                input.disabled = false;
                return;
            }
        }

        // In the testnet view the shared switches drive the *-testnet units via the
        // generic start/stop route; mainnet keeps its bespoke actions (the node's
        // start/stop is a dedicated endpoint, not /api/services/node).
        const unitKey = effectiveService(service);
        // Anything without a bespoke action goes through the generic route, so a new switch can
        // never fail in the browser for want of an entry here.
        const request = unitKey === service ? (SERVICE_ACTIONS[service] ?? start(service)) : (on, headers) => start(unitKey)(on, headers);

        // Into the Update Queue; the switch stays held until the job has finished.
        const job = await queueAction({
            title: `${wanted ? 'Starting' : 'Stopping'} ${name}${unitKey !== service ? ' (testnet-10)' : ''}`,
            request: (headers) => request(wanted, headers),
        });

        // Setting .checked does not fire change, so putting the switch back is
        // not another request.
        if (!job?.ok) input.checked = !wanted;
        input.dataset.busy = '0';
        input.disabled = false;
    });
}

// --- collapse (wide screens) ---

function setCollapsed(collapsed) {
    const sidebar = $('sidebar');
    sidebar.classList.toggle('collapsed', collapsed);
    const toggle = $('sidebar-toggle');
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.setAttribute('aria-label', collapsed ? 'Expand sidebar' : 'Collapse sidebar');
    toggle.title = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
    try {
        localStorage.setItem(SIDEBAR_KEY, collapsed ? 'collapsed' : 'expanded');
    } catch {
        /* private browsing; the preference just will not persist */
    }
}

$('sidebar-toggle').addEventListener('click', () => setCollapsed(!$('sidebar').classList.contains('collapsed')));

try {
    if (localStorage.getItem(SIDEBAR_KEY) === 'collapsed') setCollapsed(true);
} catch {
    /* no stored preference */
}

// --- drawer (narrow screens) ---

function openDrawer() {
    $('sidebar').classList.add('open');
    $('sidebar-scrim').hidden = false;
}
function closeDrawer() {
    $('sidebar').classList.remove('open');
    $('sidebar-scrim').hidden = true;
}

$('sidebar-open').addEventListener('click', openDrawer);
$('sidebar-scrim').addEventListener('click', closeDrawer);
document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeDrawer();
});
// Leaving the drawer width with the drawer "open" would strand the scrim.
window.addEventListener('resize', () => {
    if (!MOBILE()) closeDrawer();
});

// -------------------------------------------------------------- dashboard ---

let pollTimer = null;
const startPolling = () => {
    refreshStatus();
    if (!pollTimer) pollTimer = setInterval(refreshStatusPoll, 4000);
};
const stopPolling = () => {
    clearInterval(pollTimer);
    pollTimer = null;
    setMiningPolling(false);
    setHostPolling(false);
};

let lastStatus = null;
// The manager's process id for this run. A change means it restarted with
// different code underneath this tab.
let bootId = null;

/**
 * Reloads the page when the manager comes back as a different process, which is
 * what makes an edit under `dev.sh watch` appear without touching the browser,
 * and what stops a tab surviving a panel update from talking to an API it no
 * longer matches.
 *
 * It waits for a quiet moment first. Reloading out from under a half-typed form
 * or an open dialog would cost more than the staleness does, and the next poll
 * is four seconds away.
 */
function reloadIfManagerRestarted(id) {
    if (!id) return false;
    if (bootId === null) {
        bootId = id;
        return false;
    }
    if (id === bootId) return false;

    const typing = document.activeElement;
    const busy =
        document.querySelector('dialog[open]') ||
        (typing && ['INPUT', 'TEXTAREA', 'SELECT'].includes(typing.tagName));
    if (busy) return false;

    location.reload();
    return true;
}

const refreshStatusPoll = noOverlap(() => refreshStatus());

// The node whose dashboard is showing is mid-rebuild (refreshStatus). Read before a stop.
let indexRebuildShown = false;

// Below these, kaspad counts as idle: a busy rebuild writes megabytes a second and keeps a
// core or more busy.
const REBUILD_ACTIVE_WRITES = 512 * 1024; // bytes a second
const REBUILD_ACTIVE_CPU = 15; // percent of one core
// No growth, no writes and no CPU for this long reads as possibly stuck.
const REBUILD_QUIET_WARN_MS = 10 * 60_000;
let rebuildQuietSince = null;

/** "1h 04m" or "4m 12s": the rebuild's clock, which should visibly move. */
function fmtElapsed(iso) {
    const secs = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
    if (!Number.isFinite(secs)) return '–';
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
    return `${m}m ${String(s).padStart(2, '0')}s`;
}

/** "3 min" / "about 1 h 20 min" for a time left in minutes. */
function fmtMinutesLeft(minutes) {
    if (!(minutes > 0) || !Number.isFinite(minutes)) return null;
    if (minutes < 1) return 'under a minute';
    if (minutes < 60) return `about ${Math.round(minutes)} min`;
    const h = Math.floor(minutes / 60);
    const m = Math.round(minutes % 60);
    return `about ${h} h${m ? ` ${m} min` : ''}`;
}

/** The index size over time as a line, so growth is visible at a glance. */
function renderRebuildSpark(history) {
    const svg = $('rebuild-spark');
    const points = Array.isArray(history) ? history.filter((p) => Number.isFinite(p?.[0]) && Number.isFinite(p?.[1])) : [];
    if (points.length < 2) {
        // An <svg> has no `hidden` property: the attribute itself.
        svg.setAttribute('hidden', '');
        svg.innerHTML = '';
        return;
    }
    const [t0, t1] = [points[0][0], points[points.length - 1][0]];
    const max = Math.max(...points.map((p) => p[1]));
    const min = Math.min(...points.map((p) => p[1]));
    const span = Math.max(1, max - min);
    const xy = points.map(([t, b]) => {
        const x = t1 > t0 ? ((t - t0) / (t1 - t0)) * 300 : 300;
        const y = 33 - ((b - min) / span) * 30;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    svg.innerHTML =
        `<polyline class="area" points="0,36 ${xy.join(' ')} 300,36"></polyline>` +
        `<polyline class="line" points="${xy.join(' ')}"></polyline>`;
    svg.removeAttribute('hidden');
}

/**
 * kaspad's UTXO index rebuild. The node logs nothing and answers nothing until it is done,
 * so the panel shows what it can see from outside (lib/index-rebuild.js): the index growing
 * on disk, and the node's CPU and disk writes, which keep moving while the database
 * compacts and the size holds still. Returns how the sync bar should look.
 */
function renderIndexRebuild(rebuild, testnet) {
    indexRebuildShown = Boolean(rebuild);
    const box = $('index-rebuild');
    box.hidden = !rebuild;
    if (!rebuild) {
        rebuildQuietSince = null;
        return null;
    }
    const now = Date.now();
    const bytes = Number.isFinite(rebuild.bytes) ? rebuild.bytes : null;
    const rate = Number.isFinite(rebuild.bytesPerMinute) ? rebuild.bytesPerMinute : null;
    const writes = Number.isFinite(rebuild.writeBytesPerSec) ? rebuild.writeBytesPerSec : null;
    const cpu = Number.isFinite(rebuild.cpuPercent) ? rebuild.cpuPercent : null;
    const grewAt = rebuild.lastGrowthAt ? Date.parse(rebuild.lastGrowthAt) : null;
    const grewRecently = grewAt !== null && now - grewAt < 3 * 60_000;
    const busy = (writes !== null && writes >= REBUILD_ACTIVE_WRITES) || (cpu !== null && cpu >= REBUILD_ACTIVE_CPU);
    const measured = writes !== null || cpu !== null || rate !== null;

    let state;
    if (grewRecently || busy) {
        state = 'working';
        rebuildQuietSince = null;
    } else if (!measured) {
        state = 'measuring';
    } else {
        // Quiet since the index last grew (the server's history), or since this page saw it.
        const began = Date.parse(rebuild.since);
        rebuildQuietSince ??= Math.max(Number.isFinite(began) ? began : 0, grewAt !== null ? Math.min(grewAt, now) : now);
        state = now - rebuildQuietSince >= REBUILD_QUIET_WARN_MS ? 'quiet' : 'working';
    }
    box.dataset.state = state;

    const headline = $('rebuild-headline');
    const sub = $('rebuild-sub');
    if (state === 'quiet') {
        headline.textContent = `No activity from kaspad for ${fmtElapsed(new Date(rebuildQuietSince).toISOString())}`;
        sub.textContent =
            'The index has not grown and the node is barely using the CPU or the disk. Short pauses happen; ' +
            'if this lasts over half an hour, look at the Log tab before restarting anything.';
    } else if (state === 'measuring') {
        headline.textContent = 'Rebuilding the UTXO index';
        sub.textContent = 'Measuring progress: the first figures show within a minute.';
    } else {
        headline.textContent = 'Rebuilding the UTXO index: working';
        sub.textContent =
            rate > 0 && grewRecently
                ? `The index is growing by ${fmtSize(rate)} a minute.`
                : busy && bytes === null
                  ? 'kaspad is busy: it is using the CPU and writing to disk.'
                  : busy
                    ? 'kaspad is busy writing to disk. The size on disk holds still while the database compacts, and then grows again.'
                    : 'kaspad is working.';
    }

    $('rebuild-elapsed').textContent = rebuild.since ? fmtElapsed(rebuild.since) : '–';
    $('rebuild-written').textContent = bytes !== null ? fmtSize(bytes) : testnet ? 'not measured on testnet' : 'measuring…';
    $('rebuild-rate').textContent =
        rate === null
            ? testnet
                ? '–'
                : 'measuring…'
            : rate > 0
              ? `+${fmtSize(rate)} / min`
              : state === 'quiet'
                ? 'none'
                : busy
                  ? 'holding (compacting)'
                  : 'holding';
    $('rebuild-cpu').textContent =
        cpu === null ? 'measuring…' : `${Math.round(cpu)}%${cpu >= 100 ? ` (${(cpu / 100).toFixed(1)} cores)` : ''}`;
    $('rebuild-io').textContent = writes === null ? 'measuring…' : `${fmtSize(writes)}/s`;

    const estimate = rebuild.estimate && Number.isFinite(rebuild.estimate.percent) ? rebuild.estimate : null;
    const eta = $('rebuild-eta');
    if (estimate && rate > 0 && bytes !== null) {
        eta.textContent = fmtMinutesLeft((estimate.baselineBytes - bytes) / rate) ?? 'nearly done';
        eta.title = `Estimated from this node's last full index, ${fmtSize(estimate.baselineBytes)}.`;
    } else if (estimate) {
        eta.textContent = 'estimating…';
        eta.title = '';
    } else {
        eta.textContent = 'not known';
        eta.title =
            'kaspad reports no total. After this rebuild finishes, the panel remembers the full size, ' +
            'and the next rebuild shows a percentage and a time left.';
    }

    renderRebuildSpark(rebuild.history);

    $('index-rebuild-notice').textContent =
        'kaspad rebuilds the index once on its first start after updating to v2.3.0, and again if a rebuild was cut short. ' +
        'Until it finishes, the node answers nothing and connects to no peers. It can take an hour or more, and several on a slow disk. ' +
        'Leave it running: stopping or restarting the node starts the rebuild over. Settings you save meanwhile are applied by themselves when it is done.';

    return { state, percent: estimate?.percent ?? null, bytes };
}

async function refreshStatus() {
    let s;
    const testnet = networkView === 'testnet';
    try {
        s = await api(testnet ? '/api/status-testnet' : '/api/status');
    } catch {
        return;
    }
    if (reloadIfManagerRestarted(s.bootId)) return;
    // The view may have flipped while this was in flight; a stale answer for the
    // other node must not paint over the current one.
    if (testnet !== (networkView === 'testnet')) return;
    // lastStatus is read as "the mainnet node" elsewhere, so testnet never sets it.
    if (!testnet) lastStatus = s;

    const running = s.container.running;
    const synced = s.rpc.synced === true;

    // Progress comes from the server, which reconstructs it from kaspad's own
    // log. A blocks/headers ratio would read 0.0% for the entire header and
    // UTXO-set download and then jump, which is why it is not used here.
    const sync = s.sync;
    const pct = synced ? 100 : (sync?.percent ?? 0);

    // kaspad's UTXO index rebuild: no RPC, no P2P and no progress from the node until it
    // is done (lib/sync-progress.js INDEX_REBUILD_LINE). What it shows instead comes from outside
    // the node: the index growing on disk, and the node's CPU and disk writes.
    const rebuild = running ? (sync?.indexRebuild ?? null) : null;
    const rebuildView = renderIndexRebuild(rebuild, testnet);

    const bar = $('sync-bar');
    if (rebuildView) {
        // An estimate is a share of the last full index; without one the bar only says it is
        // moving, and a stuck node stops it.
        const known = rebuildView.percent !== null;
        $('sync-pct').textContent = known ? `~${rebuildView.percent}%` : rebuildView.bytes !== null ? fmtSize(rebuildView.bytes) : 'Working';
        $('sync-state').textContent = known ? 'Rebuilding the UTXO index (estimated)' : 'Rebuilding the UTXO index';
        bar.style.width = known ? `${Math.max(2, rebuildView.percent)}%` : '100%';
        bar.classList.toggle('estimated', known);
        bar.classList.toggle('indeterminate', !known);
        bar.classList.toggle('moving', rebuildView.state !== 'quiet');
        bar.classList.toggle('warn', rebuildView.state === 'quiet');
    } else {
        $('sync-pct').textContent = running ? `${pct.toFixed(pct >= 100 ? 0 : 1)}%` : '–';
        $('sync-state').textContent = !running
            ? 'node stopped'
            : !s.rpc.reachable && !sync
              ? 'starting up, no answer from the node yet'
              : (sync?.label ?? 'starting up') + (sync?.estimated ? ' (estimated)' : '');
        bar.style.width = `${pct}%`;
        bar.classList.toggle('estimated', Boolean(sync?.estimated) && !synced);
        bar.classList.remove('indeterminate', 'moving', 'warn');
    }

    const detail = $('sync-detail');
    if (rebuild) {
        detail.hidden = true;
    } else if (running && sync?.detail) {
        detail.hidden = false;
        detail.textContent = sync.detail;
    } else if (running && sync?.lastLine && !synced) {
        detail.hidden = false;
        detail.textContent = sync.lastLine;
    } else {
        detail.hidden = true;
    }

    renderSyncSteps(sync, synced, running, Boolean(rebuild));

    $('stat-blocks').textContent = fmtNum(s.rpc.dag?.blockCount);
    $('stat-headers').textContent = fmtNum(s.rpc.dag?.headerCount);
    $('stat-daa').textContent = fmtNum(s.rpc.dag?.virtualDaaScore);
    $('stat-diff').textContent = s.rpc.dag?.difficulty ? Number(s.rpc.dag.difficulty).toExponential(3) : '–';
    $('stat-mempool').textContent = fmtNum(s.rpc.info?.mempoolSize);

    const containerTag = $('stat-container');
    containerTag.textContent = s.container.status || 'absent';
    containerTag.className = `tag ${running ? 'ok' : 'off'}`;
    // The shared node switch/dot belong to the testnet unit while that view is on;
    // loadServices renders them from the testnet state then.
    if (networkView !== 'testnet') {
        setNavSwitch('node', running);
        setNavHealth('kaspad', !running ? 'bad' : synced ? 'ok' : 'warn');
    }
    $('stat-network').textContent = s.rpc.dag?.networkName || s.network;
    $('stat-version').textContent = s.version?.version || '–';
    $('stat-uptime').textContent = running ? fmtDuration(s.container.startedAt) : '–';
    $('stat-disk').textContent = fmtBytes(s.disk?.size);

    // Two facts, two fields, and neither can stand in for the other. The size
    // cannot say "switched off": absent bytes is also what a cold start looks
    // like while the disk walk is still filling its cache, so whether the index
    // is on comes from the node's own answer. It matters now that the index is
    // a setting rather than something the entrypoint forced on -- a node
    // running without one should say so.
    const utxoBytes = s.dataSplit?.utxoindexBytes;
    const indexed = s.rpc.info ? Boolean(s.rpc.info.isUtxoIndexed) : null;
    $('stat-utxo-size').textContent = indexed !== false && Number.isFinite(utxoBytes) ? fmtSize(utxoBytes) : '–';
    const utxoIndex = $('stat-utxo-index');
    utxoIndex.textContent = indexed === false ? 'disabled' : indexed ? 'enabled' : '–';
    utxoIndex.classList.toggle('warn', indexed === false);
    renderPruning(s.pruning, running);

    $('stat-peers').textContent = fmtNum(s.peers.total);
    $('stat-peers-in').textContent = fmtNum(s.peers.inbound);
    $('stat-peers-out').textContent = fmtNum(s.peers.outbound);

    const verdict = $('p2p-verdict');
    if (s.p2pReachable === true) {
        verdict.className = 'verdict ok';
        verdict.textContent = `Your port is open. ${s.peers.inbound} peer${s.peers.inbound === 1 ? '' : 's'} connected in from outside.`;
    } else if (s.p2pReachable === false) {
        verdict.className = 'verdict bad';
        verdict.textContent = 'Nobody has connected in yet. Forward the P2P port on your router to go public. It can take a while after a restart, so give it time.';
    } else if (rebuild) {
        verdict.className = 'verdict';
        verdict.textContent = 'No peers during the UTXO index rebuild: kaspad connects to the network once it is done.';
    } else {
        verdict.className = 'verdict';
        verdict.textContent = 'Waiting for peer information…';
    }

    // The Testnet view shows the testnet node's own ports (162xx/172xx/182xx);
    // mainnet's status never drives that table.
    if (networkView === 'testnet') renderTestnetPorts();
    else renderPorts(s);
    applyNodeGating(s);
}

async function renderTestnetPorts() {
    try {
        renderPorts(await api('/api/ports-testnet'));
    } catch {
        /* the next status poll tries again */
    }
}

/**
 * Mining and KaChat only make sense against a node that is up and caught up:
 * a stratum server on a syncing node hands miners stale work, and the indexer
 * would index a chain that is not there. The server refuses to enable them too
 * -- this just stops the UI offering something it will reject.
 */
/**
 * Mining and the K-Digital-Freedom-Indexer both read the chain, so neither does anything
 * useful until the node is running and caught up.
 *
 * That used to be enforced by locking the sections: the nav item refused to
 * open, and opening one while the node fell behind threw you back to Kaspad
 * with a toast. Which meant somebody could not read what mining offered, or set
 * a difficulty, or point the indexer at a network, until after an overnight
 * sync -- decisions they might reasonably want to make while waiting for it.
 *
 * So the door is open and the room is labelled. A banner at the top of each
 * says what is missing and what that costs, settings can be read and changed,
 * and the one thing still held back is starting the service, which genuinely
 * cannot work yet.
 */
function applyNodeGating(status) {
    const ready = Boolean(status?.ready);
    lockReason = ready
        ? null
        : !status?.container?.exists
          ? 'The Kaspa node is not installed yet. Install it on the Kaspad page.'
          : !status?.container?.running
            ? 'The Kaspa node is not running yet. Start it on the Kaspad page.'
            : !status?.rpc?.reachable
              ? 'The Kaspa node is still starting up.'
              : 'The Kaspa node is still syncing. This service reads the chain, so it stays quiet until that finishes.';

    // Never disabled, in either direction.
    //
    // These switches used to grey out whenever the node was not ready, which
    // made both halves of them unavailable: you could not stop something that
    // was running, and you could not start something that is perfectly capable
    // of waiting. Neither service needs the node to be up to be started -- the
    // bridge and the indexer both sit in a retry loop until it is there, which
    // is what they do anyway every time the node restarts underneath them.
    //
    // What the node's state changes is what the service can usefully do, and
    // the banner on the tab says that. It does not change who is allowed to
    // press the switch.
    for (const service of ['mining', 'kachat']) {
        const input = navSwitch(service);
        if (!input || input.dataset.busy === '1') continue;
        input.disabled = false;
        const label = input.closest('.switch');
        if (label) {
            label.title = ready
                ? `Start or stop ${SERVICE_NAMES[service]}`
                : `Start or stop ${SERVICE_NAMES[service]}. ${lockReason} It waits until then.`;
        }
    }

    // Nothing is locked any more; the tabs say why instead.
    for (const item of document.querySelectorAll('.nav-item[data-requires-node]')) {
        item.classList.remove('locked');
        item.removeAttribute('aria-disabled');
        item.title = item.querySelector('.label').textContent;
    }

    for (const tab of ['mining', 'kachat']) renderNodeBanner(tab, ready);
}

/**
 * The banner. Sits above everything in the tab, including the sub-nav, so it is
 * read before anything it applies to.
 */
function renderNodeBanner(tab, ready) {
    const section = document.getElementById(`tab-${tab}`);
    if (!section) return;

    let banner = section.querySelector(':scope > .node-banner');
    if (ready) return banner?.remove();

    if (!banner) {
        banner = document.createElement('div');
        banner.className = 'notice node-banner';
        section.prepend(banner);
    }
    banner.innerHTML = `
      <p><strong>${escapeHtml(lockReason)}</strong></p>
      <p class="muted">
        Everything here can be read and changed while you wait. Nothing will run
        against the chain until the node is up and caught up.
      </p>`;
}

/**
 * Every port gets a switch, and on a fresh install nearly all of them are off:
 * the node starts with P2P and the panel's own wRPC-JSON channel bound, and
 * nothing published. Every port is listed whether it is on or off -- showing
 * only the enabled ones would remove a port's own row when you switched it off,
 * leaving no way to switch it back on.
 */
// The whole IBD sequence, so it is obvious what has finished, what is running
// now, and what is still to come -- rather than one number with no context.
const SYNC_STEPS = [
    ['connecting', 'Connecting to peers'],
    ['proof', 'Pruning point proof'],
    ['trusted', 'Trusted blocks'],
    ['smt', 'Commitment state'],
    ['headers', 'Block headers'],
    ['utxoset', 'UTXO set'],
    ['blocks', 'Blocks'],
];

function renderSyncSteps(sync, synced, running, rebuilding = false) {
    const list = $('sync-steps');
    if (!running) {
        list.innerHTML = '';
        return;
    }
    // The rebuild comes before anything else: the steps after it wait for it.
    if (rebuilding) {
        list.innerHTML =
            '<li class="current"><span class="mark">•</span>Rebuilding the UTXO index</li>' +
            SYNC_STEPS.map(([, label]) => `<li class="todo" title="Starts once the index is rebuilt"><span class="mark"></span>${escapeHtml(label)}</li>`).join('');
        return;
    }
    const currentIndex = synced ? SYNC_STEPS.length : SYNC_STEPS.findIndex(([key]) => key === sync?.phase);
    list.innerHTML = SYNC_STEPS.map(([key, label], i) => {
        const cls = synced || i < currentIndex ? 'done' : i === currentIndex ? 'current' : 'todo';
        const mark = cls === 'done' ? '✓' : cls === 'current' ? '•' : '';
        const pctHere = cls === 'current' && sync?.phasePercent != null ? ` ${sync.phasePercent}%` : '';
        return `<li class="${cls}"><span class="mark">${mark}</span>${escapeHtml(label)}${pctHere}</li>`;
    }).join('');
}

/**
 * Kaspad keeps about thirty hours of block data and throws the rest away in
 * twelve-hour steps, so "when is the next one" has an exact answer and this
 * shows it as a countdown. How much space it gives back does not have an exact
 * answer, so the manager measures it instead, and the wording says which of the
 * two you are looking at.
 */
function renderPruning(p, running) {
    const el = $('stat-pruning');
    if (!el) return;

    if (!running || !p?.known) {
        el.textContent = '–';
        el.title = running ? 'Waiting for the node to report its pruning point.' : '';
        return;
    }

    // How the size was arrived at decides how it is worded. Measured across a
    // real prune is a fact; the other two are estimates and are not dressed up
    // as anything more than that.
    const phrasing = {
        measured: (v) => `the last one freed ${v}`,
        growth: (v) => `frees about ${v}`,
        window: (v) => `frees roughly ${v}`,
    };
    const note = p.freed
        ? phrasing[p.freed.source](fmtByteCount(p.freed.bytes))
        : `drops ${fmtNum(p.blocksPerStep)} blocks (${p.stepHours} hours of history)`;

    el.innerHTML =
        `${escapeHtml(fmtCountdown(p.secondsUntil))} <span class="muted">· ${escapeHtml(note)}</span>`;

    const lines = [
        `Kaspad keeps roughly ${p.retentionHours} hours of full block data and drops the oldest ${p.stepHours} hours at a time.`,
        `Next step when the chain reaches blue score ${Math.round(p.firesAtBlueScore).toLocaleString()}, which is ${Math.round(p.blueScoreRemaining).toLocaleString()} away.`,
    ];
    lines.push(`It drops ${fmtNum(p.blocksPerStep)} blocks, one ${p.stepHours} hour step of history.`);
    if (p.freed?.source === 'window' && p.estimated) {
        lines.push(
            `Size estimated from the ${fmtByteCount(p.consensusBytes)} of block data currently held: ` +
                `${fmtNum(p.estimated.retainedBlocks)} blocks at about ${fmtByteCount(p.estimated.perBlock)} each. ` +
                `This reads a little high, because the window also holds things a prune does not remove.`,
        );
    }
    if (p.freed?.source === 'growth' && p.projected) {
        lines.push(
            `Size measured from ${fmtByteCount(p.projected.observedBytes)} of growth over the last ` +
                `${fmtCountdown(p.projected.observedSeconds).replace(/^in /, '')}, scaled to a full cycle. ` +
                `A settled node sheds each cycle what it took on, so the two match.`,
        );
    }
    if (p.measured) {
        lines.push(
            p.measured.freedBytes >= 0
                ? `Last prune took ${fmtByteCount(p.measured.freedBytes)} off the volume.`
                : `The volume read ${fmtByteCount(-p.measured.freedBytes)} larger just after the last prune, which happens when the database has not compacted the deleted blocks away yet.`,
        );
    }
    el.title = lines.join('\n');
}

function fmtByteCount(bytes) {
    const n = Math.abs(Number(bytes) || 0);
    if (n >= 1e9) return `${(n / 1e9).toFixed(n / 1e9 >= 10 ? 0 : 1)} GB`;
    if (n >= 1e6) return `${Math.round(n / 1e6)} MB`;
    if (n >= 1e3) return `${Math.round(n / 1e3)} KB`;
    return `${Math.round(n)} B`;
}

/**
 * Hours out, this is rounded to five minutes. The estimate is never that
 * precise, and a to-the-minute figure that shifts on every refresh reads like
 * something is wrong when nothing is.
 */
function fmtCountdown(seconds) {
    const s = Math.max(0, Math.round(Number(seconds) || 0));
    if (s < 60) return 'any moment now';
    if (s >= 86_400) {
        const days = Math.round(s / 86_400);
        return `in ${days} day${days === 1 ? '' : 's'}`;
    }
    // Inside the last hour the minutes matter, so they are not rounded away.
    if (s < 3600) {
        const mins = Math.round(s / 60);
        return mins >= 60 ? 'in 1h' : `in ${mins}m`;
    }
    let h = Math.floor(s / 3600);
    let m = Math.round((s % 3600) / 300) * 5;
    if (m === 60) {
        h += 1;
        m = 0;
    }
    return m ? `in ${h}h ${m}m` : `in ${h}h`;
}

// A port switch the user just flipped, kept where they put it until the node
// reports the same thing back. Flipping a port restarts the node, and a status
// poll landing mid restart would otherwise redraw the switch from the state it
// is leaving -- which is the "flips back on its own" this fixes.
const pendingPorts = new Map(); // `${key}:${axis}` -> { value, until }
// Last table markup written, so a poll that changed nothing skips the DOM write
// -- what keeps the switches from churning (and feeling laggy) under the pointer.
let lastPortsHtml = '';

// --- Unsafe RPC vs RPC that other machines can reach (KQS-024) ---
// --unsaferpc lets any RPC client shut the node down or ban and add peers, so it must never meet
// an RPC endpoint published on the network or through Tunnel & domains. Not forbidden (an
// operator may know their firewall), but confirmed twice and flagged in red while both are true.
const RPC_PORT_KEYS = new Set(['grpc', 'borsh', 'json']);
const RPC_PROXY_KINDS = new Set(['borsh', 'json', 'grpc']);
let lastPortMatrix = [];

const unsafeRpcOn = () => Boolean(currentConfig?.flags?.unsaferpc);

/** How the node's RPC is reachable from other machines, in words ([] when it is not). */
function rpcPublishedVia() {
    const out = lastPortMatrix.filter((p) => RPC_PORT_KEYS.has(p.key) && p.public).map((p) => `${p.name} port ${p.port} on the network`);
    for (const p of proxies ?? []) {
        if (p.enabled !== false && RPC_PROXY_KINDS.has(p.target?.kind)) out.push(`${p.domain} through Tunnel & domains`);
    }
    return out;
}

function renderUnsafeRpcNotice() {
    const via = unsafeRpcOn() ? rpcPublishedVia() : [];
    const text = via.length
        ? `Unsafe RPC calls are on while the node's RPC is reachable from other machines (${via.join(', ')}). ` +
          'Anyone who can reach it can shut the node down or ban its peers. Turn off unsafe RPC (Kaspad, Settings) or stop publishing RPC.'
        : '';
    for (const id of ['unsafe-rpc-notice-ports', 'unsafe-rpc-notice-proxy']) {
        const el = $(id);
        if (!el) continue;
        el.hidden = !text;
        el.textContent = text;
    }
}

async function confirmUnsafeRpc(what) {
    return askConfirm(
        `${what}\n\nWith unsafe RPC calls on, anyone who can reach the node's RPC can shut the node down or ban and add its peers. ` +
            'Only do this if you are sure nothing outside your own machines can reach it.',
    );
}

$('cfg-flag-unsaferpc')?.addEventListener('change', async (event) => {
    const via = rpcPublishedVia();
    if (!event.target.checked || !via.length) return;
    if (!await confirmUnsafeRpc(`Turn on unsafe RPC calls while the node's RPC is reachable from other machines (${via.join(', ')})?`)) {
        event.target.checked = false;
    }
});

function renderPorts(s) {
    lastPortMatrix = s.portMatrix || [];
    renderUnsafeRpcNotice();
    const publishedSet = new Set(s.published.map((p) => (p.container || '').split('/')[0]));
    const now = Date.now();

    // The switch shows intent; the node's own reading catches up a few seconds
    // later. When it matches -- or the grace window lapses -- the hold is done.
    const effective = (key, axis, serverOn) => {
        const id = `${networkView}:${key}:${axis}`;
        const held = pendingPorts.get(id);
        if (!held) return serverOn;
        if (held.value === serverOn || now > held.until) {
            pendingPorts.delete(id);
            return serverOn;
        }
        return held.value;
    };

    const sw = (p, axis, on, enabled, title) =>
        `<label class="switch" title="${escapeHtml(title)}">
           <input type="checkbox" data-port="${p.key}" data-axis="${axis}" aria-label="${escapeHtml(`${p.name}, ${axis}`)}" ${on ? 'checked' : ''} ${enabled ? '' : 'disabled'}>
           <span class="track"></span>
         </label>`;

    const html = (s.portMatrix || [])
        .map((p) => {
            const live = publishedSet.has(String(p.port));
            const localOn = effective(p.key, 'local', p.local);
            const publicOn = effective(p.key, 'public', p.public);
            // The dot keeps telling the truth about what the node is doing, so a
            // held switch reads as "applying…" until the change actually lands.
            const applying = localOn !== p.local || publicOn !== p.public;
            const now = publicOn ? 'public' : localOn ? 'local' : 'off';
            const state = applying
                ? { cls: '', text: 'applying…' }
                : now === 'off'
                  ? p.forcedListen
                      ? { cls: 'warn', text: 'internal only, in use by another service in this stack' }
                      : { cls: 'off', text: 'not published' }
                  : now === 'local'
                    ? { cls: 'warn', text: 'reachable from this machine only (127.0.0.1)' }
                    : live
                      ? { cls: 'ok', text: 'public, reachable from the network (0.0.0.0)' }
                      : { cls: '', text: 'applying…' };
            // Local is the base switch; Public sits on top of it, so it only
            // opens once the port is at least local. Pinned ports are always
            // local, so their Public switch is free to move.
            const localCell = p.pinned
                ? `<span class="locked" title="${escapeHtml(p.localNote)}">always</span>`
                : sw(p, 'local', localOn, true, p.localNote);
            const publicCell = sw(p, 'public', publicOn, p.pinned || localOn, p.publicNote);
            const title = `${p.name}: ${state.text}${p.required ? '. This is the one to forward on your router to be a public node.' : ''}`;
            return `<tr title="${escapeHtml(title)}">
      <td class="port"><span class="dot ${state.cls}"></span>${p.port}</td>
      <td>${escapeHtml(p.name)}${p.required ? ' <span class="tag">required</span>' : ''}</td>
      <td class="toggle">${localCell}</td>
      <td class="toggle">${publicCell}</td>
      <td><button class="ghost" data-portcheck="${p.port}" ${p.public ? '' : 'disabled'}>Test</button></td>
    </tr>`;
        })
        .join('');
    // Steady state renders the identical string every poll; skipping the write
    // then leaves the switches (and any focus/press state) alone.
    if (html !== lastPortsHtml) {
        lastPortsHtml = html;
        $('ports-body').innerHTML = html;
    }
}

// Flipping either switch restarts the node with that change applied.
$('ports-body').addEventListener('change', async (event) => {
    const { port: key, axis } = event.target.dataset ?? {};
    if (!key || !axis) return;
    const value = event.target.checked;
    if (value && axis === 'public' && RPC_PORT_KEYS.has(key) && unsafeRpcOn()) {
        const name = lastPortMatrix.find((p) => p.key === key)?.name ?? key;
        if (!await confirmUnsafeRpc(`Open ${name} to the network while unsafe RPC calls are on?`)) {
            event.target.checked = false;
            return;
        }
    }
    // Hold the intent so the next status poll cannot redraw it back while the
    // node restarts with the change. renderPorts clears the hold once the node
    // reports the same value, or after this grace window if it never takes.
    // The Testnet view drives the testnet node only; mainnet is never touched from it.
    const hold = `${networkView}:${key}:${axis}`;
    pendingPorts.set(hold, { value, until: Date.now() + 60_000 });
    event.target.disabled = true;
    try {
        const route = networkView === 'testnet' ? `/api/ports-testnet/${key}` : `/api/ports/${key}`;
        await api(route, { method: 'POST', body: { [axis]: value } });
    } catch (e) {
        // The node was not changed; drop the hold and put the switch back.
        pendingPorts.delete(hold);
        event.target.checked = !value;
        toast(e.message, 'bad');
    } finally {
        event.target.disabled = false;
    }
});

document.addEventListener('click', async (event) => {
    const port = event.target.dataset?.portcheck;
    if (!port) return;
    event.target.disabled = true;
    event.target.textContent = 'Testing…';
    try {
        const r = await api(`/api/portcheck?port=${port}`);
        // No address in the message (screen-recording safe): it is this connection's.
        toast(`Your public address, port ${r.port}, is ${r.open ? 'open' : 'closed'}. ${r.note}`, r.open ? 'good' : 'bad');
    } catch (e) {
        toast(e.message, 'bad');
    } finally {
        event.target.disabled = false;
        event.target.textContent = 'Test';
    }
});

// The same three actions as the sidebar switch, so the same overlay.
for (const button of document.querySelectorAll('[data-node]')) {
    button.addEventListener('click', async () => {
        const action = button.dataset.node;
        await queueAction({
            title: `${ACTION_VERBS[action] ?? action} the node`,
            request: (headers) => api(`/api/node/${action}`, { method: 'POST', headers }),
        });
    });
}


// ---------------------------------------------------------------- updates ---

let latestRelease = null;

/**
 * The one update-status look, shared by every "Check for updates" in the panel
 * so kaspad, mining and every app read the same way as Global settings: a lit,
 * breathing arrow when an update is waiting, a calm green tick when current,
 * red on error, and plain for "nothing to compare yet". `state` is one of
 * 'checking' | 'info' | 'available' | 'current' | 'error'.
 */
function setUpdateStatus(el, state, text) {
    if (!el) return;
    el.hidden = false;
    const cls = { available: 'available', current: 'current', error: 'error' }[state] ?? '';
    el.className = cls ? `update-status ${cls}` : 'update-status';
    const prefix = state === 'available' ? '⬆ ' : state === 'current' ? '✓ ' : '';
    el.textContent = `${prefix}${text}`;
}

// --- Global settings > Updates: every running app's updates in one list ---

/**
 * One row per app switched on in the sidebar (and shown in this network view): its build, its
 * update status as its own Updates tab shows it, and Check / Update / Open. Check and Update
 * press that app's own buttons, so they behave exactly as there (confirmations included), and
 * Update is only pressable when the app's own is (a check found one). KasSigner writes firmware
 * to a device, so it only gets Open. Refreshed every second while this sub-tab is on screen.
 */
const APP_UPDATES = [
    { tab: 'kaspad', sub: 'updates', status: 'update-status', check: 'check-update', update: 'apply-update', build: 'stat-version' },
    { tab: 'kachat', sub: 'kachat-updates', status: 'kachat-update-status', check: 'kachat-check', update: 'kachat-update', build: 'kachat-build' },
    { tab: 'names', sub: 'names-updates', status: 'kd-update-status', check: 'kd-check', update: 'kd-update', build: 'kd-installed' },
    { tab: 'desktop', sub: 'desktop-updates', status: 'desktop-update-status', check: 'desktop-check', update: 'desktop-update', build: 'desktop-build' },
    { tab: 'nextcloud', sub: 'nextcloud-updates', status: 'nextcloud-update-status', check: 'nextcloud-check', update: 'nextcloud-update', build: 'nextcloud-build' },
    { tab: 'bot', sub: 'bot-updates', status: 'bot-update-status', check: 'bot-check', update: 'bot-update', build: 'bot-build' },
    { tab: 'kassigner', sub: 'kassigner-updates', status: 'kassigner-update-status', check: 'kassigner-check', update: null, build: 'kassigner-build' },
];
let globalAppTimer = null;
let globalAppKey = '';

function runningApps() {
    return APP_UPDATES.filter((a) => {
        const row = document.querySelector(`.nav-item[data-tab="${a.tab}"]`)?.closest('.nav-row');
        return row && row.offsetParent !== null && row.querySelector('input[data-service]')?.checked;
    });
}

function setGlobalAppUpdates(on) {
    clearInterval(globalAppTimer);
    globalAppTimer = null;
    if (!on) return;
    globalAppKey = '';
    renderGlobalAppUpdates();
    globalAppTimer = setInterval(() => {
        if (!$('sub-global-update')?.classList.contains('active') || !$('tab-global')?.classList.contains('active')) {
            return setGlobalAppUpdates(false);
        }
        renderGlobalAppUpdates();
    }, 1000);
}

function renderGlobalAppUpdates() {
    const box = $('global-app-updates');
    if (!box) return;
    const apps = runningApps();
    const key = apps.map((a) => a.tab).join(',');
    // Rows are built when the set of apps changes and updated in place otherwise, so a button is
    // never replaced under the pointer.
    if (key !== globalAppKey) {
        globalAppKey = key;
        box.innerHTML = apps.length
            ? apps
                  .map((a) => {
                      const label = el('.label', document.querySelector(`.nav-item[data-tab="${a.tab}"]`))?.textContent || a.tab;
                      return `<div class="app-update-row" data-app="${a.tab}">
                        <div class="app-update-what"><strong>${escapeHtml(label)}</strong><small data-f="build"></small></div>
                        <div class="app-update-status" data-f="status"></div>
                        <div class="row">
                          <button type="button" class="ghost mini" data-press="${a.check}">Check</button>
                          ${a.update ? `<button type="button" class="primary mini" data-press="${a.update}" disabled>Update</button>` : ''}
                          <button type="button" class="ghost mini" data-open="${a.tab}/${a.sub}">Open</button>
                        </div>
                      </div>`;
                  })
                  .join('')
            : '<p class="muted">No apps switched on.</p>';
    }
    for (const a of apps) {
        const row = box.querySelector(`[data-app="${a.tab}"]`);
        if (!row) continue;
        const status = $(a.status);
        const statusBox = row.querySelector('[data-f="status"]');
        statusBox.textContent = status?.textContent?.trim() || 'Not checked yet.';
        statusBox.className = `app-update-status ${status?.className?.replace(/\bverdict\b/, '') ?? ''}`;
        row.querySelector('[data-f="build"]').textContent = $(a.build)?.textContent?.trim() || '';
        if (a.update) row.querySelector(`[data-press="${a.update}"]`).disabled = Boolean($(a.update)?.disabled);
    }
    const ready = updatableApps().length;
    const all = $('global-apps-update-all');
    if (all && !bulkQueueing) {
        all.disabled = ready === 0;
        all.textContent = ready ? `Update all (${ready})` : 'Update all';
        all.title = ready ? '' : 'Check all first: this updates the apps a check found an update for.';
    }
}

/** The listed apps whose own Update button a check has made pressable. */
const updatableApps = () => runningApps().filter((a) => a.update && $(a.update) && !$(a.update).disabled);

$('global-app-updates')?.addEventListener('click', (event) => {
    const press = event.target.closest('[data-press]');
    if (press && !press.disabled) {
        $(press.dataset.press)?.click();
        return;
    }
    const open = event.target.closest('[data-open]');
    if (open) {
        const [tab, sub] = open.dataset.open.split('/');
        selectTab(tab);
        selectSubtab($(`tab-${tab}`), sub);
    }
});

$('global-apps-check-all')?.addEventListener('click', () => {
    for (const a of runningApps()) $(a.check)?.click();
});

/*
 * Update all: one question for the lot, then each app's own Update button, pressed one at a
 * time. Each is let through to the manager before the next is pressed, so the Update Queue
 * gets them in list order and runs them one after another, every one through its app's usual
 * update. The Update Queue page opens at the end, where they can all be watched.
 */
let bulkConfirmed = false;
let bulkQueueing = false;

/**
 * Resolves once the queueAction a press started has had its answer from the manager, so the
 * next press queues behind it, with whether that answer was a job. A request that failed, or
 * was answered on the spot, queued nothing. A press that starts no request (its button had
 * gone stale) is given up on after three seconds; anything else after twenty.
 */
function settledQueueing(before, jobsBefore) {
    const began = Date.now();
    return new Promise((resolve) => {
        let started = false;
        const tick = () => {
            if (queueActionsInFlight > before) started = true;
            const waited = Date.now() - began;
            if ((started && queueActionsInFlight <= before) || (!started && waited > 3000) || waited > 20_000) {
                return resolve(queueActionJobs > jobsBefore);
            }
            setTimeout(tick, 150);
        };
        tick();
    });
}

$('global-apps-update-all')?.addEventListener('click', async () => {
    const apps = updatableApps();
    if (!apps.length || bulkQueueing) return;
    const label = (a) => el('.label', document.querySelector(`.nav-item[data-tab="${a.tab}"]`))?.textContent || a.tab;
    if (
        !await askConfirm(
            `Update ${apps.length} app${apps.length === 1 ? '' : 's'}?\n\n` +
                'They go into the Update Queue and run one after another, in this order:\n\n' +
                `${apps.map((a) => `• ${label(a)}`).join('\n')}\n\n` +
                'Each one is unavailable while it rebuilds; the rest keep running.',
        )
    ) {
        return;
    }
    const button = $('global-apps-update-all');
    bulkQueueing = true;
    button.disabled = true;
    let sent = 0;
    let pressed = 0;
    try {
        for (const [i, a] of apps.entries()) {
            const target = $(a.update);
            if (!target || target.disabled) continue;
            pressed += 1;
            button.textContent = `Queueing ${i + 1} of ${apps.length}…`;
            const before = queueActionsInFlight;
            const jobsBefore = queueActionJobs;
            bulkConfirmed = true;
            try {
                target.click(); // its own confirmation is answered by the one above
            } finally {
                bulkConfirmed = false;
            }
            if (await settledQueueing(before, jobsBefore)) {
                sent += 1;
                // Queued: off until it is checked again, so a second Update all cannot queue it twice.
                // One whose request failed stays pressable, to be tried again.
                target.disabled = true;
            }
        }
    } finally {
        bulkQueueing = false;
        renderGlobalAppUpdates();
    }
    const missed = pressed - sent;
    toast(
        `${sent} update${sent === 1 ? '' : 's'} queued. They run one after another.` +
            (missed ? ` ${missed} did not queue, and can be pressed again.` : ''),
        missed ? 'bad' : '',
    );
    selectTab('queue');
});

$('check-update').addEventListener('click', async () => {
    const status = $('update-status');
    setUpdateStatus(status, 'checking', 'Checking GitHub…');
    // The answer is about the node that was on screen when asked; after a switch it would
    // let Update act on the other one.
    const view = networkView;
    try {
        const r = await api(`/api/update/check${view === 'testnet' ? '?net=testnet' : ''}`);
        if (networkView !== view) return;
        latestRelease = r;
        $('upstream-repo').textContent = r.repo;
        $('apply-update').disabled = !r.updateAvailable || !r.hasLinuxAsset;

        if (r.updateAvailable) {
            let text = `${r.latest} is available (you run ${r.current || 'an unknown version'}).`;
            if (!r.hasLinuxAsset) {
                text += ' That release has no linux build attached, so it cannot be installed automatically.';
            }
            setUpdateStatus(status, 'available', text);
        } else {
            setUpdateStatus(status, 'current', `Up to date: running ${r.current || '?'}, the newest release.`);
        }
        if (r.notes) {
            $('release-notes').hidden = false;
            $('release-notes-body').textContent = r.notes;
        }
    } catch (e) {
        if (networkView === view) setUpdateStatus(status, 'error', e.message);
    }
});

/** Whether release `tag` is `min` or newer (same rule as lib/kaspad-args.js versionAtLeast). */
function versionAtLeast(tag, min) {
    const parse = (v) => /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? '').trim())?.slice(1).map(Number) ?? null;
    const a = parse(tag);
    const b = parse(min);
    if (!a || !b) return false;
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
    return true;
}

// kaspad v2.3.0 changed the UTXO index's format, so the first start on it from an older
// release rebuilds the whole index (lib/sync-progress.js INDEX_REBUILD_LINE).
const INDEX_FORMAT_VERSION = 'v2.3.0';

/** What an update from `from` (null when unknown) to `to` does to the node's data. */
function updateDataNote(from, to) {
    if (versionAtLeast(to, INDEX_FORMAT_VERSION) && !(from && versionAtLeast(from, INDEX_FORMAT_VERSION))) {
        return (
            `Your chain data is kept, but with the UTXO index on (the default) the first start on ${to} rebuilds that index. ` +
            'It can take an hour or more, and several on a slow disk. The node answers nothing until it is done, and the dashboard says when it is rebuilding. ' +
            'Leave it running: stopping or restarting the node in that time starts the rebuild over.'
        );
    }
    return 'Your chain data is kept, so there is no resync.';
}

$('apply-update').addEventListener('click', async () => {
    if (!latestRelease) return;
    const testnet = networkView === 'testnet';
    const ok = await askConfirm(
        `Update ${testnet ? 'the testnet-10 kaspad' : 'kaspad'} to ${latestRelease.latest}?\n\n` +
            'The node will stop for a moment while the new version is installed. ' +
            updateDataNote(latestRelease.current, latestRelease.latest),
    );
    if (!ok) return;

    await queueAction({
        title: `Updating ${testnet ? 'the testnet kaspad' : 'kaspad'} to ${latestRelease.latest}`,
        request: async (headers) => {
            const r = await api('/api/update/apply', { method: 'POST', body: { version: latestRelease.latest, testnet }, headers });
            return r.alreadyCurrent ? { ...r, message: 'Already on the newest version. Nothing to do.' } : r;
        },
    });
});

// --- release picker ---

/**
 * Which releases exist upstream, so a specific one can be installed rather than
 * only the newest. The node is built from a release archive, so this is the
 * equivalent of choosing a branch, and it is also how you go back to an older
 * version after a bad one.
 */
async function loadReleasePicker({ force = false } = {}) {
    const select = $('release-pick');
    try {
        const { releases } = await api(`/api/update/releases${force ? '?force=1' : ''}`);
        const stable = releases.filter((r) => !r.prerelease);
        const pre = releases.filter((r) => r.prerelease);
        const opts = (list) => list.map((r) => `<option value="${escapeHtml(r.tag)}">${escapeHtml(r.tag)}</option>`).join('');
        select.innerHTML =
            '<option value="">newest release</option>' +
            (stable.length ? `<optgroup label="Releases">${opts(stable)}</optgroup>` : '') +
            // Prereleases are separated rather than hidden: running one is a
            // deliberate act, not something to stumble into from a flat list.
            (pre.length ? `<optgroup label="Prereleases">${opts(pre)}</optgroup>` : '');
        return releases.length;
    } catch (e) {
        select.innerHTML = '<option value="">newest release</option>';
        throw e;
    }
}

$('release-pick').addEventListener('change', () => {
    $('install-release').disabled = !$('release-pick').value;
});

$('releases-scan').addEventListener('click', async () => {
    const button = $('releases-scan');
    button.disabled = true;
    try {
        const count = await loadReleasePicker({ force: true });
        toast(`${count} releases upstream.`);
    } catch (e) {
        toast(e.message, 'bad');
    } finally {
        button.disabled = false;
    }
});

$('install-release').addEventListener('click', async () => {
    const version = $('release-pick').value;
    if (!version) return;
    const running = latestRelease?.current;
    if (
        !await askConfirm(
            `Install kaspad ${version}?\n\n` +
                (running ? `You are running ${running}. ` : '') +
                `The node stops for a moment while it is built. ${updateDataNote(running, version)}`,
        )
    ) {
        return;
    }
    await queueAction({
        title: `Installing ${networkView === 'testnet' ? 'the testnet kaspad' : 'kaspad'} ${version}`,
        request: (headers) => api('/api/update/apply', { method: 'POST', body: { version, testnet: networkView === 'testnet' }, headers }),
    });
});

// --------------------------------------------------------------- settings ---

let currentConfig = null;

const FLAGS = [
    'utxoindex',
    'covenantIndex',
    'archival',
    'unsaferpc',
    'perfMetrics',
    'disableUpnp',
    'noDnsSeed',
    'enableUnsyncedMining',
    'sanity',
    'noLogFiles',
];

async function loadSettings() {
    const testnet = networkView === 'testnet';
    const r = await api(testnet ? '/api/config-testnet' : '/api/config');
    // The other node's settings, after a switch: kept, Save would send them to this one.
    if ((networkView === 'testnet') !== testnet) return;
    currentConfig = r.config;
    const c = r.config;

    // The testnet node is always testnet-10. This node offers Testnet 10 only when it is
    // already on it from before the Testnet view had its own node.
    $('cfg-network').querySelector('option[value="testnet-10"]').hidden = !testnet && c.network !== 'testnet-10';
    $('cfg-network').value = c.network;
    $('cfg-network').disabled = testnet;

    for (const flag of FLAGS) $(`cfg-flag-${flag}`).checked = Boolean(c.flags[flag]);
    renderUnsafeRpcNotice();

    $('cfg-loglevel').value = c.tuning.logLevel;
    $('cfg-outpeers').value = c.tuning.outpeers;
    $('cfg-maxinpeers').value = c.tuning.maxinpeers;
    $('cfg-rpcmaxclients').value = c.tuning.rpcmaxclients;
    $('cfg-maxtracked').value = c.tuning.maxTrackedAddresses;
    $('cfg-ramscale').value = c.tuning.ramScale;
    $('cfg-retention').value = c.tuning.retentionPeriodDays ?? '';
    $('cfg-asyncthreads').value = c.tuning.asyncThreads ?? '';
    const preset = $('cfg-rocksdb');
    const stored = c.tuning.rocksdbPreset || '';
    // 'default' is kaspad's name for what the empty choice already means.
    preset.value = stored === 'default' ? '' : stored;
    settingsNode = { version: r.nodeVersion ?? null, optionMin: r.optionMin ?? {} };
    renderNodeOptionGates();

    $('cfg-externalip').value = c.peering.externalip;
    $('cfg-externalip-auto').checked = Boolean(c.peering.externalipAuto);
    reflectExternalIpAuto();
    $('cfg-uacomment').value = c.peering.uacomment;
    $('cfg-addpeers').value = (c.peering.addPeers || []).join('\n');
    $('cfg-connectpeers').value = (c.peering.connectPeers || []).join('\n');
    $('cfg-extraargs').value = (c.extraArgs || []).join('\n');

    networksMeta = r.networks;
    $('args-preview').textContent = r.argsPreview.join(' \\\n  ');
}

let networksMeta = null;

// The kaspad release the shown node is pinned to, and the oldest release each newer
// option works on (lib/kaspad-args.js NODE_OPTION_MIN). kaspad refuses to start on an
// option it does not know, and saving one is refused too; this greys them out first.
let settingsNode = { version: null, optionMin: {} };

function renderNodeOptionGates() {
    const { version, optionMin } = settingsNode;
    const ok = (min) => !min || versionAtLeast(version, min);

    // Switching it off is always allowed, so a box that is on stays usable.
    const cov = $('cfg-flag-covenantIndex');
    const utxo = $('cfg-flag-utxoindex').checked;
    if (!utxo) cov.checked = false;
    const covOk = ok(optionMin.covenantIndex);
    cov.disabled = !cov.checked && (!covOk || !utxo);
    $('cfg-covenant-note').textContent = !covOk
        ? `(needs kaspad ${optionMin.covenantIndex} or newer; this node is on ${version ?? 'an unknown version'})`
        : !utxo
          ? '(needs the UTXO index)'
          : '';

    const select = $('cfg-rocksdb');
    for (const option of select.options) {
        const min = optionMin[option.value];
        if (!option.value || !min) continue;
        const usable = ok(min);
        option.disabled = !usable && select.value !== option.value;
        option.textContent = usable ? option.dataset.label : `${option.dataset.label} (needs kaspad ${min} or newer)`;
    }
}

$('cfg-flag-utxoindex').addEventListener('change', renderNodeOptionGates);

const lines = (id) =>
    $(id)
        .value.split('\n')
        .map((v) => v.trim())
        .filter(Boolean);

function collectConfig() {
    const flags = {};
    for (const flag of FLAGS) flags[flag] = $(`cfg-flag-${flag}`).checked;
    return {
        network: $('cfg-network').value,
        // Owned by the Ports card, which applies immediately; pass the current
        // per-port levels straight through so saving settings cannot revert them.
        expose: { ...currentConfig.expose },
        flags,
        tuning: {
            logLevel: $('cfg-loglevel').value,
            outpeers: $('cfg-outpeers').value,
            maxinpeers: $('cfg-maxinpeers').value,
            rpcmaxclients: $('cfg-rpcmaxclients').value,
            maxTrackedAddresses: $('cfg-maxtracked').value,
            ramScale: $('cfg-ramscale').value,
            retentionPeriodDays: $('cfg-retention').value,
            asyncThreads: $('cfg-asyncthreads').value,
            rocksdbPreset: $('cfg-rocksdb').value,
        },
        peering: {
            externalip: $('cfg-externalip').value,
            externalipAuto: $('cfg-externalip-auto').checked,
            uacomment: $('cfg-uacomment').value,
            addPeers: lines('cfg-addpeers'),
            connectPeers: lines('cfg-connectpeers'),
        },
        extraArgs: lines('cfg-extraargs'),
    };
}

$('settings-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const err = $('settings-error');
    err.hidden = true;
    try {
        const route = networkView === 'testnet' ? '/api/config-testnet' : '/api/config';
        await api(route, { method: 'PUT', body: { config: collectConfig() } });
        setTimeout(loadSettings, 1500);
    } catch (e) {
        err.textContent = e.message;
        err.hidden = false;
    }
});

$('settings-reset').addEventListener('click', () => loadSettings());

// When auto-follow is on the manager owns the External IP, so the manual field
// and its button step aside rather than pretend to be in charge.
function reflectExternalIpAuto() {
    const auto = $('cfg-externalip-auto').checked;
    $('cfg-externalip').disabled = auto;
    $('cfg-externalip-detect').disabled = auto;
    $('cfg-externalip').placeholder = auto ? 'kept in step with your connection' : 'auto-detected';
}

$('cfg-externalip-auto').addEventListener('change', reflectExternalIpAuto);

$('cfg-externalip-detect').addEventListener('click', async () => {
    const btn = $('cfg-externalip-detect');
    btn.disabled = true;
    try {
        const { ip } = await api('/api/node/external-ip');
        $('cfg-externalip').value = ip;
        toast(`Filled in ${ip}. Save settings to apply it.`);
    } catch (e) {
        toast(e.message, 'bad');
    } finally {
        // Leave it disabled if auto took over in the meantime; otherwise re-enable.
        reflectExternalIpAuto();
    }
});

// ----------------------------------------------------------------- mining ---

let miningConfig = null;
let miningTimer = null;
let miningPublicIp = null;
let miningLan = null;
let miningExtraSubnets = null;

// Worker hashrate arrives in GH/s (the bridge's own unit).
function fmtHashrate(ghs) {
    const n = Number(ghs);
    if (!Number.isFinite(n) || n <= 0) return '0';
    const units = ['GH/s', 'TH/s', 'PH/s', 'EH/s'];
    let value = n;
    let unit = 0;
    while (value >= 1000 && unit < units.length - 1) {
        value /= 1000;
        unit++;
    }
    return `${value.toFixed(value < 10 ? 2 : value < 100 ? 1 : 0)} ${units[unit]}`;
}

// The node's network hashrate is a raw hashes/second count, not GH/s.
function fmtRawHashrate(hs) {
    const n = Number(hs);
    if (!Number.isFinite(n) || n <= 0) return '–';
    return fmtHashrate(n / 1e9);
}

function fmtSeconds(secs) {
    const n = Number(secs);
    if (!Number.isFinite(n) || n <= 0) return '–';
    const d = Math.floor(n / 86400);
    const h = Math.floor((n % 86400) / 3600);
    const m = Math.floor((n % 3600) / 60);
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    if (m) return `${m}m`;
    return `${Math.floor(n)}s`;
}

function renderInstances(instances) {
    $('instances-body').innerHTML = instances
        .map(
            (inst, i) => `<tr data-i="${i}">
      <td><input type="number" class="inst-port" min="1024" max="65535" value="${inst.stratumPort}"></td>
      <td><input type="number" class="inst-diff" min="1" value="${inst.minShareDiff}"></td>
      <td style="text-align:center"><input type="checkbox" class="inst-pub" ${inst.publish !== false ? 'checked' : ''}></td>
      <td><button type="button" class="ghost danger inst-del" title="Remove">×</button></td>
    </tr>`,
        )
        .join('');
}

function collectInstances() {
    return [...document.querySelectorAll('#instances-body tr')].map((row) => ({
        stratumPort: Number(el('.inst-port', row).value),
        minShareDiff: Number(el('.inst-diff', row).value),
        publish: el('.inst-pub', row).checked,
    }));
}

$('instance-add').addEventListener('click', () => {
    const next = collectInstances();
    const highest = next.reduce((max, i) => Math.max(max, i.stratumPort || 0), 5554);
    next.push({ stratumPort: highest + 1, minShareDiff: 512, publish: true });
    renderInstances(next);
});

$('instances-body').addEventListener('click', (event) => {
    if (!event.target.classList.contains('inst-del')) return;
    const rows = collectInstances();
    if (rows.length <= 1) return toast('At least one stratum port is required.', 'bad');
    const index = Number(event.target.closest('tr').dataset.i);
    renderInstances(rows.filter((_, i) => i !== index));
});

// Stratum ports shown on Connect: the testnet bridge listens on the mainnet ports + 100.
let miningPortOffset = 0;
const miningQuery = () => (networkView === 'testnet' ? '?net=testnet' : '');

// ---- Testnet: the CPU miner card ----
async function loadCpuMiner() {
    const r = await api('/api/cpuminer');
    const s = r.state ?? {};
    const tag = $('cpuminer-state');
    tag.textContent = !s.installed ? 'not installed' : s.running ? 'mining' : 'stopped';
    tag.className = `tag ${!s.installed ? 'off' : s.running ? 'ok' : ''}`;
    const h = r.stats?.hashrate;
    $('cpuminer-hashrate').textContent = s.running && h ? `${h.value} ${h.unit}` : '–';
    $('cpuminer-blocks').textContent = s.running ? fmtNum(r.stats?.blocks ?? 0) : '–';
    const note = $('cpuminer-note');
    note.hidden = !(s.running && r.stats?.notSynced) && Boolean(r.config.address);
    note.className = 'verdict';
    note.textContent = !r.config.address
        ? 'Set your testnet reward address and save, then switch the miner on in the sidebar.'
        : 'Waiting for the testnet node to finish syncing; the miner starts hashing once it has.';
    // Never overwrite what someone is typing.
    if (document.activeElement !== $('cpuminer-address')) $('cpuminer-address').value = r.config.address;
    if (document.activeElement !== $('cpuminer-threads')) $('cpuminer-threads').value = r.config.threads;
    $('cpuminer-threads').max = r.cpus;
    $('cpuminer-cores').textContent = `of ${r.cpus} cores`;
    const last = $('cpuminer-last');
    last.hidden = !(s.running && r.stats?.lastLine);
    last.textContent = r.stats?.lastLine ?? '';
}

$('cpuminer-save')?.addEventListener('click', async () => {
    const body = { address: $('cpuminer-address').value.trim(), threads: Number($('cpuminer-threads').value) };
    $('cpuminer-save').disabled = true;
    try {
        const r = await api('/api/cpuminer', { method: 'PUT', body });
        toast(r.jobId ? 'Saved. Restarting the miner with the new settings.' : 'Saved.');
        await loadCpuMiner();
    } catch (e) {
        toast(e.message, 'bad');
    } finally {
        $('cpuminer-save').disabled = false;
    }
});

async function loadMining() {
    if (networkView === 'testnet') return loadCpuMiner();
    const r = await api(`/api/mining${miningQuery()}`);
    miningPortOffset = r.stratumOffset ?? 0;
    miningConfig = r.config;
    miningPublicIp = r.publicIp;
    miningLan = r.lan;
    miningExtraSubnets = r.extraSubnets ?? '';
    const c = r.config;

    $('mining-vardiff').checked = c.varDiff;
    $('mining-spm').value = c.sharesPerMin;
    $('mining-pow2').checked = c.pow2Clamp;
    $('mining-vdstats').checked = c.varDiffStats;
    $('mining-extranonce').value = c.extranonceSize;
    $('mining-blockwait').value = c.blockWaitTimeMs;
    $('mining-tag').value = c.coinbaseTagSuffix;
    $('mining-logfile').checked = c.logToFile;
    $('mining-dash').checked = c.publishDashboard;
    renderInstances(c.instances);

    const blockers = $('mining-blockers');
    blockers.hidden = !r.blockers.length;
    blockers.textContent = r.blockers.join(' ');

    renderMiningState(r.container, r.stats);
    // Same release as the node, so a mismatch here means an update only got
    // half way. Blank when mining is off and there is no container to ask.
    $('mining-version').textContent = r.version || '';
    renderStratumTargets(c);
    renderEconomics(r);
    syncMinersToggle();
    // renderEconomics just drew the live figure; if the user is in what-if mode
    // put their typed hashrate back in charge of the numbers.
    if (!useMyMiners) recalcProjection();
    if (networkView !== 'testnet') {
        setNavHealth('mining', !c.enabled ? 'off' : r.container?.running ? 'ok' : 'bad');
    }
}

function renderMiningState(container, stats) {
    const badge = $('mining-state');
    const running = container?.running;
    badge.textContent = containerWord(container);
    badge.className = `tag ${!container?.exists ? 'off' : running ? 'ok' : ''}`;

    const on = Boolean(miningConfig?.enabled);
    $('mining-live').hidden = !on;
    $('mining-workers-card').hidden = !on;
    $('mining-blocks-card').hidden = !on;
    if (!on) return;

    if (!stats || !stats.reachable) {
        $('m-unreachable').hidden = false;
        $('m-unreachable').textContent = running
            ? 'Starting up. Numbers will appear once it has connected to the node.'
            : 'The bridge container is not running.';
        return;
    }
    $('m-unreachable').hidden = true;

    const s = stats.summary;
    $('m-hashrate').textContent = fmtHashrate(s.poolHashrate);
    $('m-workers').textContent = fmtNum(s.activeWorkers);
    $('m-blocks').textContent = fmtNum(s.totalBlocks);
    $('m-rejected').textContent = fmtNum(s.rejectedBlocks ?? 0);
    $('m-shares').textContent = fmtNum(s.totalShares);
    $('m-nethash').textContent = fmtRawHashrate(s.networkHashrate);
    $('m-netdiff').textContent = s.networkDifficulty ? Number(s.networkDifficulty).toExponential(3) : '–';
    $('m-uptime').textContent = fmtSeconds(s.bridgeUptime);

    renderWorkers(stats.workers);
    renderBlocks(stats.blocks);
}

/**
 * Ten columns never fit beside the blocks table, and scrolling sideways to read
 * a worker's own stats is worse than a denser row. Nothing is dropped: status
 * became the dot on the name, the wallet moved to the row's tooltip where it
 * was truncated anyway, and stale and invalid sit under the share count they
 * describe.
 */
function renderWorkers(workers) {
    if (!workers.length) {
        $('workers-body').innerHTML =
            '<tr><td colspan="6" class="empty">No miners connected yet. Point one at a stratum port, see Connect Your Miner.</td></tr>';
        return;
    }
    $('workers-body').innerHTML = workers
        .map((w) => {
            const status = w.status || 'offline';
            const bad = (Number(w.stale) || 0) + (Number(w.invalid) || 0);
            const ip = /^\d+\.\d+\.\d+\.\d+$/.test(String(w.ip || '')) ? w.ip : null;
            const title =
                `${w.worker || 'worker'} is ${status}` +
                (w.wallet ? `\nPaying ${w.wallet}` : '') +
                (ip ? `\nMining from ${ip}. Click the name for its dashboard` : '') +
                `\n${fmtNum(w.stale)} stale, ${fmtNum(w.invalid)} invalid`;
            const label = escapeHtml(w.worker || '–');
            // The name links to the miner's own web dashboard when its address is
            // known -- for an IceRiver on the LAN that is a page on the box.
            const name = ip
                ? `<a href="http://${escapeHtml(ip)}/" target="_blank" rel="noreferrer noopener">${label}</a>`
                : label;
            return `<tr title="${escapeHtml(title)}">
        <td class="name"><span class="dot ${status === 'online' ? 'ok' : status === 'idle' ? 'warn' : ''}"></span>${name}</td>
        <td>${fmtHashrate(w.hashrate)}</td>
        <td>${w.currentDifficulty ? fmtNum(Math.round(w.currentDifficulty)) : '–'}</td>
        <td>${fmtNum(w.shares)}${bad ? `<small class="sub">${fmtNum(bad)} bad</small>` : ''}</td>
        <td>${fmtNum(w.blocks)}</td>
        <td>${fmtSeconds(w.sessionUptime)}</td>
      </tr>`;
        })
        .join('');
}

function renderBlocks(blocks) {
    if (!blocks.length) {
        $('blocks-body').innerHTML = '<tr><td colspan="5" class="empty">No blocks found yet.</td></tr>';
        return;
    }
    // Every block a solo miner finds pays the coinbase subsidy in full, and the
    // bridge does not report the amount, so this is the current block reward --
    // exact for anything recent, since it only steps down once a month.
    const rewardKas = Number(lastEconomics?.reward?.currentKas) || null;
    const rewardCell = rewardKas
        ? `${trimKas(rewardKas)} KAS${lastPrice ? `<small class="sub">${fmtFiat(rewardKas * lastPrice)}</small>` : ''}`
        : '–';
    $('blocks-body').innerHTML = blocks
        .slice(0, 25)
        .map(
            (b) => `<tr>
      <td class="name">${escapeHtml(b.timestamp || '–')}</td>
      <td class="name">${escapeHtml(b.worker || '–')}</td>
      <td>${rewardCell}</td>
      <td>${escapeHtml(b.bluescore || '–')}</td>
      <td><span class="trunc" title="${escapeHtml(b.hash || '')}">${escapeHtml(b.hash || '–')}</span></td>
    </tr>`,
        )
        .join('');
}

// A miner needs the address of the machine it can actually route to: the LAN
// address on your own network, the public one from outside. Showing only the
// public IP sent people to an address their ASIC usually cannot reach.
// --- private values (screen-recording safe) ---
//
// The machine's public IP is not shown until asked for: the panel is filmed for video
// guides, and an address sitting on screen is an address in every recording. A masked
// value carries an eye button that shows it for this page view (pressed again, hides it);
// Copy still copies the real value, since the clipboard is not on screen.
const MASK = '•••.•••.•••.•••';
let publicRevealed = false;

/** A masked value (HTML); pair it with revealButton(). `mask` is what shows meanwhile. */
function privateValue(value, mask = MASK) {
    const shown = publicRevealed;
    return `<span class="private-value" data-private="${escapeHtml(value)}" data-mask="${escapeHtml(mask)}">${escapeHtml(
        shown ? value : mask,
    )}</span>`;
}
// The last "Am I public?" location: its map pin is only drawn while revealed.
let lastPublicGeo = null;
// Same eye as the password fields: open = "show it", struck through = "hide it again".
const revealButton = () =>
    `<button type="button" class="reveal-eye" data-reveal aria-pressed="${publicRevealed}" aria-label="${
        publicRevealed ? 'Hide' : 'Show'
    } the address" title="${publicRevealed ? 'Hide' : 'Show'} the address">${publicRevealed ? EYE_SHUT : EYE_OPEN}</button>`;

document.addEventListener('click', (event) => {
    const btn = event.target.closest?.('[data-reveal]');
    if (!btn) return;
    publicRevealed = !publicRevealed;
    for (const el of document.querySelectorAll('[data-private]')) el.textContent = publicRevealed ? el.dataset.private : el.dataset.mask || MASK;
    for (const b of document.querySelectorAll('[data-reveal]')) b.outerHTML = revealButton();
    pingLocation(publicRevealed ? lastPublicGeo : null);
});

function stratumRow(port, host, diff, note, { privateHost = false } = {}) {
    const url = `stratum+tcp://${host}:${port}`;
    const shown = privateHost
        ? `stratum+tcp://${privateValue(host)}:${port}`
        : escapeHtml(url);
    return `<tr>
      <td class="port">${port}</td>
      <td>
        <span class="copyable">
          <code>${shown}</code>
          ${privateHost ? revealButton() : ''}
          <button type="button" class="copy-btn" data-copy="${escapeHtml(url)}">Copy</button>
        </span>
      </td>
      <td>starts at difficulty ${fmtNum(diff)}</td>
      <td>${note}</td>
    </tr>`;
}

const fmtKas = (n) =>
    !Number.isFinite(n) || n <= 0
        ? '0'
        : n >= 1000
          ? Math.round(n).toLocaleString()
          : n >= 1
            ? n.toFixed(2)
            : n.toFixed(4);

function fmtDaysUntil(seconds) {
    const days = seconds / 86_400;
    if (days >= 2) return `in ${Math.round(days)} days`;
    const hours = seconds / 3600;
    if (hours >= 2) return `in ${Math.round(hours)} hours`;
    return `in ${Math.max(1, Math.round(seconds / 60))} minutes`;
}

let lastEconomics = null;
let lastPrice = null;

const MINERS_KEY = 'kaspa-node-use-miners';
// Default on: someone opening this is usually watching their own miners, not
// modelling a stranger's. Off is the deliberate "what if I had X" mode.
let useMyMiners = localStorage.getItem(MINERS_KEY) !== '0';

/** A KAS amount as an approximate fiat figure, or '' when there is no price. */
const fmtFiat = (usd) => {
    if (!Number.isFinite(usd) || usd <= 0) return '';
    if (usd >= 1000) return `~$${Math.round(usd).toLocaleString()}`;
    if (usd >= 1) return `~$${usd.toFixed(2)}`;
    return `~$${usd.toFixed(4)}`;
};

/** Block reward, the next reduction, and what today's rate would pay. */
const trimKas = (kas) => kas.toFixed(8).replace(/0+$/, '').replace(/\.$/, '');

/**
 * The reward sits with the other live figures now. Two numbers earn a place
 * there: what a block pays, and what it drops to next. The emission rate, the
 * month index and the DAA score were detail nobody needs at a glance, so they
 * moved to the tooltip.
 */
function renderEconomics(r) {
    lastEconomics = r;
    lastPrice = Number(r.price?.usd) || null;
    const reward = r.reward;
    if (!reward) {
        $('m-reward').textContent = '–';
        $('m-next-reward').textContent = '–';
        return;
    }

    $('m-reward').textContent = `${trimKas(reward.currentKas)} KAS`;

    const next = reward.next;
    $('m-next-reward').textContent = `${trimKas(next.kas)} KAS ${fmtDaysUntil(next.secondsUntil)}`;
    $('m-next-reward').title =
        `A ${next.dropPercent.toFixed(2)}% drop, at DAA score ${next.daaScore.toLocaleString()}. ` +
        `The network pays ${(reward.currentKas * reward.blocksPerSecond).toFixed(2)} KAS/s across ${reward.blocksPerSecond} blocks a second.`;

    renderProjection(r.projection, r.networkHashrate);
}

function renderProjection(p, net) {
    if (!p) return;
    // While "use my miners" is on the box mirrors the live figure; leave it
    // alone otherwise, so a typed what-if is not overwritten from under the
    // cursor or by a poll.
    if (useMyMiners && document.activeElement !== $('earn-hashrate')) {
        const unit = Number($('earn-unit').value);
        $('earn-hashrate').value = p.hashrate ? (p.hashrate / unit).toFixed(3).replace(/\.?0+$/, '') : '';
    }

    const byMonths = Object.fromEntries((p.horizons ?? []).map((h) => [h.months, h.kas]));
    $('earn-day').textContent = fmtKas(p.perDayKas ?? 0);
    $('earn-1').textContent = fmtKas(byMonths[1] ?? 0);
    $('earn-6').textContent = fmtKas(byMonths[6] ?? 0);
    $('earn-12').textContent = fmtKas(byMonths[12] ?? 0);

    // The same figures in fiat, when a price is to hand. Quiet when it is not.
    $('earn-day-fiat').textContent = lastPrice ? fmtFiat((p.perDayKas ?? 0) * lastPrice) : '';
    $('earn-1-fiat').textContent = lastPrice ? fmtFiat((byMonths[1] ?? 0) * lastPrice) : '';
    $('earn-6-fiat').textContent = lastPrice ? fmtFiat((byMonths[6] ?? 0) * lastPrice) : '';
    $('earn-12-fiat').textContent = lastPrice ? fmtFiat((byMonths[12] ?? 0) * lastPrice) : '';

    // Say plainly whether these numbers come from real miners or a typed what-if.
    const hasMeasured = Number(p.measured) > 0;
    const usingMeasured = hasMeasured && !p.hypothetical;
    const source = $('earn-source');
    source.textContent = usingMeasured ? 'from your miners' : p.hashrate > 0 ? 'what-if' : 'no hashrate';
    source.className = `tag ${usingMeasured ? 'ok' : 'off'}`;

    $('earn-share').textContent = p.share > 0 ? `${(p.share * 100).toPrecision(3)}%` : '–';
    $('earn-nethash').textContent = net?.value
        ? `${fmtRawHashrate(net.value)}${net.source ? ` (from the ${net.source})` : ''}`
        : 'unknown';
    $('earn-drag').textContent = p.decayDragPercent
        ? `${p.decayDragPercent.toFixed(1)}% less over a year than a flat reward`
        : '–';

    $('earn-note').textContent =
        p.hypothetical || (!p.measured && p.hashrate)
            ? "Based on the hashrate you typed in. This is what you would earn if difficulty and the reward stayed where they are today, with the monthly drops taken into account. It is not a prediction, and it says nothing about price."
            : p.measured
              ? "Based on what your miners are actually reporting. This is what you would earn if difficulty and the reward stayed where they are today, with the monthly drops taken into account. It is not a prediction, and it says nothing about price."
              : 'No miners are connected yet. Type a hashrate above to see what it would earn.';
}

async function refreshProjection(hashrate) {
    try {
        const query = hashrate === null ? '' : `?hashrate=${encodeURIComponent(hashrate)}`;
        const r = await api(`/api/mining/projection${query}`);
        renderEconomics(r);
    } catch (e) {
        toast(e.message, 'bad');
    }
}

const recalcProjection = () => {
    const value = Number($('earn-hashrate').value);
    const unit = Number($('earn-unit').value);
    if (!Number.isFinite(value) || value < 0) return;
    refreshProjection(value * unit);
};

/** Keep the switch and the box agreeing: on locks the box to the live figure. */
function syncMinersToggle() {
    $('earn-live').checked = useMyMiners;
    const box = $('earn-hashrate');
    box.readOnly = useMyMiners;
    box.classList.toggle('locked', useMyMiners);
}

$('earn-hashrate').addEventListener('input', debounce(recalcProjection, 400));
$('earn-unit').addEventListener('change', () => (useMyMiners ? refreshProjection(null) : recalcProjection()));
$('earn-live').addEventListener('change', (e) => {
    useMyMiners = e.target.checked;
    localStorage.setItem(MINERS_KEY, useMyMiners ? '1' : '0');
    syncMinersToggle();
    if (useMyMiners) refreshProjection(null);
    else recalcProjection();
});

function renderStratumTargets(cfg) {
    const lanIp = miningLan?.ip;
    $('connect-lan-ip').textContent = lanIp ?? 'this machine';
    // Kept so the preset list can point out that this one is already covered.
    ownSubnet = lanIp ? `${lanIp.split('.').slice(0, 3).join('.')}.0/24` : null;
    $('scan-own').textContent = ownSubnet ?? 'unknown';
    if (document.activeElement !== $('scan-extra') && miningExtraSubnets !== null) {
        $('scan-extra').value = miningExtraSubnets;
    }

    $('stratum-local').innerHTML = cfg.instances
        .map((inst) =>
            stratumRow(
                inst.stratumPort + miningPortOffset,
                lanIp ?? 'this-machine-ip',
                inst.minShareDiff,
                lanIp ? '<span class="tag ok">ready</span>' : '<span class="tag">LAN address unknown</span>',
            ),
        )
        .join('');

    $('stratum-public').innerHTML = cfg.instances
        .map((inst) =>
            stratumRow(
                inst.stratumPort + miningPortOffset,
                miningPublicIp ?? 'your-public-ip',
                inst.minShareDiff,
                inst.publish
                    ? '<span class="tag">needs port forwarded</span>'
                    : '<span class="tag off">port not published</span>',
                // The public IP is masked until its eye button is pressed.
                { privateHost: Boolean(miningPublicIp) },
            ),
        )
        .join('');
}

// Copy needs a secure context. The panel is on 127.0.0.1 so it normally has
// one, but over plain http on a LAN address it does not -- hence the fallback.
async function copyText(text) {
    try {
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch {
        /* fall through */
    }
    const scratch = document.createElement('textarea');
    scratch.value = text;
    scratch.setAttribute('readonly', '');
    scratch.style.cssText = 'position:fixed;top:-1000px';
    document.body.appendChild(scratch);
    scratch.select();
    let ok = false;
    try {
        ok = document.execCommand('copy');
    } catch {
        ok = false;
    }
    scratch.remove();
    return ok;
}

document.addEventListener('click', async (event) => {
    const text = event.target.dataset?.copy;
    if (!text) return;
    const button = event.target;
    const ok = await copyText(text);
    button.textContent = ok ? 'Copied' : 'Select it';
    button.classList.toggle('copied', ok);
    if (!ok) toast('Could not copy for you. Select the address and copy it yourself.', 'bad');
    setTimeout(() => {
        button.textContent = 'Copy';
        button.classList.remove('copied');
    }, 1600);
});

// --- LAN scan ---

let lastScan = null;

/**
 * Only miners are listed. A sweep turns up routers, printers and whatever else
 * answers on port 80, and none of that is what someone came here for. The
 * others are counted, not listed, so it is still obvious the scan worked, and
 * "show everything" is there for the case that matters: a miner this does not
 * recognise yet.
 */
function renderScan() {
    const r = lastScan;
    if (!r) return;
    const showAll = $('scan-show-all').checked;
    const answered = r.devices.filter((d) => !d.self);
    const miners = answered.filter((d) => d.likelyMiner);
    const shown = showAll ? answered : miners;
    const others = answered.length - miners.length;

    const found = miners.length
        ? `Found ${miners.length} miner${miners.length === 1 ? '' : 's'}.`
        : 'No miners found.';
    const rest = others ? ` ${others} other device${others === 1 ? '' : 's'} answered.` : '';
    $('scan-note').textContent =
        `Checked ${r.scanned.toLocaleString()} addresses in ${r.subnets.join(', ')}. ${found}${rest}`;

    $('scan-results').innerHTML = shown.length
        ? shown
              .map((d) => {
                  const what = d.vendor
                      ? `<span class="tag ok">${escapeHtml(d.vendor)}</span>`
                      : d.connectedToBridge
                        ? '<span class="tag ok">mining here</span>'
                        : d.likelyMiner
                          ? '<span class="tag">looks like a miner</span>'
                          : '<span class="tag off">not a miner</span>';
                  const link = d.ports.includes(80)
                      ? `<a href="http://${d.ip}${d.path && d.path !== '/' ? d.path : ''}" target="_blank" rel="noreferrer noopener">${
                            d.vendor ? `open ${escapeHtml(d.vendor)} ↗` : 'open its page ↗'
                        }</a>`
                      : '<span class="muted">no web page</span>';
                  const seen = d.title ? escapeHtml(d.title) : d.server ? escapeHtml(d.server) : '';
                  return `<tr>
          <td class="port">${escapeHtml(d.ip)}</td>
          <td>${link}</td>
          <td>${what}</td>
          <td class="muted">${seen}${seen ? ' · ' : ''}ports ${d.ports.join(', ')}</td>
        </tr>`;
              })
              .join('')
        : `<tr><td colspan="4" class="empty">${
              others
                  ? 'No miners here. Tick “show everything” if your miner is on this network but not being recognised.'
                  : 'Nothing answered. If your miner is on another network, add it above.'
          }</td></tr>`;
}

let ownSubnet = null;

$('scan-show-all').addEventListener('change', renderScan);

/**
 * The preset list adds to the box rather than replacing it, so several ranges
 * can be picked in a row, and anything typed by hand survives. The field stays
 * free-form because the list can only ever cover the common cases.
 */
$('scan-preset').addEventListener('change', (event) => {
    const range = event.target.value;
    event.target.selectedIndex = 0;
    if (!range) return;

    const box = $('scan-extra');
    const already = box.value.split(/[\s,]+/).filter(Boolean);
    if (already.includes(range)) {
        toast(`${range} is already in the list.`);
        return;
    }
    // The machine's own network is always swept, so adding it would only make
    // the scan look like it covered more than it did.
    if (ownSubnet && range === ownSubnet) {
        toast('That is this machine\'s own network, which is always scanned.');
        return;
    }
    box.value = [...already, range].join(', ');
    box.focus();
});

$('miner-scan').addEventListener('click', async () => {
    const button = $('miner-scan');
    button.disabled = true;
    $('scan-note').textContent = 'Looking…';
    $('scan-results').innerHTML = '';
    try {
        lastScan = await api('/api/mining/scan', {
            method: 'POST',
            body: { extraSubnets: $('scan-extra').value.trim() },
        });
        miningExtraSubnets = lastScan.extraSubnets ?? '';
        if (lastScan.problems?.length) toast(lastScan.problems[0], 'bad');
        renderScan();
    } catch (e) {
        $('scan-note').textContent = '';
        toast(e.message, 'bad');
    } finally {
        button.disabled = false;
    }
});

/** Everything the Settings sub-tab owns, without the on/off state. */
function collectMiningConfig() {
    return {
        // Carried through from what is loaded; the switch lives in the sidebar.
        enabled: Boolean(miningConfig?.enabled),
        instances: collectInstances(),
        varDiff: $('mining-vardiff').checked,
        sharesPerMin: $('mining-spm').value,
        varDiffStats: $('mining-vdstats').checked,
        pow2Clamp: $('mining-pow2').checked,
        extranonceSize: $('mining-extranonce').value,
        blockWaitTimeMs: $('mining-blockwait').value,
        coinbaseTagSuffix: $('mining-tag').value,
        logToFile: $('mining-logfile').checked,
        publishDashboard: $('mining-dash').checked,
    };
}

$('mining-save').addEventListener('click', async () => {
    const err = $('mining-settings-error');
    err.hidden = true;
    try {
        await api('/api/mining', { method: 'PUT', body: { config: collectMiningConfig() } });
        setTimeout(loadMining, 2000);
    } catch (e) {
        err.textContent = e.message;
        err.hidden = false;
    }
});

for (const button of document.querySelectorAll('[data-bridge]')) {
    button.addEventListener('click', async () => {
        const action = button.dataset.bridge;
        await queueAction({
            title: `${ACTION_VERBS[action] ?? action} the stratum bridge`,
            request: (headers) => api(`/api/mining/${action}`, { method: 'POST', headers }),
        });
    });
}

// The bridge ships inside the node's release, so a mining update is a node
// update. This checks the same upstream and points at where to do it, using
// the shared update-status look.
$('mining-check').addEventListener('click', async () => {
    const el = $('mining-update-status');
    setUpdateStatus(el, 'checking', 'Checking GitHub…');
    try {
        const r = await api(`/api/update/check${networkView === 'testnet' ? '?net=testnet' : ''}`);
        if (r.updateAvailable) {
            setUpdateStatus(
                el,
                'available',
                `${r.latest} is available (the bridge runs ${r.current || 'the current node release'}). Update the node under Kaspad, Updates to move the bridge to it as well.`,
            );
        } else {
            setUpdateStatus(el, 'current', `Up to date: the bridge ships with node ${r.current || 'the newest release'}.`);
        }
    } catch (e) {
        setUpdateStatus(el, 'error', e.message);
    }
});

async function refreshMiningStats() {
    if (networkView === 'testnet') return void loadCpuMiner().catch(() => {});
    if (!miningConfig?.enabled) return;
    try {
        const [stats, state] = await Promise.all([api(`/api/mining/stats${miningQuery()}`), api(`/api/mining${miningQuery()}`)]);
        // In "use my miners" mode the earnings follow the miners live, so redraw
        // them from the same fetch. Do it first: it refreshes the block reward
        // and price the blocks table reads. A what-if is left untouched.
        if (useMyMiners) renderEconomics(state);
        renderMiningState(state.container, stats.enabled ? stats : null);
    } catch {
        /* transient; the next tick retries */
    }
}

// Only poll while the tab is actually being looked at.
function setMiningPolling(active) {
    clearInterval(miningTimer);
    miningTimer = null;
    if (active) {
        refreshMiningStats();
        miningTimer = setInterval(noOverlap(refreshMiningStats), 5000);
    }
}

// --- overview: the machine ------------------------------------------------

let hostTimer = null;

/**
 * Colour the bars by how close to full they are, not by taste.
 *
 * The accent is the resting state; a disk at 80% is worth noticing and one at
 * 90% is worth acting on. Memory gets the same treatment even though a full
 * one is less alarming, because the alternative -- two bars that mean different
 * things at the same colour -- is worse than being slightly over-cautious.
 */
function barTone(percent) {
    if (percent === null || percent === undefined) return '';
    if (percent >= 90) return 'bad';
    if (percent >= 80) return 'warn';
    return '';
}

function renderHost(data) {
    const disk = data.storage;
    $('host-disk-pct').textContent = disk?.percent === null || disk?.percent === undefined ? '–' : `${disk.percent}%`;
    $('host-disk-pct').title = disk?.path ? `Measured at ${disk.path}` : '';
    $('host-disk-bar').style.width = `${disk?.percent ?? 0}%`;
    $('host-disk-bar').className = barTone(disk?.percent);
    $('host-disk-detail').textContent = disk
        ? `${fmtSize(disk.availableBytes)} free of ${fmtSize(disk.totalBytes)}`
        : 'Could not read the disk.';

    const mem = data.memory;
    $('host-mem-pct').textContent = mem?.percent === null || mem?.percent === undefined ? '–' : `${mem.percent}%`;
    $('host-mem-bar').style.width = `${mem?.percent ?? 0}%`;
    $('host-mem-bar').className = barTone(mem?.percent);
    $('host-mem-detail').textContent = mem
        ? `${fmtSize(mem.availableBytes)} free of ${fmtSize(mem.totalBytes)}`
        : 'Could not read memory.';

    // Averaged since the last poll (lib/host.js cpu). Disk waiting is not busy time, but
    // worth a word when there is much of it: a node stuck on a slow disk looks idle otherwise.
    const cpu = data.cpu;
    const cores = data.machine?.cores;
    $('host-cpu-pct').textContent = Number.isFinite(cpu?.percent) ? `${cpu.percent}%` : '–';
    $('host-cpu-bar').style.width = `${cpu?.percent ?? 0}%`;
    $('host-cpu-bar').className = barTone(cpu?.percent);
    $('host-cpu-detail').textContent = cpu
        ? [
              cores ? `${cores} core${cores === 1 ? '' : 's'}` : null,
              `average over the last ${cpu.overSeconds} second${cpu.overSeconds === 1 ? '' : 's'}`,
              cpu.iowaitPercent >= 5 ? `${cpu.iowaitPercent}% waiting on the disk` : null,
          ]
              .filter(Boolean)
              .join(', ')
        : 'Could not read the processor.';

    const machine = data.machine ?? {};
    $('host-name').textContent = machine.hostname || '–';
    $('host-system').textContent = [machine.system, machine.kernel && `(${machine.kernel})`, machine.arch]
        .filter(Boolean)
        .join(' ') || '–';
    $('host-cpu').textContent = machine.cores ? `${machine.cores} core${machine.cores === 1 ? '' : 's'}` : '–';
    $('host-uptime').textContent = fmtUptime(machine.uptimeSeconds);
    $('host-load').textContent = Array.isArray(machine.loadAverage) ? machine.loadAverage.join('  ') : '–';

    hostServices = [...(data.services ?? [])].sort((a, b) => svcOrder(a) - svcOrder(b));
    renderHostServices();
}

// --- Overview: the Services card, folded behind its counts ---

/**
 * Collapsed, the card is one line: "N running, N stopped, N not installed", each count a
 * filter. Clicking one shows that status's tiles; clicking it again folds the card. The
 * choice holds while the page lives (the status poll redraws every ten seconds) and starts
 * folded on a fresh load.
 */
let hostServices = [];
let indexerServices = [];
let svcFilter = null;
// running, degraded (crash-looping, dead, or running with a failing healthcheck), stopped, absent.
const svcDegraded = (svc) => svc.installed && (svc.health === 'unhealthy' || svc.status === 'restarting' || svc.status === 'dead');
const svcOrder = (svc) => (!svc.installed ? 3 : svcDegraded(svc) ? 1 : svc.running ? 0 : 2);

function renderHostServices() {
    const box = $('svc-filters');
    if (!box) return;
    // One list: the containers, then the indexer's processes as "Indexer:" rows. A healthy
    // process counts as running; anything else (degraded, down) lands under the red chip,
    // with its own dot and words on the tile.
    const entries = hostServices
        .map((svc) => ({
            group: svcOrder(svc),
            tile: (() => {
                const [dot, word] = !svc.installed
                    ? ['', 'not installed']
                    : svcDegraded(svc)
                      ? ['bad', svc.health === 'unhealthy' ? 'running, failing its health check' : svc.status]
                      : svc.running
                        ? ['ok', 'running']
                        : ['warn', svc.status || 'stopped'];
                const uptime = svc.running && svc.startedAt ? `, up ${fmtDuration(svc.startedAt)}` : '';
                return `<div class="svc-card${svc.installed ? '' : ' absent'}"><span class="svc-dot ${dot}"></span><div class="svc-meta"><strong>${escapeHtml(svc.label)}</strong><small>${escapeHtml(word + uptime)}</small></div></div>`;
            })(),
        }))
        .concat(
            indexerServices.map((s) => ({
                group: s.status === 'healthy' ? 0 : 1,
                tile: svcTile(`Indexer: ${s.name}`, kDot(s.status), svcLabel(s.status, s.detail)),
            })),
        );
    if (!entries.length) {
        box.innerHTML = '<span class="muted">Nothing on this machine yet.</span>';
        $('host-services').hidden = true;
        $('host-services-hint').hidden = true;
        return;
    }
    // Each chip carries the same dot its tiles do: green running, red degraded, amber
    // stopped, grey absent. Degraded only shows while something is: most days it is not there.
    const groups = [
        [0, 'running', 'ok'],
        [1, 'degraded', 'bad'],
        [2, 'stopped', 'warn'],
        [3, 'not installed', ''],
    ];
    box.innerHTML = groups
        .map(([n, word, dot]) => {
            const c = entries.filter((e) => e.group === n).length;
            if (!c && n === 1) return '';
            return `<button type="button" class="svc-filter${svcFilter === n ? ' active' : ''}" data-svc-filter="${n}" ${c ? '' : 'disabled'}><span class="svc-dot ${dot}"></span>${c} ${word}</button>`;
        })
        .join('');
    $('host-services').hidden = svcFilter === null;
    $('host-services-hint').hidden = svcFilter !== 3;
    $('host-services').innerHTML = entries
        .filter((e) => svcFilter !== null && e.group === svcFilter)
        .map((e) => e.tile)
        .join('');
}

$('svc-filters')?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-svc-filter]');
    if (!chip) return;
    const n = Number(chip.dataset.svcFilter);
    svcFilter = svcFilter === n ? null : n;
    renderHostServices();
});

// --- Overview: live BlockDAG ---

/**
 * The newest blocks from this node, drawn as they arrive: x is blue score (so the picture drifts
 * left at the network's pace), blocks with the same blue score stack, thin lines join each block
 * to its parents, the selected chain (followed back from the top block's selected parents) is
 * highlighted, and blocks merged as red are red. Polls /api/dag/blocks once a second, only while
 * Overview is on screen and the node is running and fully synced.
 */
// Tighter than the first cut (18px, 160 kept): a long DAG should show real history, on the
// card and above all expanded, not just the last minute's blocks.
const DAG_PX_PER_BLUE = 12;
const DAG_KEEP_BLUE = 360;
// (`dag`, the view's state, is declared at the top of this file: selectTab can run before here.)

function setDagView(active) {
    dag.active = active;
    clearInterval(dag.timer);
    dag.timer = null;
    if (active) {
        pollDag();
        dag.timer = setInterval(noOverlap(pollDag), 1000);
        if (dag.frame == null) dag.frame = requestAnimationFrame(drawDag);
    } else {
        // Leaving Overview (a tab click, the cycle) takes the full-screen view with it.
        setDagFull(false);
        if (dag.frame != null) {
            cancelAnimationFrame(dag.frame);
            dag.frame = null;
        }
    }
}

/** The BlockDAG over the whole screen; the same canvas, just bigger. Esc or Close ends it. */
function setDagFull(on) {
    const card = document.querySelector('.dag-card');
    if (!card || card.classList.contains('dag-full') === Boolean(on)) return;
    card.classList.toggle('dag-full', on);
    document.body.classList.toggle('dag-fullscreen', on);
    const btn = $('dag-expand');
    if (btn) btn.textContent = on ? 'Close' : 'Expand';
}

$('dag-expand')?.addEventListener('click', () => setDagFull(!document.querySelector('.dag-card.dag-full')));

document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && document.querySelector('.dag-card.dag-full')) setDagFull(false);
});

async function pollDag() {
    if (document.hidden) return;
    // After a pause (a locked screen, a hidden tab, a sign-in) the cursor is far behind, and
    // following it from there replays history a page a second, which at ten blocks a second
    // never catches up. Start again at the tip, as on the first poll.
    const paused = dag.lastAt != null && performance.now() - dag.lastAt > 5000;
    // The other network's blocks are another chain: start over at its tip, as after a pause.
    const switched = dag.net != null && dag.net !== networkView;
    if ((paused && dag.next) || switched) {
        dag.next = null;
        dag.blocks.clear();
        dag.reds.clear();
        dag.arrivals = [];
        dag.view = null;
    }
    const net = networkView;
    dag.net = net;
    let r;
    try {
        r = await api(`/api/dag/blocks?net=${net}${dag.next ? `&since=${dag.next}` : ''}`);
    } catch {
        return;
    }
    // Switched while this was in flight: its blocks belong to the network just left.
    if (net !== networkView) return;
    dag.lastAt = performance.now();
    if (!r?.available) {
        dag.blocks.clear();
        dag.reds.clear();
        dag.next = null;
        dag.view = null;
        $('dag-note').textContent =
            r?.reason === 'syncing'
                ? 'Waiting for Kaspad to finish syncing: the BlockDAG shows once it is 100% synced.'
                : 'Starts when Kaspad is running and 100% synced.';
        $('dag-stats').textContent = '';
        return;
    }
    const now = performance.now();
    for (const b of r.blocks ?? []) {
        if (!dag.blocks.has(b.h)) {
            dag.blocks.set(b.h, b);
            dag.arrivals.push(now);
        }
        for (const red of b.r ?? []) dag.reds.add(red);
    }
    dag.next = r.next;
    // Keep a short window: everything well behind the top falls away.
    const top = Math.max(0, ...[...dag.blocks.values()].map((b) => b.b));
    for (const [h, b] of dag.blocks) if (b.b < top - DAG_KEEP_BLUE) dag.blocks.delete(h);
    dag.arrivals = dag.arrivals.filter((t) => now - t < 10_000);
    $('dag-note').innerHTML =
        '<span class="dag-legend"><i style="background:var(--accent)"></i>selected chain</span>' +
        '<span class="dag-legend"><i style="background:var(--muted)"></i>blue</span>' +
        '<span class="dag-legend"><i style="background:var(--danger)"></i>red</span> Live from your node.';
    if (dag.blocks.size) {
        const reds = [...dag.blocks.keys()].filter((h) => dag.reds.has(h)).length;
        $('dag-stats').textContent = `blue score ${fmtNum(top)}, ${(dag.arrivals.length / 10).toFixed(1)} blocks/s, ${reds} red of ${dag.blocks.size}`;
    }
}

function drawDag() {
    dag.frame = dag.active ? requestAnimationFrame(drawDag) : null;
    const canvas = $('dag-canvas');
    if (!canvas || !canvas.offsetParent) return;
    const ratio = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const hgt = canvas.clientHeight;
    if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(hgt * ratio)) {
        canvas.width = Math.round(w * ratio);
        canvas.height = Math.round(hgt * ratio);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, w, hgt);
    const blocks = [...dag.blocks.values()];
    if (!blocks.length) return;
    const css = getComputedStyle(document.documentElement);
    const color = (v, fb) => css.getPropertyValue(v).trim() || fb;
    const accent = color('--accent', '#49eacb');
    const muted = color('--muted', '#8aa');
    const danger = color('--danger', '#e5484d');

    // The view's right edge glides toward the top blue score instead of jumping.
    const top = Math.max(...blocks.map((b) => b.b));
    dag.view = dag.view == null ? top : dag.view + (top - dag.view) * 0.08;

    // Lanes: blocks sharing a blue score stack around the middle line, in arrival order.
    const lanes = new Map();
    const pos = new Map();
    const laneH = 18;
    const mid = hgt / 2;
    for (const b of blocks) {
        const n = lanes.get(b.b) ?? 0;
        lanes.set(b.b, n + 1);
        const off = n === 0 ? 0 : (n % 2 ? 1 : -1) * Math.ceil(n / 2);
        const x = w - 24 - (dag.view - b.b) * DAG_PX_PER_BLUE;
        pos.set(b.h, { x, y: mid + off * laneH });
    }

    // The selected chain: from the top block back along selected parents.
    const chain = new Set();
    let cur = blocks.reduce((best, b) => (b.b > best.b ? b : best), blocks[0]);
    while (cur && !chain.has(cur.h)) {
        chain.add(cur.h);
        cur = cur.s ? dag.blocks.get(cur.s) : null;
    }

    ctx.lineWidth = 1;
    for (const b of blocks) {
        const a = pos.get(b.h);
        if (a.x < -20) continue;
        for (const p of b.p ?? []) {
            const q = pos.get(p);
            if (!q) continue;
            const onChain = chain.has(b.h) && b.s === p;
            ctx.strokeStyle = onChain ? accent : muted;
            ctx.globalAlpha = onChain ? 0.9 : 0.4;
            // A gentle curve, so links between neighbouring blocks stay visible.
            const mx = (a.x + q.x) / 2;
            ctx.beginPath();
            ctx.moveTo(a.x - 4, a.y);
            ctx.bezierCurveTo(mx, a.y, mx, q.y, q.x + 4, q.y);
            ctx.stroke();
        }
    }
    ctx.globalAlpha = 1;
    for (const b of blocks) {
        const { x, y } = pos.get(b.h);
        if (x < -20 || x > w + 20) continue;
        ctx.fillStyle = dag.reds.has(b.h) ? danger : chain.has(b.h) ? accent : muted;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(x - 4, y - 4, 8, 8, 2);
        else ctx.rect(x - 4, y - 4, 8, 8);
        ctx.fill();
    }
}

async function refreshHost() {
    try {
        renderHost(await api('/api/host'));
    } catch {
        /* transient; the next tick retries */
    }
    // The indexer's own processes (database, ingest, processor, API, chat indexer, translation)
    // belong on the Overview too: its container being green says nothing about them, as two
    // days of a crash-looping processor behind a green tile proved. Best effort: no indexer,
    // no rows.
    try {
        // Rejected, not dropped, on a switch: a read that never settled kept noOverlap from
        // ever running this again, and the whole Overview stopped updating.
        indexerServices = kachatRunning() ? ((await kachat('services', { onSwitch: 'reject' })) ?? []) : [];
    } catch {
        indexerServices = [];
    }
    renderHostServices();
}

// Reads the filesystem and asks the daemon, so it is slower than the status
// poll and does not need to be as quick: none of it moves in five seconds.
function setHostPolling(active) {
    clearInterval(hostTimer);
    hostTimer = null;
    if (active) {
        refreshHost();
        hostTimer = setInterval(noOverlap(refreshHost), 10_000);
    }
}

// --- "Am I public?" ---------------------------------------------------------

const MAP_W = 1000;
const MAP_H = 500;
let publicMapLoaded = false;

// The world map is a ~40KB static asset, fetched the first time this tab is
// opened rather than carried in the page everyone loads. Equirectangular, so a
// longitude/latitude maps to x/y with the same projection it was drawn with.
async function loadPublicMap() {
    if (publicMapLoaded) return;
    publicMapLoaded = true;
    try {
        const res = await fetch('/world.svg');
        if (!res.ok) throw new Error(String(res.status));
        $('public-map').innerHTML = await res.text();
    } catch {
        publicMapLoaded = false; // let the next open try again
    }
}

const lonToX = (lon) => ((Number(lon) + 180) / 360) * MAP_W;
const latToY = (lat) => ((90 - Number(lat)) / 180) * MAP_H;

/** Drop a pulsing pin at a location, or clear it when there is none. */
function pingLocation(geo) {
    const pings = $('public-map').querySelector('#world-pings');
    if (!pings) return;
    pings.textContent = '';
    if (!geo || !Number.isFinite(geo.lat) || !Number.isFinite(geo.lon)) return;

    const NS = 'http://www.w3.org/2000/svg';
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('class', 'ping');
    g.setAttribute('transform', `translate(${lonToX(geo.lon)} ${latToY(geo.lat)})`);
    for (const [cls, r] of [['ping-wave', 6], ['ping-wave delay', 6], ['ping-dot', 3.5]]) {
        const c = document.createElementNS(NS, 'circle');
        c.setAttribute('class', cls);
        c.setAttribute('r', String(r));
        g.appendChild(c);
    }
    pings.appendChild(g);
}

async function runPublicCheck() {
    const btn = $('public-run');
    btn.disabled = true;
    const v = $('public-verdict');
    v.textContent = 'testing…';
    v.className = 'tag';
    await loadPublicMap();
    try {
        const r = await api('/api/node/public-check', { method: 'POST' });
        renderPublicCheck(r);
    } catch (e) {
        v.textContent = 'test failed';
        v.className = 'tag off';
        toast(e.message, 'bad');
    } finally {
        btn.disabled = false;
    }
}

function renderPublicCheck(r) {
    const yes = r.public === true;
    const v = $('public-verdict');
    v.textContent = yes ? 'public ✓' : 'not reachable';
    v.className = `tag ${yes ? 'ok' : 'off'}`;

    $('public-facts').hidden = false;
    // Masked until its eye button is pressed (screen-recording safe).
    $('public-node-ip').innerHTML = r.ip ? `${privateValue(r.ip)} ${revealButton()}` : '–';
    $('public-port').textContent = r.exposed ? `${r.port}` : `${r.port} (not published to the host)`;
    $('public-probe').textContent =
        r.probe?.open === true
            ? `yes: ${r.probe.detail}`
            : r.probe?.open === false
              ? `no: ${r.probe.detail}`
              : r.probe?.detail || 'could not test';
    $('public-inbound').textContent = `${r.peers?.inbound ?? 0} in, ${r.peers?.outbound ?? 0} out`;

    // The location is as identifying as the address: masked, and no map pin, until the
    // eye button is pressed (it shares the address's toggle).
    const where = r.geo && (r.geo.city || r.geo.country) ? [r.geo.city, r.geo.country].filter(Boolean).join(', ') : null;
    $('public-where').innerHTML = !where
        ? ''
        : `${yes ? 'Found you near' : 'This connection looks like it is near'} ${privateValue(where, '••••••')}. ${revealButton()}`;

    const help = $('public-help');
    if (yes) {
        help.hidden = true;
    } else {
        help.hidden = false;
        help.innerHTML = !r.exposed
            ? `Your P2P port is not published to the host. Turn it on under <strong>Ports</strong>, then forward TCP port ${r.port} on your router to this machine.`
            : `The port is published here, so the next step is your router: forward TCP port ${r.port} to this machine. Some home routers also refuse to connect back to your own address, which makes this test read worse than it is. An inbound peer above is the real proof.`;
    }

    lastPublicGeo = r.geo ?? null;
    pingLocation(publicRevealed ? lastPublicGeo : null);
}

$('public-run').addEventListener('click', runPublicCheck);

// --- "How to go public" wizard ---------------------------------------------
//
// Every control here drives the same endpoint the real setting does, so a flip
// in the wizard shows up in Overview or Settings and the other way round. The
// wizard is a friendlier front door to those settings, not a second copy of
// the state.

function setHowtoStep(key, done, label) {
    $(`howto-step-${key}`).classList.toggle('done', done);
    const status = $(`howto-status-${key}`);
    if (status) {
        status.textContent = label;
        status.className = `tag howto-status ${done ? 'ok' : 'off'}`;
    }
}

function reflectHowtoAuto() {
    const auto = $('howto-externalip-auto').checked;
    $('howto-externalip').disabled = auto;
    $('howto-externalip-detect').disabled = auto;
    $('howto-externalip').placeholder = auto ? 'kept up to date for you' : 'your public address';
}

async function loadGoPublic() {
    let s;
    try {
        s = await api('/api/node/go-public');
    } catch {
        return;
    }
    $('howto-port').textContent = s.port;
    $('howto-router-port').textContent = s.port;
    $('howto-router-lan').textContent = s.lan || "this computer's local IP address";

    $('howto-p2p').checked = s.p2pPublic;
    setHowtoStep('p2p', s.p2pPublic, s.p2pPublic ? 'public' : 'off');

    if (document.activeElement !== $('howto-externalip')) $('howto-externalip').value = s.externalip;
    $('howto-externalip-auto').checked = s.externalipAuto;
    reflectHowtoAuto();
    const ipDone = Boolean(s.externalip) || s.externalipAuto;
    setHowtoStep('ip', ipDone, s.externalipAuto ? 'auto' : s.externalip ? 'set' : 'not set');
}

$('howto-p2p').addEventListener('change', async (e) => {
    await runAction({
        key: null,
        title: e.target.checked ? 'Publishing P2P to the network (0.0.0.0)' : 'Restricting P2P to this machine',
        note: 'The node restarts to apply this.',
        request: () => api('/api/ports/p2p', { method: 'POST', body: { public: e.target.checked } }),
    });
    loadGoPublic();
    refreshStatus().catch(() => {});
});

$('howto-externalip-auto').addEventListener('change', reflectHowtoAuto);

$('howto-externalip-detect').addEventListener('click', async () => {
    const btn = $('howto-externalip-detect');
    btn.disabled = true;
    try {
        const { ip } = await api('/api/node/external-ip');
        $('howto-externalip').value = ip;
        toast(`Filled in ${ip}. Press Save address to apply it.`);
    } catch (e) {
        toast(e.message, 'bad');
    } finally {
        reflectHowtoAuto();
    }
});

$('howto-externalip-save').addEventListener('click', async () => {
    let config;
    try {
        ({ config } = await api('/api/config'));
    } catch (e) {
        return toast(e.message, 'bad');
    }
    config.peering.externalip = $('howto-externalip').value.trim();
    config.peering.externalipAuto = $('howto-externalip-auto').checked;
    await runAction({
        key: null,
        title: 'Saving your address',
        note: 'The node restarts so it advertises the new address.',
        request: () => api('/api/config', { method: 'PUT', body: { config } }),
    });
    loadGoPublic();
});

$('howto-check').addEventListener('click', () => {
    selectSubtab(document.getElementById('tab-kaspad'), 'public');
    runPublicCheck();
});

// --- mining ROI calculator -------------------------------------------------

const fmtMoney = (n) =>
    `$${(Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * When the miner pays for itself. The earnings side comes from the same
 * projection the Overview uses (KAS per day at this hashrate, times the live
 * price); the cost side is the electricity the miner draws. Net of the two
 * against the purchase price gives the payback date.
 */
async function recalcRoi() {
    const hs = Number($('roi-hashrate').value) * Number($('roi-unit').value);
    const watts = Number($('roi-watts').value) || 0;
    const kwh = Number($('roi-kwh').value) || 0;
    const cost = Number($('roi-cost').value) || 0;
    if (!Number.isFinite(hs) || hs < 0) return;

    let r;
    try {
        r = await api(`/api/mining/projection?hashrate=${encodeURIComponent(hs)}`);
    } catch {
        return;
    }
    const perDayKas = r.projection?.perDayKas ?? 0;
    const price = Number(r.price?.usd) || 0;
    const gross = perDayKas * price;
    const power = (watts / 1000) * 24 * kwh;
    const net = gross - power;

    $('roi-daily-kas').textContent = fmtKas(perDayKas);
    $('roi-daily-gross').textContent = price ? fmtMoney(gross) : 'no price';
    $('roi-daily-power').textContent = fmtMoney(power);
    $('roi-daily-net').textContent = price ? fmtMoney(net) : '–';
    $('roi-month').textContent = price ? fmtMoney(net * 30.44) : '–';
    $('roi-year').textContent = price ? fmtMoney(net * 365) : '–';

    if (price && cost > 0 && net > 0) {
        const days = cost / net;
        $('roi-days').textContent =
            days >= 365 ? `${(days / 365).toFixed(1)} years (about ${Math.round(days).toLocaleString()} days)` : `${Math.round(days)} days`;
        const date = new Date(Date.now() + days * 86_400_000);
        $('roi-date').textContent = date.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
    } else {
        const never = price && net <= 0 && cost > 0;
        $('roi-days').textContent = never ? 'it does not pay off at these numbers' : '–';
        $('roi-date').textContent = never ? 'never at these numbers' : '–';
    }

    $('roi-note').textContent = !price
        ? 'Earnings in money need a live Kaspa price, which the panel could not fetch just now. The KAS per day figure still holds.'
        : net <= 0 && (watts > 0 || cost > 0)
          ? 'At these numbers the electricity costs more than the miner earns, so it never pays itself back. Cheaper power, a more efficient miner or a higher price would change that.'
          : "Based on today's difficulty, block reward and Kaspa price. All three move over time, so the real date will differ.";
}

const recalcRoiSoon = debounce(recalcRoi, 400);

async function loadRoi() {
    // Seed the hashrate from the connected miners the first time, so the tab is
    // useful before anyone types anything. Left alone once it has a value.
    if (!$('roi-hashrate').value) {
        try {
            const r = await api('/api/mining/projection');
            const measured = Number(r.projection?.measured) || 0;
            if (measured > 0) $('roi-hashrate').value = (measured / Number($('roi-unit').value)).toFixed(3).replace(/\.?0+$/, '');
        } catch {
            /* leave it empty; the user can type one */
        }
    }
    recalcRoi();
}

for (const id of ['roi-hashrate', 'roi-watts', 'roi-kwh', 'roi-cost']) {
    $(id).addEventListener('input', recalcRoiSoon);
}
$('roi-unit').addEventListener('change', recalcRoi);

$('roi-use-miners').addEventListener('click', async () => {
    try {
        const r = await api('/api/mining/projection');
        const measured = Number(r.projection?.measured) || 0;
        if (measured <= 0) return toast('No miners are reporting a hashrate right now.', 'bad');
        $('roi-hashrate').value = (measured / Number($('roi-unit').value)).toFixed(3).replace(/\.?0+$/, '');
        recalcRoi();
    } catch (e) {
        toast(e.message, 'bad');
    }
});

// ------------------------------------------------------------------- apps ---

let appsState = null;

async function loadApps() {
    const r = await api('/api/apps');
    appsState = r;
    const c = r.config;

    // --- KaChat ---
    $('kachat-ref').value = c.kachat.ref;
    $('kachat-network').value = c.kachat.network;
    $('kachat-pub-api').checked = c.kachat.publish.api;
    renderAppState('kachat', r.apps.kachat);

    // --- KaChat Desktop ---
    // Defaults here as well as on the server. This whole function is one long
    // sequence of assignments, so a single missing key used to throw and leave
    // every field below it unpopulated, which the next save then posted back as
    // empty values. Nothing in here should be able to do that again.
    $('desktop-ref').value = c.desktop?.ref ?? 'main';
    $('desktop-port').value = c.desktop?.hostPort ?? 5173;
    renderAppState('desktop', r.apps.desktop);

    // --- K Nextcloud ---
    // No ref: it is built on a docker tag, not a branch of anything. Its own
    // page (accounts, app passwords, shares) is loadNextcloud().
    const ncBuild = r.apps.nextcloud?.build;
    $('nextcloud-build').textContent = ncBuild?.sha
        ? `Built from ${String(ncBuild.sha).slice(0, 7)} on ${new Date(ncBuild.builtAt).toLocaleString()}`
        : 'Not built yet.';
    loadRefPickers();
    for (const [app, tab] of [['kachat', 'kachat'], ['desktop', 'desktop'], ['nextcloud', 'nextcloud']]) {
        const running = Boolean(r.apps[app]?.container?.running);
        setNavHealth(tab, !c[app]?.enabled ? 'off' : running ? 'ok' : 'bad');
    }
}

/**
 * The message for an app that is switched on but has no container. Saying
 * "starting up" is right while it is still working and wrong once it has given
 * up, and a build that fails leaves exactly that second state behind, so the
 * outcome of the last attempt is what decides which one you get.
 */
function startFailure(state) {
    if (state.lastRun?.ok !== false) return null;
    const reason = (state.lastRun.error || '').trim();
    return `Could not start. ${reason ? `${reason} ` : ''}The full output is under All logs; switching it off and on again retries.`;
}

/**
 * The one word a status badge shows, and it comes from the container.
 *
 * Three states somebody can act on -- nothing there, there but stopped, up --
 * said in the panel's own words. Docker's own vocabulary leaks otherwise: a
 * container somebody switched off reports "exited", which is true, is not what
 * they did, and sits oddly next to a switch labelled off.
 */
function containerWord(container) {
    if (!container?.exists) return 'not installed';
    if (container.running) return 'running';
    if (container.status === 'restarting') return 'restarting';
    return 'stopped';
}

/**
 * What to say about an app that has no link to offer.
 *
 * Driven by the container and never by the saved `enabled` flag. That flag is
 * what separates stopped from uninstalled, so it stays true across a stop --
 * and reading it as "this is meant to be up" is how a service somebody had
 * switched off spent the whole time claiming to be starting up.
 */
function appStatusNote(state, { absent, stopped }) {
    const container = state.container ?? {};
    if (!container.exists) return { text: absent, bad: false };
    // A container that exists, is not running, and failed the last time it was
    // asked to. Not the same as one that was switched off.
    const failure = startFailure(state);
    if (failure) return { text: failure, bad: true };
    if (container.status === 'restarting') {
        return { text: 'Restarting. If it keeps doing this, All logs says why.', bad: true };
    }
    // Every caller shows a link instead of reaching this, but a helper whose
    // answer depends on that is one refactor away from saying "not running"
    // about something that is.
    if (container.running) return { text: 'Running.', bad: false };
    return { text: stopped, bad: false };
}

function renderAppState(name, state) {
    // The Testnet view's Indexer tab describes the testnet indexer, never mainnet's.
    if (name === 'kachat' && networkView === 'testnet') return renderTestnetIndexerState();
    const badge = $(`${name}-state`);
    const container = state.container ?? {};
    const running = container.running;
    badge.textContent = containerWord(container);
    badge.className = `tag ${!container.exists ? 'off' : running ? 'ok' : ''}`;

    const notice = $(`${name}-notice`);
    if (state.blockers?.length) {
        notice.hidden = false;
        notice.className = 'verdict bad';
        notice.textContent = state.blockers.join(' ');
    } else {
        notice.hidden = true;
    }

    if (name === 'kachat') {
        if (!running && !state.blockers?.length) {
            const note = appStatusNote(state, {
                absent: 'Not installed yet.',
                stopped: 'Not running. Its switch in the sidebar starts it.',
            });
            notice.hidden = false;
            notice.className = note.bad ? 'verdict bad' : 'verdict';
            notice.textContent = note.text;
        }

        const build = $('kachat-build');
        build.textContent = state.build?.sha
            ? `Built from ${String(state.build.sha).slice(0, 7)} on ${new Date(state.build.builtAt).toLocaleString()}`
            : 'Not built yet.';
    }

    if (name === 'desktop') {
        const link = $('desktop-link');
        const cfg = appsState.config.desktop;
        link.hidden = false;
        if (running) {
            // location.hostname rather than localhost: the panel is often open
            // from another machine on the LAN, and localhost would send that
            // browser to itself.
            const url = `http://${location.hostname}:${cfg.hostPort}`;
            link.className = 'verdict ok';
            link.innerHTML = `<a href="${url}" target="_blank" rel="noreferrer noopener">${escapeHtml(url)} ↗</a>`;
        } else {
            const note = appStatusNote(state, {
                absent: 'Not installed yet. Installing builds it and leaves it switched off.',
                stopped: 'Not running. Its switch in the sidebar starts it.',
            });
            link.className = note.bad ? 'verdict bad' : 'verdict';
            link.textContent = note.text;
        }

        const build = $('desktop-build');
        build.textContent = state.build?.sha
            ? `Built from ${String(state.build.sha).slice(0, 7)} on ${new Date(state.build.builtAt).toLocaleString()}`
            : 'Not built yet.';
    }
}

// --- branch pickers ---

// Git forbids ".." in a ref name, so this can never collide with a real one.
// A control character would also be unique, but it does not survive being
// written into an attribute and read back, which made the option select itself
// and then save its own placeholder as the branch.
const REF_CUSTOM = '..custom';

/** The pickers with a choice on them that has not been saved. */
const refPicked = new Set();

/** The ref an app should track: the chosen branch, or a typed one. */
function appRef(name) {
    const select = $(`${name}-ref`);
    if (select.value === REF_CUSTOM) return $(`${name}-ref-custom`).value.trim() || 'main';
    return select.value.trim() || 'main';
}

/**
 * Fills a branch picker from whatever the repository actually has.
 *
 * The configured ref is always present as an option even when the scan did not
 * return it: it might be a commit, a tag that was not listed, or a branch that
 * has since been deleted. Dropping it would silently retarget the app on the
 * next save.
 */
function fillRefPicker(name, refs, current) {
    const select = $(`${name}-ref`);
    // A choice not saved yet survives the re-fill (every loadApps after a job does one); the
    // saved ref only stands in when there is none, or it is no longer on offer.
    const picked = refPicked.has(name) ? select.value : null;
    const groups = [];
    if (refs?.branches?.length) {
        groups.push(`<optgroup label="Branches">${refs.branches.map(opt).join('')}</optgroup>`);
    }
    if (refs?.tags?.length) {
        groups.push(`<optgroup label="Tags">${refs.tags.slice(0, 50).map(opt).join('')}</optgroup>`);
    }
    const known = [...(refs?.branches ?? []), ...(refs?.tags ?? [])];
    if (current && !known.includes(current)) {
        groups.unshift(`<optgroup label="In use">${opt(current)}</optgroup>`);
    }
    groups.push(`<option value="${REF_CUSTOM}">Something else…</option>`);
    select.innerHTML = groups.join('');
    select.value = current ?? 'main';
    if (picked && [...select.options].some((o) => o.value === picked)) select.value = picked;
    // Saved (or picked back): the config is the answer again.
    if (appRef(name) === (current ?? 'main')) refPicked.delete(name);
    toggleRefCustom(name);
}

const opt = (v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`;

function toggleRefCustom(name) {
    $(`${name}-ref-custom-row`).hidden = $(`${name}-ref`).value !== REF_CUSTOM;
}

// Only the apps built from a git ref. Nextcloud is built on a docker tag and
// has no branches to pick between.
for (const name of ['kachat', 'desktop']) {
    $(`${name}-ref`).addEventListener('change', () => {
        refPicked.add(name);
        toggleRefCustom(name);
        if ($(`${name}-ref`).value === REF_CUSTOM) $(`${name}-ref-custom`).focus();
    });

    $(`${name}-refs-scan`).addEventListener('click', async () => {
        const button = $(`${name}-refs-scan`);
        button.disabled = true;
        try {
            const refs = await api(`/api/apps/${name}/refs?force=1`);
            appRefs[name] = refs;
            fillRefPicker(name, refs, appsState?.config?.[name]?.ref);
            toast(`${refs.branches.length} branch${refs.branches.length === 1 ? '' : 'es'} on ${refs.repo}.`);
        } catch (e) {
            toast(e.message, 'bad');
        } finally {
            button.disabled = false;
        }
    });
}

/**
 * The branch pickers. Every reload of the apps list (page load, after every job) used to
 * ask GitHub for both apps' branches and tags, four requests a time out of the sixty an
 * hour GitHub allows an address. Now the list is only fetched when an Updates tab with a
 * picker is opened; everywhere else the picker is filled from what this page already has.
 */
const appRefs = {};

function loadRefPickers() {
    for (const name of ['kachat', 'desktop']) fillRefPicker(name, appRefs[name] ?? null, appsState?.config?.[name]?.ref ?? 'main');
}

async function loadRefPicker(name) {
    try {
        appRefs[name] = await api(`/api/apps/${name}/refs`);
    } catch {
        // Offline or rate limited: still offer what is configured, so the
        // picker never comes up empty and the ref cannot be lost on save.
    }
    // The config as it is now, not as it was before the wait: a save can land in between.
    fillRefPicker(name, appRefs[name] ?? null, appsState?.config?.[name]?.ref ?? 'main');
}

function collectAppConfig(name) {
    if (name === 'kachat') {
        return {
            enabled: Boolean(appsState?.config?.kachat?.enabled),
            ref: appRef('kachat'),
            network: $('kachat-network').value,
            publish: { api: $('kachat-pub-api').checked },
        };
    }
    if (name === 'desktop') {
        return {
            enabled: Boolean(appsState?.config?.desktop?.enabled),
            ref: appRef('desktop'),
            publish: { web: true },
            hostPort: Number($('desktop-port').value),
        };
    }
    return {
        enabled: Boolean(appsState?.config?.nextcloud?.enabled),
        // Carried through untouched. The saved value is meaningless for an app
        // built on a docker tag, but dropping it from the document would fail
        // the server's validation of the whole apps config.
        ref: appsState?.config?.nextcloud?.ref ?? 'main',
    };
}

/**
 * The branch lives on the Updates tab, but Apply lives on Settings with the
 * access fields. Rather than send someone between tabs to change a branch, this
 * runs the same save: the whole config is sent either way, so pressing it from
 * here is the same operation under a name that fits where it sits.
 */
// Nextcloud has no Rebuild: there is no branch to rebuild *from*, and Update
// already pulls the tag and rebuilds on it.
for (const app of ['kachat', 'desktop']) {
    $(`${app}-rebuild`).addEventListener('click', async () => {
        $(`${app}-error`).hidden = true;
        // Into the Update Queue, where its build log can be watched (System, Update Queue).
        await queueAction({
            title: `Rebuilding ${appsState?.apps?.[app]?.label ?? app}`,
            request: (headers) => api(`/api/apps/${app}`, { method: 'PUT', body: { config: collectAppConfig(app) }, headers }),
        });
        loadApps();
    });
}

for (const name of ['kachat', 'desktop', 'nextcloud']) {
    // The switch is a power control: it takes effect on the spot, matching the
    // one on Mining. Everything that needs an explicit Apply stays a checkbox.
    // K Nextcloud has nothing to apply: its page does everything on the spot.
    $(`${name}-save`)?.addEventListener('click', async () => {
        const err = $(`${name}-error`);
        err.hidden = true;
        try {
            await api(`/api/apps/${name}`, { method: 'PUT', body: { config: collectAppConfig(name) } });
            setTimeout(loadApps, 2000);
        } catch (e) {
            err.textContent = e.message;
            err.hidden = false;
        }
    });

    $(`${name}-check`).addEventListener('click', async () => {
        // Report next to the button that was pressed. KaChat's update controls
        // live on their own tab, and its `-notice` element is on Overview, so
        // writing there would put the answer on a page nobody is looking at.
        const notice = $(`${name}-update-status`) ?? $(`${name}-notice`);
        setUpdateStatus(notice, 'checking', 'Checking GitHub…');
        // The mainnet indexer's answer; landing after a switch to Testnet, it would enable
        // Update there for the testnet indexer, which was never checked. Only the indexer:
        // K-Desktop and K Nextcloud are the same app on both networks, and a switch there left
        // "Checking GitHub…" for good.
        const view = networkView;
        const switched = () => name === 'kachat' && networkView !== view;
        try {
            const r = await api(`/api/apps/${name}/check`);
            if (switched()) return;
            $(`${name}-update`).disabled = !r.updateAvailable;
            // An app built on somebody else's image has no commits and no
            // branch, so it is described as what it is: a tag, and the image
            // that tag currently names.
            const source = r.image ? `the ${r.image} tag` : `${r.repo}@${r.ref}`;
            const version = r.image ? 'image' : 'commit';
            if (r.neverBuilt) {
                setUpdateStatus(notice, 'info', `${source} is at ${r.shortSha}. Nothing built here yet, so install it first.`);
            } else if (r.builtUnknown) {
                setUpdateStatus(
                    notice,
                    'available',
                    `This is running an image from an earlier setup, so the panel cannot tell its version. Press Rebuild from this branch to move to the latest ${version} (${r.shortSha}) and start tracking updates.`,
                );
            } else if (r.updateAvailable) {
                setUpdateStatus(
                    notice,
                    'available',
                    r.image
                        ? `${r.image} has moved: it is now ${r.shortSha}, and this was built on ${String(r.builtSha).replace(/^sha256:/, '').slice(0, 12)}.`
                        : `Update available: ${r.shortSha}, "${r.message}". You are running ${String(r.builtSha).slice(0, 7)}.`,
                );
            } else {
                setUpdateStatus(notice, 'current', `Up to date, running the ${version} ${source} points at now (${r.shortSha}).`);
            }
        } catch (e) {
            if (!switched()) setUpdateStatus(notice, 'error', e.message);
        }
    });

    $(`${name}-update`).addEventListener('click', async () => {
        if (!await askConfirm(`Rebuild ${name} from the newest commit?\n\nIt will be unavailable while it rebuilds.`)) return;
        await queueAction({
            title: `Updating ${appsState?.apps?.[name]?.label ?? name}`,
            request: (headers) => api(`/api/apps/${name}/update`, { method: 'POST', headers }),
        });
    });
}

// Restart, and whatever else gets one of these later. The same container
// actions as the sidebar switches, so they get the same overlay.
for (const button of document.querySelectorAll('[data-app-action]')) {
    button.addEventListener('click', async () => {
        const [name, action] = button.dataset.appAction.split('/');
        const verb = ACTION_VERBS[action] ?? action;
        await queueAction({
            title: `${verb} ${appsState?.apps?.[name]?.label ?? name}`,
            request: (headers) => api(`/api/apps/${button.dataset.appAction}`, { method: 'POST', headers }),
        });
    });
}

// ------------------------------------------------------- kachat nextcloud ---

/*
 * K Nextcloud: the Nextcloud on this stack, for K,
 * run entirely from here -- accounts, app passwords, the links that have been
 * shared, and calls. Installing, the switch and uninstalling are the panel's
 * usual ones. Ported from Quick Start Home's K Nextcloud page.
 */
let ncState = null;
let ncAccount = null;

async function loadNextcloud() {
    try {
        ncState = await api('/api/nextcloud');
    } catch {
        return;
    }
    renderNextcloud();
}

const ncAccounts = () => ncState?.accounts ?? [];
const ncCurrent = () => ncAccounts().find((a) => a.username === ncAccount) ?? ncAccounts()[0] ?? null;
const ncCopy = (value) => `<button type="button" class="copy-btn" data-copy="${escapeHtml(value)}">Copy</button>`;
const ncAgo = (iso) => kAge(Date.now() - new Date(iso).getTime());

function renderNextcloud() {
    const k = ncState;
    if (!k) return;
    // Not installed, the cards stay as a preview under the install screen, the
    // way every other app's page does. Before the first start there is nothing
    // set up to show, so it says what the switch will do.
    if (!k.installed) {
        for (const id of ['nc-live', 'nc-connect-card']) $(id).hidden = false;
        $('nc-setup').hidden = true;
        return;
    }
    $('nc-setup').hidden = k.setUp;
    $('nc-live').hidden = !k.setUp;
    // Accounts are read from Nextcloud itself, which a switched-off
    // one cannot answer; the status card says it is off instead.
    $('nc-connect-card').hidden = !k.setUp || !k.running;
    if (!k.setUp) return;

    const accounts = ncAccounts();
    ncAccount = ncCurrent()?.username ?? null;
    const acct = ncCurrent();
    const hasPw = Boolean(acct?.appPasswords?.length);

    const tag = $('nc-state');
    const ready = k.running && k.server && hasPw;
    tag.textContent = !k.running ? 'stopped' : ready ? 'ready' : 'needs finishing';
    tag.className = `tag ${ready ? 'ok' : k.running ? 'warn' : 'off'}`;

    const check = (done, text) => `<li><span class="svc-dot ${done ? 'ok' : 'bad'}"></span><span>${text}</span></li>`;
    // Switched off, the one thing worth saying is that; the rest is read from a
    // Nextcloud that is not answering.
    $('nc-checks').innerHTML = !k.running
        ? check(false, 'Switched off. Links sent from it do not open until its switch in the sidebar starts it again.')
        : [
              check(true, 'Running.'),
              check(Boolean(k.server), k.server ? `On its name at <strong>${escapeHtml(k.server)}</strong>.` : 'Not on a name yet.'),
              check(Boolean(acct), acct ? `Account <strong>${escapeHtml(acct.username)}</strong> is ready.` : 'No account yet. Add one under Accounts.'),
              check(hasPw, hasPw ? 'It has an app password.' : 'No app password yet. Make one below.'),
          ].join('');
    if (k.error) $('nc-checks').innerHTML += check(false, escapeHtml(k.error));

    $('nc-next').innerHTML =
        k.running && !k.server
            ? `<div class="verdict"><p><strong>Put it on a name.</strong> Open <a href="#" data-goto-tab="proxy">Tunnel &amp; domains</a> and publish <strong>K Nextcloud</strong> on a name of its own, such as <code>share.example.com</code>. Only what K uses is reachable on that name.</p></div>`
            : '';

    // Connect apps.
    const pick = (sel) => {
        $(sel).innerHTML = accounts.map((a) => `<option value="${escapeHtml(a.username)}" ${a.username === ncAccount ? 'selected' : ''}>${escapeHtml(a.username)}</option>`).join('');
    };
    pick('nc-account-pick');
    pick('nc-media-pick');
    pick('nc-files-pick');
    $('nc-account-pick-row').hidden = accounts.length < 2;
    $('nc-media-pick-row').hidden = accounts.length < 2;
    $('nc-files-pick-row').hidden = accounts.length < 2;

    $('nc-server').textContent = k.server ?? 'publish it on a name first';
    $('nc-server-copy').innerHTML = k.server ? ncCopy(k.server) : '';
    $('nc-username').textContent = acct?.username ?? '–';
    $('nc-username-copy').innerHTML = acct ? ncCopy(acct.username) : '';
    $('nc-pw-go').disabled = !acct || !k.running;
    $('nc-pw-list').innerHTML = (acct?.appPasswords ?? [])
        .map(
            (t) => `<div class="nc-row">
                <div class="nc-row-main">
                    <span class="nc-row-title">${escapeHtml(t.name)}</span>
                    <span class="muted">${t.lastActivity ? `last used ${ncAgo(t.lastActivity)}` : 'not used yet'}</span>
                </div>
                <button type="button" class="ghost danger" data-nc-revoke="${escapeHtml(String(t.id))}">Revoke</button>
            </div>`,
        )
        .join('');

    // Accounts.
    $('nc-accounts').innerHTML = accounts.length
        ? accounts
              .map((a) => {
                  const quota = a.quota && a.quota !== 'none' ? a.quota : 'no limit';
                  return `<div class="nc-row">
                    <div class="nc-row-main">
                        <span class="nc-row-title">${escapeHtml(a.username)}</span>
                        <span class="muted">${a.used !== null ? fmtSize(a.used) : '–'} used of ${escapeHtml(quota)} · ${a.appPasswords.length} app password${a.appPasswords.length === 1 ? '' : 's'}</span>
                    </div>
                    <div class="row nc-quota">
                        <input value="${escapeHtml(a.quota && a.quota !== 'none' ? a.quota : '')}" placeholder="20 GB" data-nc-quota-input="${escapeHtml(a.username)}" size="8">
                        <button type="button" class="ghost" data-nc-quota="${escapeHtml(a.username)}">Set space</button>
                        <button type="button" class="ghost danger" data-nc-remove-user="${escapeHtml(a.username)}">Remove</button>
                    </div>
                </div>`;
              })
              .join('')
        : '<p class="muted">No accounts yet.</p>';
}

async function loadNextcloudMedia() {
    const user = $('nc-media-pick').value || ncAccount;
    const box = $('nc-media');
    if (!user || !ncState?.running) {
        box.innerHTML = '<p class="muted">Nothing to show while it is stopped or has no account.</p>';
        $('nc-media-count').textContent = '–';
        return;
    }
    box.innerHTML = '<p class="muted">Reading the links…</p>';
    let list;
    try {
        ({ shares: list } = await api(`/api/nextcloud/accounts/${encodeURIComponent(user)}/shares`));
    } catch (e) {
        box.innerHTML = `<p class="verdict bad">${escapeHtml(e.message)}</p>`;
        return;
    }
    $('nc-media-count').textContent = `${list.length} shared`;
    const kind = (m) => (String(m).startsWith('video/') ? 'video' : String(m).startsWith('audio/') ? 'voice' : String(m).startsWith('image/') ? 'photo' : 'file');
    box.innerHTML = list.length
        ? list
              .map(
                  (s) => `<div class="nc-media-item">
                    ${
                        kind(s.mime) === 'voice'
                            ? '<div class="nc-thumb nc-thumb-voice" aria-hidden="true">♪</div>'
                            : `<img class="nc-thumb" loading="lazy" alt="" src="/api/nextcloud/accounts/${encodeURIComponent(user)}/preview/${encodeURIComponent(s.fileId)}">`
                    }
                    <div class="nc-row-main">
                        <span class="nc-row-title">${escapeHtml(s.name)}</span>
                        <span class="muted">${kind(s.mime)}${s.created ? ` · shared ${ncAgo(s.created)}` : ''}${s.expires ? ` · until ${escapeHtml(new Date(s.expires).toLocaleDateString())}` : ''}</span>
                        <span class="nc-addr"><a href="${escapeHtml(s.url)}" target="_blank" rel="noreferrer noopener">${escapeHtml(s.url)} ↗</a>${ncCopy(s.url)}</span>
                    </div>
                    <button type="button" class="ghost danger" data-nc-unshare="${escapeHtml(String(s.id))}" data-nc-unshare-name="${escapeHtml(s.name)}">Stop sharing</button>
                </div>`,
              )
              .join('')
        : '<p class="muted">Nothing has been shared from this account yet.</p>';
}

// A file with no preview (a video Nextcloud has not made one for yet) gets a
// plain play mark instead of a broken image.
$('nc-media').addEventListener(
    'error',
    (event) => {
        if (!event.target.matches?.('img.nc-thumb')) return;
        event.target.replaceWith(Object.assign(document.createElement('div'), { className: 'nc-thumb nc-thumb-voice', textContent: '▶' }));
    },
    true,
);

// What a file is, in the words of the apps that wrote it. Anything else is
// shown by its name alone.
function ncFileNote(f) {
    if (/(^|\/)kachat-contacts\.json$/i.test(f.path)) return 'K contacts backup. Encrypted with your wallet seed.';
    if (/(^|\/)kachat-backup\.json$/i.test(f.path)) return 'K backup.';
    if (/portfolio/i.test(f.path) && /\.json$/i.test(f.path)) return 'K portfolio. Not encrypted: readable on this server.';
    if (/^KaChat\/Media\//.test(f.path)) return f.shared ? 'Sent media, its link is open.' : 'Sent media, no open link.';
    return '';
}

async function loadNextcloudFiles() {
    const user = $('nc-files-pick').value || ncAccount;
    const box = $('nc-files');
    if (!user || !ncState?.running) {
        box.innerHTML = '<p class="muted">Nothing to show while it is stopped or has no account.</p>';
        $('nc-files-count').textContent = '–';
        return;
    }
    box.innerHTML = '<p class="muted">Reading the folder…</p>';
    let out;
    try {
        out = await api(`/api/nextcloud/accounts/${encodeURIComponent(user)}/files`);
    } catch (e) {
        box.innerHTML = `<p class="verdict bad">${escapeHtml(e.message)}</p>`;
        return;
    }
    const files = out.files.filter((f) => !f.folder);
    const total = files.reduce((n, f) => n + f.size, 0);
    $('nc-files-count').textContent = `${files.length} file${files.length === 1 ? '' : 's'} · ${fmtSize(total)}`;
    if (!files.length) {
        box.innerHTML = '<p class="muted">Nothing backed up yet. Once K is signed in to this account, its backups and sent media show up here.</p>';
        return;
    }
    // Grouped by the folder each file sits in, K's own folder first and its media
    // last, newest first inside each. The apps still name that folder "KaChat" on
    // the account; "K" counts the same, for when they move to it.
    const groups = new Map();
    for (const f of files) {
        const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
        if (!groups.has(dir)) groups.set(dir, []);
        groups.get(dir).push(f);
    }
    const rank = (d) => (/^(KaChat|K)$/.test(d) ? 0 : /^(KaChat|K)\/Media(\/|$)/.test(d) ? 2 : 1);
    const dirs = [...groups.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const href = (f) => `/api/nextcloud/accounts/${encodeURIComponent(user)}/file?path=${encodeURIComponent(f.path)}`;
    box.innerHTML =
        dirs
            .map((dir) => {
                const list = groups.get(dir).sort((a, b) => String(b.modified).localeCompare(String(a.modified)));
                const size = list.reduce((n, f) => n + f.size, 0);
                const rows = list
                    .map((f) => {
                        const note = ncFileNote(f);
                        return `<div class="nc-file">
                            <div class="nc-row-main">
                                <span class="nc-row-title">${escapeHtml(f.name)}</span>
                                <span class="muted">${fmtSize(f.size)}${f.modified ? ` · ${ncAgo(f.modified)}` : ''}${note ? ` · ${escapeHtml(note)}` : ''}</span>
                            </div>
                            <div class="row nc-file-actions">
                                <button type="button" class="ghost" data-nc-download="${escapeHtml(href(f))}">Download</button>
                                <button type="button" class="ghost danger" data-nc-delete="${escapeHtml(f.path)}" data-nc-delete-user="${escapeHtml(user)}" data-nc-delete-shared="${f.shared ? '1' : ''}">Delete</button>
                            </div>
                        </div>`;
                    })
                    .join('');
                return `<details class="nc-dir" ${list.length <= 30 ? 'open' : ''}>
                    <summary><strong>${escapeHtml(dir ? `${dir}/` : 'Top level')}</strong> <span class="muted">${list.length} file${list.length === 1 ? '' : 's'} · ${fmtSize(size)}</span></summary>
                    ${rows}
                </details>`;
            })
            .join('') + (out.truncated ? '<p class="hint">Only the first 5,000 entries are shown.</p>' : '');
}

document.querySelector('[data-subtab="nc-files"]').addEventListener('click', loadNextcloudFiles);
$('nc-files-refresh').addEventListener('click', loadNextcloudFiles);
$('nc-files-pick').addEventListener('change', loadNextcloudFiles);

document.querySelector('[data-subtab="nc-media"]').addEventListener('click', loadNextcloudMedia);
$('nc-media-refresh').addEventListener('click', loadNextcloudMedia);
$('nc-media-pick').addEventListener('change', loadNextcloudMedia);
$('nc-account-pick').addEventListener('change', () => {
    ncAccount = $('nc-account-pick').value;
    $('nc-pw-new').hidden = true;
    renderNextcloud();
});
$('nc-refresh').addEventListener('click', loadNextcloud);

$('tab-nextcloud').addEventListener('click', async (event) => {
    const goto = event.target.closest('[data-goto-tab]');
    if (goto) {
        event.preventDefault();
        selectTab(goto.dataset.gotoTab);
        return;
    }
    const revoke = event.target.closest('[data-nc-revoke]');
    if (revoke) {
        if (!(await askConfirm('Revoke this app password?\n\nThe app using it is signed out at once and has to be given a new one.'))) return;
        try {
            await api(`/api/nextcloud/accounts/${encodeURIComponent(ncAccount)}/app-passwords/${revoke.dataset.ncRevoke}`, { method: 'DELETE' });
            toast('Revoked.');
        } catch (e) {
            toast(e.message, 'bad');
        }
        return loadNextcloud();
    }
    const del = event.target.closest('[data-nc-delete]');
    if (del) {
        const path = del.dataset.ncDelete;
        const name = path.split('/').pop();
        // What losing this one file means, in K's words.
        const what = /(^|\/)kachat-contacts\.json$/i.test(path)
            ? ' K loses its contacts backup until it saves it again.'
            : /portfolio/i.test(path) && /\.json$/i.test(path)
              ? ' K loses its portfolio backup until it saves it again.'
              : /(^|\/)kachat-backup\.json$/i.test(path)
                ? ' K loses this backup until it saves it again.'
                : '';
        const link = del.dataset.ncDeleteShared ? ' Its link stops working for everyone who has it, including in chats already sent.' : '';
        const sure = await askConfirm(
            `Delete ${name}?\n\nIt is deleted for good: it does not go to Nextcloud's trash, and it cannot be got back.${what}${link}`,
        );
        if (!sure) return;
        del.disabled = true;
        try {
            await api(`/api/nextcloud/accounts/${encodeURIComponent(del.dataset.ncDeleteUser)}/file?path=${encodeURIComponent(path)}`, { method: 'DELETE' });
            toast(`Deleted ${name}.`);
        } catch (e) {
            toast(e.message, 'bad');
            del.disabled = false;
            return;
        }
        loadNextcloudFiles();
        loadNextcloud();
        return;
    }
    const download = event.target.closest('[data-nc-download]');
    if (download) {
        // The panel answers it as an attachment, so this saves and stays put.
        Object.assign(document.createElement('a'), { href: download.dataset.ncDownload, download: '' }).click();
        return;
    }
    const unshare = event.target.closest('[data-nc-unshare]');
    if (unshare) {
        const user = $('nc-media-pick').value || ncAccount;
        const sure = await askConfirm(
            `Stop sharing ${unshare.dataset.ncUnshareName}?\n\nThe link stops working for everyone who has it, including in chats already sent. The file itself stays in the account.`,
        );
        if (!sure) return;
        try {
            await api(`/api/nextcloud/accounts/${encodeURIComponent(user)}/shares/${unshare.dataset.ncUnshare}`, { method: 'DELETE' });
            toast('No longer shared.');
        } catch (e) {
            toast(e.message, 'bad');
        }
        return loadNextcloudMedia();
    }
    const quota = event.target.closest('[data-nc-quota]');
    if (quota) {
        const user = quota.dataset.ncQuota;
        const value = document.querySelector(`[data-nc-quota-input="${CSS.escape(user)}"]`).value.trim() || 'none';
        try {
            await api(`/api/nextcloud/accounts/${encodeURIComponent(user)}/quota`, { method: 'PUT', body: { quota: value } });
            toast('Saved.');
        } catch (e) {
            toast(e.message, 'bad');
        }
        return loadNextcloud();
    }
    const removeUser = event.target.closest('[data-nc-remove-user]');
    if (removeUser) {
        const user = removeUser.dataset.ncRemoveUser;
        const sure = await askConfirm(
            `Remove the account ${user}?\n\nEverything in it goes: its photos, videos, voice messages and contacts backup. Every link it shared stops working, and K signed in with it is signed out.`,
        );
        if (!sure) return;
        try {
            await api(`/api/nextcloud/accounts/${encodeURIComponent(user)}`, { method: 'DELETE' });
            toast(`Removed ${user}.`);
        } catch (e) {
            toast(e.message, 'bad');
        }
        return loadNextcloud();
    }
});

$('nc-pw-go').addEventListener('click', async () => {
    const name = $('nc-pw-name').value.trim() || 'K';
    const box = $('nc-pw-new');
    $('nc-pw-go').disabled = true;
    try {
        const r = await api(`/api/nextcloud/accounts/${encodeURIComponent(ncAccount)}/app-passwords`, { method: 'POST', body: { name } });
        box.hidden = false;
        box.innerHTML = `<p><strong>App password for ${escapeHtml(r.name)}</strong>. Copy it into the app now: it is shown only this once.</p>
            <div class="nc-field-row"><span class="nc-field">Password</span><code>${escapeHtml(r.password)}</code>${ncCopy(r.password)}</div>`;
        $('nc-pw-name').value = '';
    } catch (e) {
        toast(e.message, 'bad');
    }
    $('nc-pw-go').disabled = false;
    loadNextcloud();
});

$('nc-new-user-go').addEventListener('click', async () => {
    const username = $('nc-new-user').value.trim();
    if (!username) return toast('Type a username first.', 'bad');
    $('nc-new-user-go').disabled = true;
    try {
        await api('/api/nextcloud/accounts', { method: 'POST', body: { username } });
        toast(`Made ${username}.`);
        $('nc-new-user').value = '';
        ncAccount = username.toLowerCase();
    } catch (e) {
        toast(e.message, 'bad');
    }
    $('nc-new-user-go').disabled = false;
    loadNextcloud();
});

// ----------------------------------------------------------- kachat panel ---

/**
 * The indexer's dashboard, native to this panel.
 *
 * The indexer is the engine and this is the interface to it. Everything here
 * goes through the manager's /kachat proxy, because the indexer binds its admin
 * API to loopback inside its own container and nothing outside can dial it.
 *
 * Every screen has to cope with the indexer not being there: it can be switched
 * off, still compiling on a first run, or up but not yet caught up with the
 * chain. None of those are errors worth shouting about, so they all render as a
 * quiet "not running yet" rather than a failure.
 */

// The chat metrics worth showing as tiles, in reading order. Anything the
// indexer reports that is not named here still appears, folded away below.
// Four, not eight. Eight wrapped to two rows on anything but a wide window and
// made this the one KaChat panel that would not fit a screen. The rest are not
// lost: everything the indexer reports that is not named here is under the fold
// below, which is where the sent/received breakdowns and the counters live.
const CHAT_HEADLINE = [
    ['contextual_messages', 'direct messages'],
    ['handshakes_by_sender', 'handshakes'],
    ['payments_by_sender', 'payments'],
    ['group_messages', 'group messages'],
];

class IndexerDown extends Error {}

const kachatBase = () => (networkView === 'testnet' ? '/kachat-testnet/api/' : '/kachat/api/');

// What a dropped read rejects with, for a caller that asked for it ({ onSwitch: 'reject' }).
class ViewSwitched extends Error {}

/**
 * `work`, or the next network switch, whichever comes first: whatever waits on the other
 * network's answers, the indexer poll above all, stops waiting. Each call waits on a promise
 * of its own, dropped once it settles. One shared promise gained a reaction from every
 * 8-second poll and kept them all until the next switch, about 6 MB over a day.
 * (viewWaiters is declared by networkView.)
 */
function untilViewSwitch(work) {
    let resolve;
    const switched = new Promise((r) => (resolve = r));
    viewWaiters.add(resolve);
    return Promise.race([work, switched]).finally(() => viewWaiters.delete(resolve));
}
function signalViewSwitch() {
    for (const resolve of viewWaiters) resolve();
    viewWaiters.clear();
}

/**
 * The indexer on screen. A read whose answer (or error) arrives after the network was switched
 * is dropped, never settling, so no loader draws the other network's data on this one or
 * keeps it to save there (a late channel list, Saved to the wrong indexer). A caller that
 * must go on afterwards (a poller under noOverlap, which would otherwise never tick again)
 * passes { onSwitch: 'reject' } and gets a ViewSwitched error instead. Writes settle as
 * usual: whoever clicked is told how it went. So do downloads: an export was asked for one
 * network and finishes for it, or its bar would spin for good.
 */
async function kachat(path, opts = {}) {
    const base = kachatBase();
    const read = (opts.method ?? 'GET') === 'GET' && !opts.raw;
    const dropped = () => read && kachatBase() !== base;
    const drop = () =>
        opts.onSwitch === 'reject' ? Promise.reject(new ViewSwitched('The network was switched.')) : new Promise(() => {});
    try {
        const out = await kachatAt(base, path, opts);
        return dropped() ? drop() : out;
    } catch (e) {
        if (dropped()) return drop();
        throw e;
    }
}

async function kachatAt(base, path, { method = 'GET', body, raw = false } = {}) {
    // When the container is not there, the proxy still spends five seconds
    // failing to resolve its hostname before giving up. We already know the
    // answer, so do not make anyone wait for it.
    if (appsState && !kachatRunning()) throw new IndexerDown('The indexer is not running.');

    // The Testnet view talks only to the testnet indexer's admin API. A read that hangs gives up:
    // the poll waits for its reads, and with none ever ending it would stop, while each one
    // held one of the browser's six connections to this panel. Writes and downloads may
    // take as long as they take.
    const res = await fetch(`${base}${path}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
        signal: method === 'GET' && !raw ? AbortSignal.timeout(30_000) : undefined,
    }).catch((e) => {
        throw e?.name === 'TimeoutError' ? new Error('The indexer did not answer within 30 seconds.') : e;
    });
    if (res.status === 502) throw new IndexerDown('The indexer is not answering yet.');
    if (raw) {
        if (!res.ok) throw new Error(res.statusText);
        return res;
    }
    let data = {};
    try {
        data = await res.json();
    } catch (e) {
        // An empty body is no answer. A body cut off by the 30-second limit is a failure: read
        // as {}, it was a success saying "Nobody is blocked".
        if (e?.name === 'TimeoutError') throw new Error('The indexer did not answer within 30 seconds.');
        if (e?.name === 'AbortError') throw e;
    }
    if (!res.ok) {
        const err = new Error(data.error || res.statusText);
        err.status = res.status;
        throw err;
    }
    return data;
}

// --- formatting ---

const kAge = (ms) => {
    if (ms == null || ms < 0) return '–';
    const s = Math.floor(ms / 1000);
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
    return `${Math.floor(s / 86_400)}d ago`;
};
const kTime = (ms) => (ms ? new Date(ms).toLocaleString() : '–');
const kBytes = (b) => {
    if (!b) return '–';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let n = b;
    while (n >= 1024 && i < units.length - 1) {
        n /= 1024;
        i += 1;
    }
    return `${n.toFixed(1)} ${units[i]}`;
};
const kDot = (status) =>
    status === 'healthy' ? 'ok' : ['lagging', 'starting', 'catching_up', 'degraded'].includes(status) ? 'warn' : 'bad';
const kWords = (s) => String(s || '').replace(/_/g, ' ');
const kTile = (label, value, cls = '') =>
    `<div class="stat"><span class="${cls}">${escapeHtml(String(value))}</span><small>${escapeHtml(label)}</small></div>`;

/** One service square: a bold online/down dot, the name, then its state. */
const svcTile = (name, dotClass, label) =>
    `<div class="svc-card"><span class="svc-dot ${dotClass}"></span><div class="svc-meta"><strong>${escapeHtml(name)}</strong><small>${escapeHtml(label)}</small></div></div>`;

const svcLabel = (status, detail) => kWords(status) + (detail ? `, ${detail}` : '');

/**
 * The translation engine as a service square. It is a container the panel runs,
 * not something the indexer reports, so its state and uptime come from the
 * panel's own view of it.
 */
async function translateTile() {
    const { engine: e = {} } = await api('/api/kachat/translate');
    const dot = !e.installed ? '' : e.running ? 'ok' : 'bad';
    const label = !e.installed
        ? 'not installed'
        : !e.running
          ? 'stopped'
          : e.startedAt
            ? `up ${fmtDuration(e.startedAt)}`
            : 'running';
    return svcTile('Translation', dot, label);
}

/** Turns the chat indexer's nested metrics object into flat label/value pairs. */
function kFlatten(obj, prefix = '') {
    let out = [];
    for (const [k, v] of Object.entries(obj || {})) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === 'object' && !Array.isArray(v)) out = out.concat(kFlatten(v, key));
        else out.push([key, Array.isArray(v) ? v.join(', ') : v]);
    }
    return out;
}
const kPretty = (k) => String(k).replace(/[._]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

/** Long hashes get shortened; the full value stays in the tooltip. */
function kMetric(v) {
    if (v === null || v === undefined || v === '') return '–';
    if (typeof v === 'number') return v.toLocaleString();
    const s = String(v);
    if (/^\d+$/.test(s)) return Number(s).toLocaleString();
    if (s.length > 20 && !s.includes(' ')) return `${s.slice(0, 10)}…${s.slice(-6)}`;
    return s;
}

/** Shows a result box, in its "this went wrong" colours when it did. */
function kResult(id, text, bad = false) {
    const node = $(id);
    node.hidden = false;
    node.className = `verdict ${bad ? 'bad' : ''}`;
    node.textContent = text;
}

// --- loaders ---

const kachatRunning = () =>
    networkView === 'testnet'
        ? Boolean(serviceState?.['kachat-testnet']?.running)
        : Boolean(appsState?.apps?.kachat?.container?.running);

// ---- The testnet-10 indexer in the Indexer tab ----------------------------------
let testnetIndexerUpdate = null;

function renderTestnetIndexerState() {
    const unit = serviceState?.['kachat-testnet'] ?? {};
    const badge = $('kachat-state');
    if (badge) {
        badge.textContent = !unit.installed ? 'not installed' : unit.running ? 'running' : 'stopped';
        badge.className = `tag ${!unit.installed ? 'off' : unit.running ? 'ok' : ''}`;
    }
    const notice = $('kachat-notice');
    if (notice) {
        notice.hidden = Boolean(unit.running);
        notice.className = 'verdict';
        notice.textContent = !unit.installed
            ? 'The testnet indexer is not installed yet.'
            : 'The testnet indexer is not running. Its switch in the sidebar starts it.';
    }
    const build = $('kachat-build');
    const built = testnetIndexerUpdate?.built;
    if (build) {
        build.textContent = built?.sha
            ? `Testnet indexer built from ${String(built.sha).slice(0, 7)} on ${new Date(built.builtAt).toLocaleString()}`
            : 'Testnet indexer: no build recorded yet (check for updates).';
    }
}

async function loadTestnetIndexerUpdate() {
    if (networkView !== 'testnet') return;
    const status = $('kachat-update-status');
    setUpdateStatus(status, 'checking', 'Checking K-Digital-Freedom-Indexer…');
    try {
        const r = await api('/api/kachat-testnet/update');
        // Switched to mainnet meanwhile: this answer would enable Update for the mainnet indexer.
        if (networkView !== 'testnet') return;
        testnetIndexerUpdate = r;
        renderTestnetIndexerState();
        $('kachat-update').disabled = !r.updateAvailable || !r.state?.installed;
        if (r.error) setUpdateStatus(status, 'error', r.error);
        else if (r.updateAvailable) {
            setUpdateStatus(status, 'available', `${r.repo}@${r.ref} has ${r.latest.shortSha}: ${r.latest.message}`);
        } else setUpdateStatus(status, 'current', `Up to date with ${r.repo}@${r.ref} (${r.latest?.shortSha ?? '?'}).`);
    } catch (e) {
        if (networkView === 'testnet') setUpdateStatus(status, 'error', e.message);
    }
}

// In the Testnet view the Indexer's Check / Update buttons act on the testnet indexer.
// Capture phase, so the mainnet handlers on the buttons never see these clicks.
document.addEventListener(
    'click',
    async (event) => {
        if (networkView !== 'testnet') return;
        const id = event.target?.closest?.('button')?.id;
        if (id !== 'kachat-check' && id !== 'kachat-update' && id !== 'kachat-rebuild') return;
        event.stopPropagation();
        event.preventDefault();
        if (id === 'kachat-check') return void loadTestnetIndexerUpdate();
        if (id === 'kachat-update') {
            if (!await askConfirm('Update the testnet-10 indexer?\n\nIt rebuilds K-Digital-Freedom-Indexer and recreates only the testnet indexer. Indexed data is kept.')) return;
            return void queueAction({
                title: 'Updating the testnet indexer',
                request: (headers) => api('/api/kachat-testnet/update', { method: 'POST', headers }),
                onEnd: () => loadTestnetIndexerUpdate(),
            });
        }
    },
    true,
);

// The kinds after kchat:1:, grouped the way people think of them; anything else is "other".
const KACHAT_TX_GROUPS = [
    ['private chats', ['comm', 'dm', 'handshake', 'self_stash']],
    ['group chats', ['gcomm', 'gctl']],
    ['public chats', ['bcast']],
    ['payments', ['pay']],
    // Every Posts op the indexer reads (kasia-indexer FOREIGN_KACHAT_OPS), tips apart (KQS-030).
    ['Posts', ['post', 'reply', 'quote', 'unquote', 'vote', 'upvote', 'downvote', 'follow', 'unfollow', 'block', 'unblock', 'edit', 'delete', 'poll', 'pollvote', 'broadcast']],
    ['tips', ['tip']],
    ['usernames', ['name', 'offer', 'prices']],
    ['profiles', ['profile']],
];

function kachatDayBreakdown(d) {
    const by = { ...(d.by_kind ?? {}) };
    const parts = [];
    for (const [label, kinds] of KACHAT_TX_GROUPS) {
        const n = kinds.reduce((sum, k) => sum + (by[k] ?? 0), 0);
        for (const k of kinds) delete by[k];
        if (n) parts.push(`${fmtNum(n)} ${label}`);
    }
    const other = Object.values(by).reduce((a, b) => a + b, 0);
    if (other) parts.push(`${fmtNum(other)} other`);
    const since = d.since ? ` (counting since ${new Date(d.since).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })})` : '';
    return (parts.join(', ') || 'none yet') + since;
}

/** The hero's chips: health and freshness, read on every Indexer subtab. */
async function loadKachatHealth() {
    const dot = $('kachat-hero-dot');
    try {
        const health = await kachat('health');
        $('kachat-health-tag').textContent = kWords(health.status) || 'unknown';
        dot.className = `svc-dot ${kDot(health.status)}`;
        $('kachat-lag').textContent = kAge(health.node_lag_ms);
        $('kachat-newest-tx').textContent = kTime(health.newest_transaction_time);
        $('kachat-newest-content').textContent = kTime(health.newest_content_time);
    } catch (e) {
        $('kachat-health-tag').textContent = e instanceof IndexerDown ? 'not running' : 'error';
        dot.className = 'svc-dot bad';
    }
}

async function loadKachatOverview() {

    // Services: the indexer's own subservices, plus the translation engine the
    // panel runs alongside it. The dot carries online/down; the name leads.
    let tiles = [];
    try {
        const services = await kachat('services');
        tiles = services.map((s) => svcTile(s.name, kDot(s.status), svcLabel(s.status, s.detail)));
    } catch {
        /* indexer down; the translation tile below still stands on its own */
    }
    try {
        tiles.push(await translateTile());
    } catch {
        /* leave translation out rather than block the rest */
    }
    $('kachat-services').innerHTML = tiles.length ? tiles.join('') : '<p class="muted">Waiting for the indexer.</p>';

    try {
        const s = await kachat('stats');
        let cm = {};
        try {
            const d = await kachat('chat-metrics');
            if (d?.reachable) cm = d.metrics || {};
        } catch {
            /* the chat indexer is a separate process and may lag behind */
        }

        // The headline figures. ingest_last_60m counts transactions the block
        // ingester stored in the last hour, so it sits at zero while the ingest
        // is still backfilling history and only becomes a live rate once it has
        // caught up with the tip.
        $('kachat-hour').textContent = fmtNum(s.ingest_last_60m);
        // Every KaChat transaction of the last 24 hours, by kind (the word after kchat:1:),
        // grouped for reading. An indexer from before this leaves it blank.
        const d = s.tx_24h;
        $('kachat-day').textContent = d ? fmtNum(d.total) : '–';
        $('kachat-day-detail').textContent = !d ? 'Update the indexer to count these.' : kachatDayBreakdown(d);
        $('kachat-5m').textContent = fmtNum(s.ingest_last_5m);
        $('kachat-messages').textContent = fmtNum(cm.contextual_messages ?? 0);
        $('kachat-blocks').textContent = fmtNum(cm.blocks_processed ?? 0);

        $('kachat-jump-kaposts').textContent = fmtNum(s.posts ?? 0);
        $('kachat-jump-bcast').textContent = fmtNum(s.bcast_total ?? 0);
        $('kachat-jump-chats').textContent = fmtNum((cm.contextual_messages ?? 0) + (cm.group_messages ?? 0));
        $('kachat-jump-chats-sub').textContent = `${fmtNum(cm.group_messages ?? 0)} of them in groups`;

        $('kachat-stats').innerHTML = [
            ['posts', s.posts],
            ['replies', s.replies],
            ['quotes', s.quotes],
            ['reposts', s.reposts],
            ['upvotes', s.upvotes],
            ['downvotes', s.downvotes],
            ['follows', s.follows],
            ['blocks', s.blocks],
            ['mentions', s.mentions],
            ['hashtags', s.hashtags],
        ]
            .map(([label, v]) => kTile(label, fmtNum(v)))
            .join('');

        $('kachat-activity').innerHTML = [
            ['direct messages', fmtNum(cm.contextual_messages ?? 0)],
            ['handshakes', fmtNum(cm.handshakes_by_sender ?? 0)],
            ['payments', fmtNum(cm.payments_by_sender ?? 0)],
            ['group messages', fmtNum(cm.group_messages ?? 0)],
            ['public chats, 30 days', fmtNum(s.bcast_total)],
            ['indexed last 5 min', fmtNum(s.ingest_last_5m)],
            ['chat store', kBytes(s.chat_store_bytes ?? 0)],
            ['Posts database', kBytes(s.db_size_bytes)],
        ]
            .map(([label, v]) => kTile(label, v, 'small'))
            .join('');
    } catch {
        $('kachat-stats').innerHTML = '';
        $('kachat-activity').innerHTML = '';
    }
}

// Inline trash-can icon for per-row delete buttons.
const TRASH_SVG =
    '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2m2 0v14a1 1 0 01-1 1H6a1 1 0 01-1-1V6"/><path d="M10 11v6M14 11v6"/></svg>';

// "Recently indexed" is a numbered pager: 25 rows a page, click a page number to
// jump anywhere in the whole k_contents index. The admin API returns {total, items}
// for a given offset, so `total` tells us how many page buttons to show.
const KAPOSTS_PAGE = 25;
let kapostsPage = { page: 1, total: 0 };

// The paged lists (Recently indexed, Scheduled posts, Public chat history) draw only their newest
// request's answer. The poll re-reads the page it started on, so its answer landing after a page
// click used to put that page back.
const listSeq = { recent: 0, sched: 0, bcast: 0 };

/** Starts a request on one list; what it returns says whether that request is still the newest. */
function newestRequest(list) {
    const seq = ++listSeq[list];
    return () => listSeq[list] === seq;
}

/**
 * Numbered page buttons: first, last, and the current page ±2, with … for the gaps, then the
 * count. Each button carries its page number in `attr` (a data- attribute name).
 */
function numberedPager({ page: cur, total, per, attr, noun = 'item' }) {
    if (total === 0) return '';
    const pages = Math.max(1, Math.ceil(total / per));
    const want = new Set([1, pages, cur, cur - 1, cur - 2, cur + 1, cur + 2]);
    const shown = [...want].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);

    const btn = (n, label, extra = '') => `<button type="button" class="ghost mini" ${attr}="${n}" ${extra}>${label}</button>`;

    let html = btn(Math.max(1, cur - 1), '←', cur === 1 ? 'disabled' : '');
    let prev = 0;
    for (const n of shown) {
        if (n - prev > 1) html += '<span class="muted" style="padding:0 2px">…</span>';
        html += n === cur ? btn(n, String(n), 'aria-current="page" style="font-weight:700;text-decoration:underline"') : btn(n, String(n));
        prev = n;
    }
    html += btn(Math.min(pages, cur + 1), '→', cur === pages ? 'disabled' : '');
    html += `<span class="muted" style="margin-left:8px">${fmtNum(total)} ${noun}${total === 1 ? '' : 's'}</span>`;
    return html;
}

function renderRecentPager() {
    const pager = $('kachat-recent-pager');
    if (!pager) return;
    pager.innerHTML = numberedPager({ ...kapostsPage, per: KAPOSTS_PAGE, attr: 'data-recent-page' });
}

function renderRecentRows(rows) {
    const tbody = $('kachat-recent');
    tbody.innerHTML = rows.length
        ? rows
              .map(
                  (r) => `<tr>
                    <td><button type="button" class="ghost mini danger" data-kachat-del-content="${escapeHtml(
                        r.transaction_id,
                    )}" title="Delete this item" aria-label="Delete this item">${TRASH_SVG}</button></td>
                    <td class="muted" title="${escapeHtml(kTime(r.timestamp))}">${escapeHtml(
                        kAge(Date.now() - r.timestamp),
                    )}</td>
                    <td>${escapeHtml(r.content_type)}</td>
                    ${addrCell(pubkeyAddress(r.sender_pubkey) || null)}
                    <td>${escapeHtml(r.preview) || '<span class="muted">–</span>'}</td>
                  </tr>`,
              )
              .join('')
        : '<tr><td colspan="5" class="muted">Nothing indexed yet.</td></tr>';
}

async function loadRecentPage(page) {
    const newest = newestRequest('recent');
    const offset = (page - 1) * KAPOSTS_PAGE;
    let res;
    try {
        res = await kachat(`moderation/recent?limit=${KAPOSTS_PAGE}&offset=${offset}`);
    } catch (e) {
        // An older request's failure says nothing about the page now on screen.
        if (newest()) throw e;
        return;
    }
    if (!newest()) return;
    // New API returns {total, items}; tolerate the old bare-array shape until the indexer is updated
    // (then there is just one page).
    const items = Array.isArray(res) ? res : res.items || [];
    const total = Array.isArray(res) ? items.length : res.total || 0;
    renderRecentRows(items);
    kapostsPage.page = page;
    kapostsPage.total = total;
    renderRecentPager();
}

/**
 * The 8-second poll reloads the page being read. Page 1 again only on opening the sub-tab and
 * on Refresh (`fromStart`); a page the list has since shrunk below goes to its last one.
 */
async function loadKachatKaposts({ fromStart = false } = {}) {
    if (fromStart) kapostsPage = { page: 1, total: 0 };
    try {
        await loadRecentPage(kapostsPage.page);
        const pages = Math.max(1, Math.ceil(kapostsPage.total / KAPOSTS_PAGE));
        if (kapostsPage.page > pages) await loadRecentPage(pages);
    } catch (e) {
        $('kachat-recent').innerHTML = `<tr><td colspan="5" class="muted">${
            e instanceof IndexerDown ? 'The indexer is not running.' : 'Could not load.'
        }</td></tr>`;
        $('kachat-recent-pager').innerHTML = '';
    }
}

// Scheduled posts: signed transactions K left with the indexer to broadcast at `not_before`.
// Read only. Only the author can cancel one, by signing the cancel in K.
const SCHED_PAGE = 25;
let schedPage = { page: 1, total: 0 };
const SCHED_STATUS = {
    scheduled: ['Waiting', 'warn'],
    // Claimed by the scheduler and being relayed to the node; it lasts seconds.
    submitting: ['Sending', 'warn'],
    submitted: ['Sent', 'ok'],
    failed: ['Failed', 'bad'],
    cancelled: ['Cancelled', 'off'],
};

const kUntil = (ms) => {
    const s = Math.floor(ms / 1000);
    if (s < 60) return 'due now';
    if (s < 3600) return `in ${Math.floor(s / 60)}m`;
    if (s < 86_400) return `in ${Math.floor(s / 3600)}h`;
    return `in ${Math.floor(s / 86_400)}d`;
};

function renderSchedRows(rows) {
    const tbody = $('kachat-sched-rows');
    const now = Date.now();
    tbody.innerHTML = rows.length
        ? rows
              .map((r) => {
                  const [label, cls] = SCHED_STATUS[r.status] || [r.status, 'off'];
                  // Waiting or sending: when it is due. Finished: when it went (or was due).
                  const pending = r.status === 'scheduled' || r.status === 'submitting';
                  const at = pending ? r.not_before : r.submitted_at || r.not_before;
                  const when = pending ? kUntil(r.not_before - now) : kAge(now - at);
                  const text = String(r.post_content ?? '');
                  const preview = text.length > 200 ? `${text.slice(0, 200)}…` : text;
                  return `<tr>
                    <td class="muted sched-due" title="${escapeHtml(kTime(at))}">${escapeHtml(when)}</td>
                    <td><span class="tag ${cls}">${escapeHtml(label)}</span></td>
                    ${addrCell(pubkeyAddress(r.sender_pubkey) || null)}
                    <td class="sched-post" title="${escapeHtml(r.tx_id)}">${escapeHtml(preview) || '<span class="muted">–</span>'}${
                        r.error ? `<div class="muted">${escapeHtml(r.error)}</div>` : ''
                    }</td>
                  </tr>`;
              })
              .join('')
        : '<tr><td colspan="4" class="muted">No scheduled posts.</td></tr>';
}

function renderSchedCounts(counts = {}) {
    const all = Object.values(counts).reduce((a, n) => a + (Number(n) || 0), 0);
    for (const opt of $('kachat-sched-status').options) {
        const name = opt.value === 'all' ? 'All' : SCHED_STATUS[opt.value][0];
        const n = opt.value === 'all' ? all : counts[opt.value] || 0;
        opt.textContent = `${name} (${fmtNum(n)})`;
    }
}

async function loadSchedPage(page) {
    const newest = newestRequest('sched');
    const status = $('kachat-sched-status').value;
    const offset = (page - 1) * SCHED_PAGE;
    let res;
    try {
        res = await kachat(`scheduled-posts?status=${status}&limit=${SCHED_PAGE}&offset=${offset}`);
    } catch (e) {
        if (newest()) throw e;
        return;
    }
    if (!newest()) return;
    renderSchedRows(res.items || []);
    renderSchedCounts(res.counts);
    schedPage = { page, total: res.total || 0 };
    $('kachat-sched-pager').innerHTML = numberedPager({ ...schedPage, per: SCHED_PAGE, attr: 'data-sched-page', noun: 'post' });
}

async function loadKachatScheduled({ fromStart = false } = {}) {
    if (fromStart) schedPage = { page: 1, total: 0 };
    try {
        await loadSchedPage(schedPage.page);
        const pages = Math.max(1, Math.ceil(schedPage.total / SCHED_PAGE));
        if (schedPage.page > pages) await loadSchedPage(pages);
    } catch (e) {
        $('kachat-sched-rows').innerHTML = `<tr><td colspan="4" class="muted">${
            e instanceof IndexerDown
                ? 'The indexer is not running.'
                : e.status === 404
                  ? 'This indexer version cannot list scheduled posts yet. Update the indexer under Updates once a version that can is out.'
                  : 'Could not load.'
        }</td></tr>`;
        $('kachat-sched-pager').innerHTML = '';
    }
}

/**
 * The tracked-channel list.
 *
 * Three states the indexer distinguishes, and the wording has to keep them
 * apart because two of them look like "off":
 *
 *   key absent   -> whatever set it ships with
 *   key present  -> exactly that list
 *   present, empty -> nothing at all
 *
 * Separately, the Index broadcasts switch decides whether any of it runs. So a
 * full list with the switch off stores nothing either, and that is not the same
 * as an empty list.
 */
let channelState = { tracked: [], defaults: [], deleted: [], configured: false };

const CHANNEL_RE = /^[a-z0-9][a-z0-9._-]{0,35}$/;

// Rooms Arcade plays over rather than rooms people chat in. Their cards are on the Arcade tab,
// not among the public chats. Untracked, the games are never recorded and the boards stay empty.
const GAME_CHANNELS = {
    'chess-arena': '1v1 games and tournaments',
    'chess-bots': 'games against the bots',
    'kplay-arcade': 'every Arcade game',
};

/**
 * Reads the channel counts and the tracked list into channelState, for Public chats and for
 * Arcade's Game rooms. False when the indexer did not answer.
 */
async function loadChannelState() {
    // Every write below goes to channelState, which a switch replaces with the new network's.
    // A read answered after one is the old network's, and so is anything it would write: null
    // tells the caller to draw nothing.
    const view = networkView;
    let counts = {};
    let total = 0;
    try {
        const stats = await kachat('stats');
        if (networkView !== view) return null;
        counts = Object.fromEntries((stats.bcast_by_channel || []).map((c) => [c.channel, c.count]));
        total = stats.bcast_total ?? 0;
    } catch {
        /* the list still renders; the counts are the part that is missing */
    }
    if (networkView !== view) return null;

    try {
        const settings = await kachat('settings');
        if (networkView !== view) return null;

        // An indexer built before this feature answers without these fields at
        // all. It still tracks the set it was built with, in code, so reporting
        // "none tracked" would be the opposite of the truth.
        if (!Array.isArray(settings.available_broadcast_channels)) {
            channelState = { tracked: [], defaults: [], deleted: [], configured: false, unsupported: true, counts, total };
            return true;
        }
        channelState.unsupported = false;
        // An indexer with its own Arcade switch follows the game rooms by that switch alone,
        // whatever this list says; an older one follows them only while they are on it.
        channelState.kaplaySwitch = 'feature_kaplay' in settings;
        channelState.defaults = settings.available_broadcast_channels || [];
        // "" and absent both arrive as an empty string, so the flag distinguishes
        // "not configured" from "configured to nothing" the way the indexer does.
        channelState.configured = typeof settings.broadcast_channels === 'string' && settings.broadcast_channels.length > 0;
        // The 8-second refresh comes through here too. A list with unsaved changes on it stays
        // as the user left it, or Save would send the server's list straight back.
        if (!channelState.dirty) {
            channelState.tracked = channelState.configured
                ? settings.broadcast_channels.split(/\s+/).filter(Boolean)
                : [...channelState.defaults];
        }
    } catch {
        return networkView === view ? false : null;
    }
    // Rooms deleted from the cards are kept by the panel, not the indexer. Unreadable, nothing is
    // hidden, which only shows a deleted room again.
    if (!channelState.dirty) {
        try {
            const deleted = (await api(`/api/kachat/deleted-channels?net=${view}`)).channels ?? [];
            if (networkView === view) channelState.deleted = deleted;
        } catch {
            /* keeps the last list read */
        }
    }
    if (networkView !== view) return null;
    channelState.counts = counts;
    channelState.total = total;
    return true;
}

async function loadKachatBroadcasts() {
    const loaded = await loadChannelState();
    if (loaded === null) return;
    if (!loaded) {
        $('kachat-channels').innerHTML = '<p class="muted">The indexer is not answering.</p>';
        return;
    }
    if (channelState.unsupported) {
        $('kachat-channels-tag').textContent = 'not configurable';
        $('kachat-channels-tag').className = 'tag';
        $('kachat-channels').innerHTML =
            '<p class="verdict">This indexer is older than per-channel tracking, so it follows the ' +
            'channels it was built with and they cannot be changed from here. Update it under the ' +
            'Updates tab to choose between them.</p>';
        $('kachat-channel-new').disabled = true;
        $('kachat-channel-add').disabled = true;
        return;
    }
    $('kachat-channel-new').disabled = false;
    $('kachat-channel-add').disabled = false;
    setChannelsDirty(!!channelState.dirty);
    renderChannels(channelState.counts, channelState.total);
    renderChannelSelects();
    await loadBroadcastRows();
}

/** Arcade's poll: only the channel state its Game rooms card needs. */
async function loadKaplayRooms() {
    const loaded = await loadChannelState();
    if (loaded === null) return;
    if (!loaded) {
        $('kaplay-rooms').innerHTML = '<p class="muted">The indexer is not answering.</p>';
        for (const id of ['kaplay-rooms-off', 'kaplay-rooms-save-row', 'kaplay-rooms-note']) $(id).hidden = true;
        return;
    }
    setChannelsDirty(!!channelState.dirty);
    renderKaplayRooms();
}

function renderChannels(counts, total) {
    // Three things get a card, all of them switched off unless tracked:
    //
    //   tracked   what the indexer is collecting.
    //   stored    a channel with rows that is no longer tracked. The count is
    //             real and feeds the total, so dropping it would make the total
    //             look wrong.
    //   offered   a channel the indexer ships as a default, shown switched off
    //             so it can be turned on without knowing its name.
    // Any of them can be deleted, which takes it off the list and hides its card. Its stored
    // messages stay (the total still counts them) and can be cleared from the Delete tab.
    // Whatever the Public chats cards show, the Game rooms on the Arcade tab follow the same list.
    renderKaplayRooms();

    const names = [
        ...new Set([...channelState.tracked, ...Object.keys(counts), ...channelState.defaults]),
    ]
        .filter((c) => !GAME_CHANNELS[c] && (channelState.tracked.includes(c) || !channelState.deleted.includes(c)))
        .sort();
    // The indexer's total counts the game rooms too; their messages are moves, so they come off.
    const chatTotal = Math.max(0, total - Object.keys(GAME_CHANNELS).reduce((sum, c) => sum + (counts[c] || 0), 0));

    const tag = $('kachat-channels-tag');
    const n = channelState.tracked.filter((c) => !GAME_CHANNELS[c]).length;
    tag.textContent = n ? `${n} channel${n === 1 ? '' : 's'} indexed` : 'none indexed';
    tag.className = `tag ${n ? 'ok' : 'off'}`;

    const card = (name) => {
        const on = channelState.tracked.includes(name);
        return `<div class="channel-card${on ? '' : ' off'}${on ? '' : ' untracked'}">
          <div class="head">
            <span class="name" title="#${escapeHtml(name)}">#${escapeHtml(name)}</span>
            <label class="switch"><input type="checkbox" data-channel="${escapeHtml(name)}" aria-label="Track #${escapeHtml(name)}"${on ? ' checked' : ''}><span class="track"></span></label>
          </div>
          <div class="foot">
            <div class="count">${fmtNum(counts[name] || 0)}</div>
            <button type="button" class="drop" data-drop-channel="${escapeHtml(name)}" title="Delete" aria-label="Delete #${escapeHtml(name)}">${TRASH_SVG}</button>
          </div>
        </div>`;
    };

    // Anything this function appended last time. It is called on every poll and
    // again on every toggle, and insertAdjacentHTML does not replace: without
    // this, flipping two switches leaves two notices.
    document.getElementById('kachat-channels-none')?.remove();

    $('kachat-channels').innerHTML =
        names.map(card).join('') +
        `<div class="channel-card total">
           <div class="head"><span class="name">Total public chats</span></div>
           <div class="count">${fmtNum(chatTotal)}</div>
         </div>`;

    if (!n) {
        $('kachat-channels').insertAdjacentHTML(
            'afterend',
            '<p class="verdict bad" id="kachat-channels-none">Nothing is tracked, so no public chats are being stored at all.</p>',
        );
    }
}

/**
 * Arcade's game rooms. An indexer with the Arcade switch follows them by that switch alone, so
 * their cards only count; an older one follows them by the channel list, so each card has its
 * own switch, saved with that list. #kplay-arcade only shows there once it is on the list: such
 * an indexer never followed it.
 */
function renderKaplayRooms() {
    const box = $('kaplay-rooms');
    const off = $('kaplay-rooms-off');
    const note = $('kaplay-rooms-note');
    const saveRow = $('kaplay-rooms-save-row');
    if (channelState.unsupported) {
        box.innerHTML = '';
        off.hidden = saveRow.hidden = true;
        note.textContent =
            'This indexer is older than per-channel tracking, so it follows the game rooms it was built with. ' +
            'Update it under the Updates tab to choose.';
        note.hidden = false;
        return;
    }
    const counts = channelState.counts || {};
    const bySwitch = !!channelState.kaplaySwitch;
    const names = Object.keys(GAME_CHANNELS).filter(
        (c) => bySwitch || c !== 'kplay-arcade' || channelState.tracked.includes(c) || counts[c],
    );
    box.innerHTML = names
        .map((name) => {
            // By the switch, a card is not dimmed: the switch at the top says whether it is on.
            const on = bySwitch || channelState.tracked.includes(name);
            return `<div class="channel-card game${on ? '' : ' off'}">
              <div class="head">
                <span class="name" title="#${escapeHtml(name)}">#${escapeHtml(name)}</span>
                ${bySwitch ? '' : `<label class="switch"><input type="checkbox" data-channel="${escapeHtml(name)}" aria-label="Track #${escapeHtml(name)}"${on ? ' checked' : ''}><span class="track"></span></label>`}
              </div>
              <div class="count">${fmtNum(counts[name] || 0)}</div>
              <div class="kind">${escapeHtml(GAME_CHANNELS[name])}</div>
            </div>`;
        })
        .join('');

    // A chess room off the list is named on its own: the games just stop being recorded, with
    // nothing in K to say why.
    const gamesOff = bySwitch ? [] : names.filter((c) => c !== 'kplay-arcade' && !channelState.tracked.includes(c));
    off.hidden = !gamesOff.length;
    off.textContent = gamesOff.length
        ? `${gamesOff.map((c) => `#${c}`).join(' and ')} ${gamesOff.length === 1 ? 'is' : 'are'} off, so Arcade's ` +
          `${gamesOff.map((c) => GAME_CHANNELS[c]).join(' and ')} are not being recorded and those boards stay empty.`
        : '';
    saveRow.hidden = bySwitch;
    note.textContent = bySwitch
        ? 'These rooms follow the Index Arcade switch at the top of this tab.'
        : 'This indexer follows the game rooms by its channel list, so Save and apply sends the whole list, Public chats included.';
    note.hidden = false;
}

/** Marks the list as changed but not yet sent. */
function setChannelsDirty(dirty) {
    channelState.dirty = dirty;
    $('kachat-channels-dirty').hidden = !dirty;
    $('kaplay-rooms-dirty').hidden = !dirty;
}

/** Sends the list as it now stands. No restart; the indexer picks it up. */
async function saveChannels() {
    // Taken before the first wait: a switch during it replaces channelState with the new
    // network's, whose deleted rooms (often none) would then be saved there and this network's
    // never.
    const net = networkView;
    const tracked = [...channelState.tracked];
    const deleted = [...channelState.deleted];
    try {
        await kachat('settings', { method: 'POST', body: { broadcast_channels: tracked.join('\n') } });
        await api(`/api/kachat/deleted-channels?net=${net}`, { method: 'POST', body: { channels: deleted } });
        // Saved where it was asked. The page now shows the other network, so nothing on it changes.
        if (networkView !== net) {
            toast(`Channels saved on ${net === 'testnet' ? 'Testnet-10' : 'Mainnet'}.`);
            return;
        }
        channelState.configured = true;
        setChannelsDirty(false);
        // Counted the way the page counts them: public channels on their own, the Arcade's
        // game rooms apart, so the toast matches the "N channels indexed" tag. An indexer with
        // its own Arcade switch follows every game room by that switch, whatever the list says.
        const chats = tracked.filter((c) => !GAME_CHANNELS[c]).length;
        const games = channelState.kaplaySwitch
            ? $('kachat-tg-kaplay').checked
                ? Object.keys(GAME_CHANNELS).length
                : 0
            : tracked.filter((c) => GAME_CHANNELS[c]).length;
        const parts = [];
        if (chats) parts.push(`${chats} channel${chats === 1 ? '' : 's'}`);
        if (games) parts.push(`${games} game room${games === 1 ? '' : 's'}`);
        toast(
            parts.length
                ? `${parts.join(' and ')} indexed. Live within about fifteen seconds.`
                : 'No channels tracked, so nothing is being stored.',
            parts.length ? '' : 'bad',
        );
        if (activeSubtab('kachat') === 'kachat-kaplay') loadKaplayRooms();
        else loadKachatBroadcasts();
    } catch (e) {
        toast(e instanceof IndexerDown ? 'The indexer is not running.' : e.message, 'bad');
    }
}

$('kachat-channels-save').addEventListener('click', saveChannels);
$('kaplay-rooms-save').addEventListener('click', saveChannels);

// Toggling and removing change the list on screen; nothing is sent until Save
// and apply, which is why the unsaved marker exists.
function toggleChannel(event) {
    const channel = event.target.dataset?.channel;
    if (!channel) return;
    channelState.tracked = event.target.checked
        ? [...channelState.tracked, channel]
        : channelState.tracked.filter((c) => c !== channel);
    setChannelsDirty(true);
    renderChannels(channelState.counts, channelState.total);
}
$('kachat-channels').addEventListener('change', toggleChannel);
$('kaplay-rooms').addEventListener('change', toggleChannel);

$('kachat-channels').addEventListener('click', (event) => {
    const channel = event.target.closest('[data-drop-channel]')?.dataset.dropChannel;
    if (!channel) return;
    channelState.tracked = channelState.tracked.filter((c) => c !== channel);
    channelState.deleted = [...new Set([...channelState.deleted, channel])];
    setChannelsDirty(true);
    renderChannels(channelState.counts, channelState.total);
});

$('kachat-channel-add').addEventListener('click', () => {
    const box = $('kachat-channel-new');
    // The indexer lowercases and silently drops anything it does not like, so a
    // bad name would look added and never appear. Checked before it goes in.
    const name = box.value.trim().replace(/^#/, '').toLowerCase();
    if (!name) return;
    if (!CHANNEL_RE.test(name)) {
        return toast('Lowercase letters, digits, dots, dashes and underscores, up to 36 characters.', 'bad');
    }
    if (GAME_CHANNELS[name]) return toast(`#${name} is an Arcade game room. It is on the Arcade tab.`);
    if (channelState.tracked.includes(name)) return toast(`#${name} is already on the list.`);

    channelState.tracked = [...channelState.tracked, name];
    channelState.deleted = channelState.deleted.filter((c) => c !== name);
    box.value = '';
    setChannelsDirty(true);
    renderChannels(channelState.counts, channelState.total);
    toast(`#${name} added. Save and apply to start collecting it.`);
});

$('kachat-channel-new').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') $('kachat-channel-add').click();
});

/**
 * The two room pickers: every room that is tracked or still has messages stored, so a room
 * switched off (or an Arcade game room) can still be read and cleared.
 */
function renderChannelSelects() {
    const counts = channelState.counts || {};
    const rooms = [...new Set([...channelState.tracked, ...Object.keys(counts)])].sort();
    const options = rooms
        .map((c) => `<option value="${escapeHtml(c)}">#${escapeHtml(c)} (${fmtNum(counts[c] || 0)})</option>`)
        .join('');
    const feed = $('kachat-bcast-channel');
    const keep = feed.value;
    feed.innerHTML = `<option value="">All rooms (${fmtNum(channelState.total || 0)})</option>${options}`;
    if ([...feed.options].some((o) => o.value === keep)) feed.value = keep;
    // The Delete tab's picker: refreshed every few seconds, so it keeps what was picked.
    const purge = $('kachat-purge-channel');
    const picked = purge.value;
    purge.innerHTML = options;
    if ([...purge.options].some((o) => o.value === picked)) purge.value = picked;
}

// The public chat history pages 50 at a time, the way the Posts tab's "Recently indexed" does: the
// admin API answers {total, items} for an offset. An indexer from before that answers a bare
// array of its newest rows, which is shown as the one page it is.
const BCAST_PAGE = 50;
let bcastPage = { page: 1, total: 0 };

async function loadBroadcastRows(page = bcastPage.page) {
    // A newer page click or room pick has the list now, error or not.
    const newest = newestRequest('bcast');
    const channel = $('kachat-bcast-channel').value;
    const query = new URLSearchParams({ limit: String(BCAST_PAGE), offset: String((page - 1) * BCAST_PAGE) });
    if (channel) query.set('channel', channel);
    try {
        const res = await kachat(`broadcasts?${query}`);
        if (!newest()) return;
        const onePage = Array.isArray(res);
        const rows = onePage ? res : res.items || [];
        const total = onePage ? rows.length : res.total || 0;
        // A page the history has since shrunk below (rows deleted) goes to its last one.
        const pages = Math.max(1, Math.ceil(total / BCAST_PAGE));
        if (!onePage && page > pages) return loadBroadcastRows(pages);
        bcastPage = { page: onePage ? 1 : page, total };
        $('kachat-bcast-onepage').hidden = !onePage || rows.length < BCAST_PAGE;
        $('kachat-bcast-pager').innerHTML = onePage
            ? ''
            : numberedPager({ ...bcastPage, per: BCAST_PAGE, attr: 'data-bcast-page', noun: 'message' });
        $('kachat-bcast-rows').innerHTML = rows.length
            ? rows
                  .map(
                      (r) => `<tr>
                        <td><button type="button" class="ghost mini danger" data-kachat-del-bcast="${escapeHtml(
                            r.tx_id,
                        )}" title="Delete this message" aria-label="Delete this message">${TRASH_SVG}</button></td>
                        <td class="muted" title="${escapeHtml(kTime(r.timestamp))}">${escapeHtml(
                            kAge(Date.now() - r.timestamp),
                        )}</td>
                        <td>#${escapeHtml(r.channel)}</td>
                        ${addrCell(r.sender_address)}
                        <td>${escapeHtml(r.preview) || '<span class="muted">–</span>'}</td>
                      </tr>`,
                  )
                  .join('')
            : '<tr><td colspan="5" class="muted">Nothing here yet.</td></tr>';
    } catch (e) {
        if (!newest()) return;
        $('kachat-bcast-rows').innerHTML = `<tr><td colspan="5" class="muted">${
            e instanceof IndexerDown ? 'The indexer is not running.' : 'Could not load.'
        }</td></tr>`;
        $('kachat-bcast-pager').innerHTML = '';
    }
}

$('kachat-bcast-pager').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-bcast-page]');
    if (!btn || btn.disabled) return;
    const page = Number(btn.dataset.bcastPage);
    if (page && page !== bcastPage.page) loadBroadcastRows(page).catch(() => {});
});

/** The Chats tab's two halves read the same endpoint, differing only in what they show. */
async function loadKachatChat(kind) {
    const tag = $(kind === 'group' ? 'kachat-group-tag' : 'kachat-chat-tag');
    const grid = $(kind === 'group' ? 'kachat-group-tiles' : 'kachat-chat-tiles');
    if (kind === 'chat') loadKachatPersonal();
    if (kind === 'group') loadKachatGroupPersonal();
    try {
        const d = await kachat('chat-metrics');
        if (!d.reachable) {
            tag.textContent = 'not reachable';
            tag.className = 'tag off';
            grid.innerHTML =
                '<p class="muted">The chat indexer is not answering. It may be switched off, still building, or catching up.</p>';
            return;
        }
        tag.textContent = 'running';
        tag.className = 'tag ok';
        const m = d.metrics || {};
        if (kind === 'group') {
            grid.innerHTML =
                kTile('group messages', fmtNum(m.group_messages ?? 0)) +
                kTile('group controls', fmtNum(m.group_controls ?? 0));
            return;
        }
        const entries = kFlatten(m);
        const byKey = Object.fromEntries(entries);

        // Tiles for what somebody actually came to look at. The rest are
        // internal tallies, mostly zero, and go under the fold.
        const shown = CHAT_HEADLINE.filter(([key]) => key in byKey);
        grid.innerHTML = shown.length
            ? shown.map(([key, label]) => kTile(label, kMetric(byKey[key]))).join('')
            : '<p class="muted">No metrics reported.</p>';

        const named = new Set(CHAT_HEADLINE.map(([key]) => key));
        const rest = entries.filter(([k]) => !named.has(k));
        const more = $('kachat-chat-more');
        more.hidden = rest.length === 0;
        $('kachat-chat-rest').innerHTML = rest
            .map(
                ([k, v]) =>
                    `<div title="${escapeHtml(String(v ?? ''))}"><dt>${escapeHtml(kPretty(k))}</dt><dd>${escapeHtml(
                        kMetric(v),
                    )}</dd></div>`,
            )
            .join('');
    } catch {
        tag.textContent = 'error';
        tag.className = 'tag off';
        grid.innerHTML = '<p class="muted">Could not reach the chat indexer.</p>';
    }
}

/**
 * The personal-indexing card, which lives on the Chats panel rather than in
 * Settings: it decides whose chats get stored, so it belongs next to them.
 */
// Set by typing in a box, cleared by saving it (or by putting back what the indexer has): the
// poll leaves an edited box alone after it loses focus too, or an unsaved list was reverted
// the moment someone clicked elsewhere.
const chatsDirty = { addrs: false, groups: false };
$('kachat-personal-addrs').addEventListener('input', () => (chatsDirty.addrs = true));
$('kachat-group-ids').addEventListener('input', () => (chatsDirty.groups = true));

/** Fills a Chats box from the indexer unless it is being typed in or holds an unsaved edit. */
function fillChatsBox(box, key, value) {
    if (chatsDirty[key] && box.value.trim() === value.trim()) chatsDirty[key] = false;
    if (document.activeElement !== box && !chatsDirty[key]) box.value = value;
}

async function loadKachatPersonal() {
    try {
        const s = await kachat('settings');
        // This panel re-reads every few seconds; do not overwrite an address
        // somebody is halfway through typing, or has typed and not saved.
        fillChatsBox($('kachat-personal-addrs'), 'addrs', s.personal_addresses || '');

        const tag = $('kachat-personal-tag');
        tag.textContent = s.personal_mode ? 'only your chats' : 'indexing everything';
        tag.className = `tag ${s.personal_mode ? 'ok' : ''}`;
    } catch {
        /* the chat stats above already say the indexer is not answering */
    }
}

/**
 * The group allowlist, on the Chats tab beside the address list: like that list, it
 * decides what gets stored there.
 */
async function loadKachatGroupPersonal() {
    try {
        const s = await kachat('settings');
        fillChatsBox($('kachat-group-ids'), 'groups', s.personal_group_ids || '');

        const tag = $('kachat-group-personal-tag');
        const count = (s.personal_group_ids || '').split(/\s+/).filter(Boolean).length;
        tag.textContent = s.group_personal_mode ? `${count} group${count === 1 ? '' : 's'}` : 'all groups';
        tag.className = `tag ${s.group_personal_mode ? 'ok' : ''}`;
    } catch {
        /* the stats below already report the indexer being unreachable */
    }
}

// A blinded group id is 32 bytes as hex. The indexer silently drops anything
// that is not, so entries are checked here first: a typo that just vanished on
// save would look like the setting had been accepted.
const GROUP_ID_RE = /^[0-9a-f]{64}$/i;

const FEATURE_MISSING =
    'This indexer build cannot switch this on or off yet. Update the indexer under Updates once a build with it is out.';

/**
 * The "index this" switches, one card at the top of each tab they govern: Posts,
 * Public chats, Chats, Arcade, Profiles. Each names its settings key in data-feature.
 * A key the indexer does not report is one its build does not have, so that switch is
 * greyed out and says so rather than pretending to work. Switched-off kinds are marked
 * on Overview's Browse tiles too.
 */
async function loadKachatFeatures() {
    let s;
    try {
        s = await kachat('settings');
    } catch {
        return; /* the tab it sits on already reports the indexer being unreachable */
    }
    for (const input of document.querySelectorAll('#tab-kachat input[data-feature]')) {
        const known = input.dataset.feature in s;
        input.disabled = !known;
        if (known) input.checked = Boolean(s[input.dataset.feature]);
        const note = input.closest('.feature-card').querySelector('.feature-note');
        note.textContent = known ? '' : FEATURE_MISSING;
        note.hidden = known;
    }
    for (const tile of document.querySelectorAll('#kachat-jump [data-feature]')) {
        tile.classList.toggle('off', s[tile.dataset.feature] === false);
    }
}

/** Settings take a partial document, so only the changed field is sent. True once saved. */
async function saveKachatSettings(patch, message, onSaved) {
    try {
        await kachat('settings', { method: 'POST', body: patch });
        // Before the reload below, so it fills the box with what was just saved.
        onSaved?.();
        toast(message);
        // Reload whichever panel is open: these settings are spread across
        // Chats and Settings, so refreshing one by name would miss the other.
        refreshKachatPanel();
        return true;
    } catch (e) {
        toast(e instanceof IndexerDown ? 'The indexer is not running.' : e.message, 'bad');
        refreshKachatPanel();
        return false;
    }
}

/**
 * Says the same thing everywhere when the indexer is not up: an empty table
 * otherwise reads as "running, nothing indexed", which is a different situation
 * and sends people looking for the wrong problem.
 */
function renderKachatOffline() {
    const message = 'The indexer is not running. Switch it on under Overview.';
    for (const [id, span] of [
        ['kachat-recent', 5],
        ['kachat-sched-rows', 4],
        ['kachat-bcast-rows', 5],
        ['kachat-block-rows', 5],
        ['kachat-to-rows', 5],
    ]) {
        $(id).innerHTML = `<tr><td colspan="${span}" class="muted">${message}</td></tr>`;
    }
    for (const id of ['kachat-services', 'kachat-chat-tiles', 'kachat-group-tiles', 'kachat-wf-words', 'kachat-channels', 'kaplay-rooms']) {
        $(id).innerHTML = `<p class="muted">${message}</p>`;
    }
    // The channel and game-room cards: an unsaved list can no longer be saved, and the next read
    // once the indexer is back is the list it really has.
    channelState = { tracked: [], defaults: [], deleted: [], configured: false };
    setChannelsDirty(false);
    document.getElementById('kachat-channels-none')?.remove();
    for (const id of ['kaplay-rooms-off', 'kaplay-rooms-save-row', 'kaplay-rooms-note']) $(id).hidden = true;
    for (const id of ['kachat-stats', 'kachat-activity']) $(id).innerHTML = '';
    // Stale counters under a fold nobody opened would outlive the indexer.
    $('kachat-chat-more').hidden = true;
    $('kachat-health-tag').textContent = 'not running';
    $('kachat-hero-dot').className = 'svc-dot';
    for (const id of [
        'kachat-chat-tag',
        'kachat-group-tag',
        'kachat-personal-tag',
        'kachat-group-personal-tag',
        'kachat-channels-tag',
    ]) {
        $(id).textContent = 'not running';
        $(id).className = 'tag off';
    }
    for (const id of [
        'kachat-lag',
        'kachat-newest-tx',
        'kachat-newest-content',
        'kachat-hour',
        'kachat-day',
        'kachat-5m',
        'kachat-messages',
        'kachat-blocks',
        'kachat-jump-kaposts',
        'kachat-jump-bcast',
        'kachat-jump-chats',
    ]) {
        $(id).textContent = '–';
    }
    // Back to what the page starts with: these were the other network's, or the last read
    // before the indexer stopped.
    $('kachat-day-detail').textContent = '';
    $('kachat-jump-chats-sub').textContent = 'direct and group messages';
    for (const id of ['kachat-recent-pager', 'kachat-sched-pager', 'kachat-bcast-pager']) $(id).innerHTML = '';
}

/** Loads whichever KaChat panel is on screen, and only that one. */
/**
 * Resolves once every load it started has settled, so the 8-second poll (noOverlap) skips a
 * tick while a slow indexer is still answering the last one instead of piling more on.
 */
function refreshKachatPanel() {
    $('kachat-hero-net').textContent = networkView === 'testnet' ? 'Testnet-10' : 'Mainnet';
    if (!kachatRunning()) return Promise.resolve(renderKachatOffline());
    const loads = [loadKachatHealth(), loadKachatFeatures()];
    switch (activeSubtab('kachat')) {
        case 'kachat-overview':
            loads.push(loadKachatOverview());
            break;
        case 'kachat-kaposts':
            loads.push(loadKachatKaposts(), loadKachatScheduled());
            break;
        case 'kachat-broadcasts':
            loads.push(loadKachatBroadcasts());
            break;
        case 'kachat-chats':
            loads.push(loadKachatChat('chat'), loadKachatChat('group'));
            break;
        case 'kachat-translate':
            loads.push(loadTranslate());
            break;
        case 'kachat-block':
            loads.push(loadKachatBlocklist(), loadTimeouts());
            break;
        case 'kachat-wordfilter':
            loads.push(loadWordFilter());
            break;
        case 'kachat-kaplay':
            loads.push(loadKaplayRooms());
            break;
        case 'kachat-delete':
            // Its public-chat purge needs the tracked channels for its picker.
            loads.push(loadKachatBroadcasts());
            break;
        default:
            break;
    }
    // A switch drops the reads still out (kachat), which then never settle.
    return untilViewSwitch(Promise.allSettled(loads));
}

// ------------------------------------------------------------- translation ---

/**
 * Server-side translation of posts.
 *
 * The apps send a post and a target language to the indexer they are already
 * pointed at, and get it back translated; the work is done here by a
 * LibreTranslate container, offline, with no API key and nothing leaving the
 * machine. This screen is the whole operator side of it: whether the engine
 * exists, whether it is running, and which languages it has loaded.
 *
 * It is not gated on the indexer running. The engine is a separate container
 * with its own install and its own switch, and setting it up before the indexer
 * is up is a perfectly reasonable order to do things in.
 */
const TRANSLATE_LANGUAGES = [
    ['en', 'English'], ['es', 'Spanish'], ['pt', 'Portuguese'], ['fr', 'French'],
    ['de', 'German'], ['ru', 'Russian'], ['zh', 'Chinese'], ['ja', 'Japanese'],
    ['ko', 'Korean'], ['ar', 'Arabic'], ['it', 'Italian'], ['nl', 'Dutch'],
    ['pl', 'Polish'], ['tr', 'Turkish'], ['hi', 'Hindi'], ['id', 'Indonesian'],
    ['uk', 'Ukrainian'], ['vi', 'Vietnamese'], ['sv', 'Swedish'], ['cs', 'Czech'],
    ['el', 'Greek'], ['he', 'Hebrew'], ['fa', 'Persian'], ['ro', 'Romanian'],
];

let translateState = null;

function renderTranslateLanguages(selected) {
    const chosen = new Set(String(selected || '').split(','));
    $('translate-langs').innerHTML = TRANSLATE_LANGUAGES.map(
        ([tag, name]) => `
        <label class="check">
          <input type="checkbox" data-lang="${tag}" ${chosen.has(tag) ? 'checked' : ''}>
          ${escapeHtml(name)} <span class="muted">${tag}</span>
        </label>`,
    ).join('');
    updateTranslateCount();
}

function chosenLanguages() {
    return [...document.querySelectorAll('#translate-langs [data-lang]')]
        .filter((box) => box.checked)
        .map((box) => box.dataset.lang);
}

function updateTranslateCount() {
    const count = chosenLanguages().length;
    // No per-language size estimate. The number that is actually knowable is
    // the ceiling the container runs under; how much of it a given model takes
    // is a guess, and a guess printed to one decimal place reads as a fact.
    $('translate-count').textContent = count
        ? `${count} language${count === 1 ? '' : 's'} selected, sharing the engine's 4GB.`
        : 'Nothing selected, which the engine will refuse.';
}

$('translate-langs').addEventListener('change', updateTranslateCount);

async function loadTranslate() {
    let info;
    try {
        info = await api('/api/kachat/translate');
    } catch {
        return;
    }
    translateState = info;
    const engine = info.engine ?? {};

    // Install, then a switch: the same two states every other service has.
    renderTranslateRow(engine);

    // The saved list, not the loaded one: this is what it will load next time.
    if (!document.querySelector('#translate-langs [data-lang]')) renderTranslateLanguages(info.languages);

    $('translate-state').textContent = !engine.installed
        ? 'not installed'
        : engine.running
          ? engine.health === 'starting' || engine.health === 'unhealthy'
              ? 'loading models'
              : 'running'
          : 'stopped';

    // Everything below comes from the indexer, which has to be running to
    // answer for it. Not being able to ask is not an error worth shouting
    // about; it is the ordinary state of a stopped indexer.
    let status = null;
    try {
        status = await kachat('translate-status');
    } catch {
        /* the indexer is not up */
    }

    $('translate-loaded').textContent = status ? String(status.languages?.length ?? 0) : '–';
    $('translate-cached').textContent = status ? fmtNum(status.cached_translations ?? 0) : '–';

    const notice = $('translate-notice');
    const hint = $('translate-hint');
    if (!engine.installed) {
        notice.hidden = true;
        hint.textContent =
            'Nothing is installed yet. Installing downloads the engine image; it does not start it, and it does not download any language until it first runs.';
    } else if (!engine.running) {
        notice.hidden = true;
        hint.textContent = 'The engine is stopped, so /translate fails for everybody. Its switch starts it.';
    } else if (status && !status.libretranslate_ok) {
        notice.hidden = false;
        notice.className = 'verdict bad';
        notice.textContent =
            'The engine is running but the indexer cannot reach it yet. On a first start it is downloading language models, which takes several minutes; All logs shows how far it has got.';
        hint.textContent = '';
    } else if (status) {
        notice.hidden = true;
        hint.textContent = `Serving: ${status.languages.join(', ')}.`;
    } else {
        notice.hidden = true;
        hint.textContent =
            'The engine is running. The indexer is not, so it cannot be asked what is loaded or how much is cached.';
    }
}

$('translate-save').addEventListener('click', async () => {
    const error = $('translate-error');
    error.hidden = true;
    const languages = chosenLanguages();
    if (!languages.length) {
        error.hidden = false;
        error.textContent = 'Choose at least one language.';
        return;
    }
    // Saving restarts the engine to load the languages, downloading any it does
    // not have, so it earns the streaming overlay rather than a toast.
    await runAction({
        key: null,
        title: 'Updating translation languages',
        note: 'The engine restarts to load them, downloading any it does not already have. That can take a few minutes.',
        request: () => api('/api/kachat/translate', { method: 'PUT', body: { languages: languages.join(',') } }),
    });
    loadTranslate().catch(() => {});
});

let kachatTimer = null;
function setKachatPolling(active) {
    clearInterval(kachatTimer);
    kachatTimer = null;
    if (active) {
        refreshKachatPanel();
        kachatTimer = setInterval(noOverlap(refreshKachatPanel), 8000);
    }
}

// --- controls ---

$('kachat-bcast-channel').addEventListener('change', () => loadBroadcastRows(1));

// ---- Block: addresses the indexer refuses everything from ----

// The network's own prefix and a bech32-looking body. The indexer checks it properly; this
// only catches a paste of the wrong thing before anything is deleted.
const blockAddressOk = (a) =>
    new RegExp(`^${networkView === 'testnet' ? 'kaspatest' : 'kaspa'}:[a-z0-9]{61,63}$`).test(a);

// The indexer's names for what it deleted, as this panel words them elsewhere.
const BLOCK_KINDS = {
    kaposts: 'Posts',
    public_chats: 'public chats',
    chats: 'direct chats',
    groups: 'group chats',
    profiles: 'profile',
    games: 'game scores',
};

const BLOCK_OLD_BUILD = 'This indexer build cannot block addresses yet. Update the indexer under Updates once a build with address blocking is out.';

function setBlockTag(text, cls = '') {
    const tag = $('kachat-block-tag');
    tag.textContent = text;
    tag.className = `tag ${cls}`;
}

// Set while Block's own request runs, as timeoutAdding is for Time out: the poll's
// loadKachatBlocklist must not re-enable the button under it.
let blockAdding = false;

async function loadKachatBlocklist() {
    const rows = $('kachat-block-rows');
    let list;
    try {
        list = (await kachat('blocklist')).addresses ?? [];
    } catch (e) {
        const old = e.status === 404;
        setBlockTag(old ? 'needs an update' : 'unavailable', old ? 'warn' : 'off');
        $('kachat-block-add').disabled = old || blockAdding;
        rows.innerHTML = `<tr><td colspan="5" class="muted">${escapeHtml(old ? BLOCK_OLD_BUILD : e.message)}</td></tr>`;
        return;
    }
    $('kachat-block-add').disabled = blockAdding;
    setBlockTag(list.length ? `${fmtNum(list.length)} blocked` : 'none blocked', list.length ? 'warn' : '');
    rows.innerHTML = list.length
        ? list
              .map(
                  (b) => `<tr>
                    ${addrCell(b.address)}
                    <td class="name">${escapeHtml(b.note || '')}</td>
                    <td>${escapeHtml(b.added_at ? new Date(Number(b.added_at)).toLocaleString() : '–')}</td>
                    <td>${b.purged === undefined || b.purged === null ? '–' : escapeHtml(fmtNum(b.purged))}</td>
                    <td style="text-align:right"><button type="button" class="ghost" data-unblock="${escapeHtml(b.address)}">Unblock</button></td>
                  </tr>`,
              )
              .join('')
        : '<tr><td colspan="5" class="muted">Nobody is blocked.</td></tr>';
}

$('kachat-block-add').addEventListener('click', async () => {
    const error = $('kachat-block-error');
    const result = $('kachat-block-result');
    error.hidden = true;
    result.hidden = true;
    const address = $('kachat-block-address').value.trim().toLowerCase();
    const note = $('kachat-block-note').value.trim();
    if (!blockAddressOk(address)) {
        error.textContent = `That is not a ${networkView === 'testnet' ? 'kaspatest:' : 'kaspa:'} address.`;
        error.hidden = false;
        return;
    }
    if (!await askConfirm(`Block ${kasShort(address)}?\n\nEverything the indexer has from this address is deleted now, and nothing it sends is indexed again until you unblock it. Deleted data does not come back when you unblock.`)) return;
    const button = $('kachat-block-add');
    blockAdding = true;
    button.disabled = true;
    try {
        const r = await kachat('blocklist/add', { method: 'POST', body: note ? { address, note } : { address } });
        const parts = Object.entries(r.purged ?? {})
            .filter(([, n]) => n)
            .map(([kind, n]) => `${BLOCK_KINDS[kind] ?? kind.replace(/_/g, ' ')} ${fmtNum(n)}`);
        result.className = r.warning ? 'verdict bad' : 'verdict ok';
        result.textContent = `Blocked. ${parts.length ? `Deleted: ${parts.join(', ')}.` : 'There was nothing stored from it.'}`;
        // The chat indexer could not purge: blocked all the same, and adding it again retries.
        if (r.warning) result.textContent += ` ${r.warning} Block it again to retry the purge.`;
        result.hidden = false;
        $('kachat-block-address').value = '';
        $('kachat-block-note').value = '';
    } catch (e) {
        error.textContent = e.status === 404 ? BLOCK_OLD_BUILD : e instanceof IndexerDown ? 'The indexer is not running.' : e.message;
        error.hidden = false;
    } finally {
        blockAdding = false;
        button.disabled = false;
        loadKachatBlocklist();
    }
});

$('kachat-block-rows').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-unblock]');
    if (!button) return;
    const address = button.dataset.unblock;
    if (!await askConfirm(`Unblock ${kasShort(address)}?\n\nWhat it sends is indexed again from now on. What was deleted when it was blocked does not come back.`)) return;
    button.disabled = true;
    try {
        await kachat('blocklist/remove', { method: 'POST', body: { address } });
        toast('Unblocked.');
    } catch (e) {
        toast(e instanceof IndexerDown ? 'The indexer is not running.' : e.message, 'bad');
    }
    loadKachatBlocklist();
});

$('kachat-block-refresh').addEventListener('click', () => loadKachatBlocklist());

// ---- Timeouts: a 24-hour block on public posts that also deletes the last 24 hours of them ----

const TIMEOUT_OLD_BUILD = 'This indexer build cannot time out addresses yet. Update the indexer under Updates once a build with timeouts is out.';

function setTimeoutTag(text, cls = '') {
    const tag = $('kachat-to-tag');
    tag.textContent = text;
    tag.className = `tag ${cls}`;
}

// Minutes are as fine as it needs: the list is redrawn by the 8-second refresh.
function timeLeft(expiresAt) {
    const min = Math.ceil((Number(expiresAt) - Date.now()) / 60_000);
    if (!(min > 0)) return 'ending';
    const h = Math.floor(min / 60);
    return h ? `${h} h ${min % 60} min` : `${min} min`;
}

// Set while Time out's own request runs: the poll's loadTimeouts must not re-enable the button
// under it, or a second click sends the same address again.
let timeoutAdding = false;

async function loadTimeouts() {
    const rows = $('kachat-to-rows');
    let list;
    try {
        list = (await kachat('timeouts')).timeouts ?? [];
    } catch (e) {
        const old = e.status === 404;
        setTimeoutTag(old ? 'needs an update' : 'unavailable', old ? 'warn' : 'off');
        $('kachat-to-add').disabled = old || timeoutAdding;
        rows.innerHTML = `<tr><td colspan="5" class="muted">${escapeHtml(old ? TIMEOUT_OLD_BUILD : e instanceof IndexerDown ? 'The indexer is not running.' : e.message)}</td></tr>`;
        return;
    }
    $('kachat-to-add').disabled = timeoutAdding;
    setTimeoutTag(list.length ? `${fmtNum(list.length)} running` : 'none running', list.length ? 'warn' : '');
    rows.innerHTML = list.length
        ? list
              .map(
                  (t) => `<tr>
                    ${addrCell(t.address)}
                    <td class="name">${escapeHtml(t.note || '')}</td>
                    <td title="${escapeHtml(t.expires_at ? `Ends ${new Date(Number(t.expires_at)).toLocaleString()}` : '')}">${escapeHtml(timeLeft(t.expires_at))}</td>
                    <td>${t.purged === undefined || t.purged === null ? '–' : escapeHtml(fmtNum(t.purged))}</td>
                    <td style="text-align:right"><button type="button" class="ghost" data-timeout-end="${escapeHtml(t.address)}">End now</button></td>
                  </tr>`,
              )
              .join('')
        : '<tr><td colspan="5" class="muted">No address is timed out.</td></tr>';
}

$('kachat-to-add').addEventListener('click', async () => {
    const error = $('kachat-to-error');
    const result = $('kachat-to-result');
    error.hidden = true;
    result.hidden = true;
    const address = $('kachat-to-address').value.trim().toLowerCase();
    const note = $('kachat-to-note').value.trim();
    if (!blockAddressOk(address)) {
        error.textContent = `That is not a ${networkView === 'testnet' ? 'kaspatest:' : 'kaspa:'} address.`;
        error.hidden = false;
        return;
    }
    if (!await askConfirm(`Time out ${kasShort(address)} for 24 hours?\n\nThis blocks its public posts for 24 hours and deletes the last 24 hours of its public posts now (Posts, room messages, game scores, profile records). Its private chats are not limited. Deleted posts do not come back.`)) return;
    const button = $('kachat-to-add');
    timeoutAdding = true;
    button.disabled = true;
    try {
        const r = await kachat('timeouts/add', { method: 'POST', body: note ? { address, note } : { address } });
        const parts = Object.entries(r.purged ?? {})
            .filter(([, n]) => n)
            .map(([kind, n]) => `${BLOCK_KINDS[kind] ?? kind.replace(/_/g, ' ')} ${fmtNum(n)}`);
        const ends = r.expires_at ? ` It ends ${new Date(Number(r.expires_at)).toLocaleString()}.` : '';
        result.className = 'verdict ok';
        result.textContent = `Timed out.${ends} ${parts.length ? `Deleted: ${parts.join(', ')}.` : 'It had posted nothing publicly in the last 24 hours.'}`;
        result.hidden = false;
        $('kachat-to-address').value = '';
        $('kachat-to-note').value = '';
    } catch (e) {
        error.textContent = e.status === 404 ? TIMEOUT_OLD_BUILD : e instanceof IndexerDown ? 'The indexer is not running.' : e.message;
        error.hidden = false;
    } finally {
        timeoutAdding = false;
        button.disabled = false;
        loadTimeouts();
    }
});

$('kachat-to-rows').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-timeout-end]');
    if (!button) return;
    const address = button.dataset.timeoutEnd;
    if (!await askConfirm(`End the timeout for ${kasShort(address)} now?\n\nIts public posts are indexed again from now on. What was deleted when the timeout started does not come back.`)) return;
    button.disabled = true;
    try {
        const r = await kachat('timeouts/remove', { method: 'POST', body: { address } });
        toast(r.deleted ? 'Timeout ended.' : 'That timeout had already ended.');
    } catch (e) {
        toast(e instanceof IndexerDown ? 'The indexer is not running.' : e.message, 'bad');
    }
    loadTimeouts();
});

$('kachat-to-refresh').addEventListener('click', () => loadTimeouts());

// ---- Word filter: public chats and posts with a listed word are not stored ----

const WF_OLD_BUILD = 'This indexer build has no word filter yet. Update the indexer under Updates once a build with it is out.';
let wordFilterWords = [];
// Add and Check stay disabled while their own request runs, whatever the poll's loadWordFilter
// reads. Each scan takes a number: only the newest one ends the busy state, so an older scan
// (from before a network switch, say) finishing cannot free Check under a newer one.
let wfAdding = false;
let wfScanning = false;
let wfScanSeq = 0;

function setWfTag(id, text, cls = '') {
    const tag = $(id);
    tag.textContent = text;
    tag.className = `tag ${cls}`;
}

function renderWordFilterWords() {
    const box = $('kachat-wf-words');
    const find = $('kachat-wf-search').value.trim().toLowerCase();
    const shown = find ? wordFilterWords.filter((w) => w.word.includes(find)) : wordFilterWords;
    if (!wordFilterWords.length) {
        box.innerHTML = '<p class="muted">The list is empty, so nothing is filtered.</p>';
        return;
    }
    if (!shown.length) {
        box.innerHTML = `<p class="muted">No word on the list contains "${escapeHtml(find)}".</p>`;
        return;
    }
    box.innerHTML = shown
        .map(
            (w) =>
                `<span class="wf-word" title="Added ${escapeHtml(w.added_at ? new Date(Number(w.added_at)).toLocaleString() : '')}">` +
                `${escapeHtml(w.word)}<button type="button" data-wf-remove="${escapeHtml(w.word)}" title="Remove from the list" aria-label="Remove ${escapeHtml(w.word)}">✕</button></span>`,
        )
        .join('');
}

async function loadWordFilter() {
    let r;
    try {
        r = await kachat('word-filter');
    } catch (e) {
        const old = e.status === 404;
        setWfTag('kachat-wf-tag', old ? 'needs an update' : 'unavailable', old ? 'warn' : 'off');
        $('kachat-wf-add').disabled = old || wfAdding;
        $('kachat-wf-scan').disabled = old || wfScanning;
        $('kachat-wf-words').innerHTML = `<p class="muted">${escapeHtml(old ? WF_OLD_BUILD : e instanceof IndexerDown ? 'The indexer is not running.' : e.message)}</p>`;
        return;
    }
    $('kachat-wf-add').disabled = wfAdding;
    $('kachat-wf-scan').disabled = wfScanning;
    wordFilterWords = r.words ?? [];
    const n = wordFilterWords.length;
    setWfTag('kachat-wf-tag', `${fmtNum(n)} ${n === 1 ? 'entry' : 'entries'}${r.enabled === false ? ', switched off' : ''}`, r.enabled === false ? 'off' : 'ok');
    renderWordFilterWords();
}

function resetWordFilterScan() {
    $('kachat-wf-scan-result').hidden = true;
    $('kachat-wf-purged').hidden = true;
    $('kachat-wf-purge').dataset.total = '0';
    setWfTag('kachat-wf-scan-tag', '–');
    // What Add said was about the other indexer's list.
    $('kachat-wf-result').hidden = true;
    $('kachat-wf-error').hidden = true;
    // A scan still out belongs to the other indexer: this one's Check is free to run its own.
    wfScanSeq++;
    wfScanning = false;
}

/** The dry run: what the list catches among stored messages now. Nothing is deleted. */
async function scanWordFilter() {
    const button = $('kachat-wf-scan');
    const seq = ++wfScanSeq;
    wfScanning = true;
    button.disabled = true;
    $('kachat-wf-purged').hidden = true;
    setWfTag('kachat-wf-scan-tag', 'checking…');
    const base = kachatBase();
    try {
        const r = await kachat('word-filter/purge', { method: 'POST', body: { dry_run: true } });
        // The network was switched while it ran (the answer is the other indexer's), or a newer
        // scan has the result box.
        if (kachatBase() !== base || seq !== wfScanSeq) return;
        const matches = r.matches ?? [];
        const total = r.total ?? matches.length;
        const parts = [];
        if (r.public_chats) parts.push(`${fmtNum(r.public_chats)} public chat${r.public_chats === 1 ? '' : 's'}`);
        if (r.kaposts) parts.push(`${fmtNum(r.kaposts)} post${r.kaposts === 1 ? '' : 's'}`);
        setWfTag('kachat-wf-scan-tag', total ? `${parts.join(', ')} caught` : 'nothing caught', total ? 'warn' : 'ok');
        $('kachat-wf-scan-result').hidden = !total;
        $('kachat-wf-matches').innerHTML = matches
            .map(
                (m) => `<tr>
                  <td class="muted" title="${escapeHtml(kTime(m.timestamp))}">${escapeHtml(kAge(Date.now() - m.timestamp))}</td>
                  <td>${m.kind === 'public_chat' ? `#${escapeHtml(m.channel || '')}` : 'Post'}</td>
                  <td><code>${escapeHtml(m.word)}</code></td>
                  <td>${escapeHtml(m.preview) || '<span class="muted">–</span>'}</td>
                </tr>`,
            )
            .join('');
        $('kachat-wf-more').textContent = total > matches.length ? `Only the ${fmtNum(matches.length)} newest are listed; all ${fmtNum(total)} will be deleted.` : '';
        $('kachat-wf-purge').textContent = `Delete ${total === 1 ? 'this message' : `these ${fmtNum(total)} messages`}`;
        $('kachat-wf-purge').dataset.total = String(total);
    } catch (e) {
        if (kachatBase() !== base || seq !== wfScanSeq) return;
        setWfTag('kachat-wf-scan-tag', 'failed', 'off');
        $('kachat-wf-scan-result').hidden = true;
        toast(e.status === 404 ? WF_OLD_BUILD : e instanceof IndexerDown ? 'The indexer is not running.' : e.message, 'bad');
    } finally {
        if (seq === wfScanSeq) {
            wfScanning = false;
            button.disabled = false;
        }
    }
}

$('kachat-wf-add').addEventListener('click', async () => {
    const error = $('kachat-wf-error');
    const result = $('kachat-wf-result');
    error.hidden = true;
    result.hidden = true;
    const words = $('kachat-wf-new').value.trim();
    if (!words) return;
    const button = $('kachat-wf-add');
    wfAdding = true;
    button.disabled = true;
    const base = kachatBase();
    try {
        const r = await kachat('word-filter/add', { method: 'POST', body: { words } });
        // Switched while it ran: the boxes and the scan now belong to the other network.
        if (kachatBase() !== base) {
            toast(`${r.added ? `Added ${fmtNum(r.added)}` : 'Nothing new added'} to the ${base.includes('testnet') ? 'Testnet-10' : 'Mainnet'} word filter.`);
            return;
        }
        const invalid = r.invalid ?? [];
        result.className = invalid.length ? 'verdict bad' : 'verdict ok';
        result.innerHTML =
            `${r.added ? `Added ${fmtNum(r.added)}.` : 'Nothing new: those are already on the list.'} ` +
            (invalid.length ? `Not added, not a word the filter can use: ${invalid.map((w) => `<code>${escapeHtml(w)}</code>`).join(', ')}. ` : '') +
            (r.added ? 'A new word only stops new messages, so what is already stored is being checked under Already stored.' : '');
        result.hidden = false;
        $('kachat-wf-new').value = '';
        if (r.added) scanWordFilter();
    } catch (e) {
        if (kachatBase() !== base) return toast(e instanceof IndexerDown ? 'The indexer is not running.' : e.message, 'bad');
        error.textContent = e.status === 404 ? WF_OLD_BUILD : e instanceof IndexerDown ? 'The indexer is not running.' : e.message;
        error.hidden = false;
    } finally {
        wfAdding = false;
        button.disabled = false;
        loadWordFilter();
    }
});

$('kachat-wf-words').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-wf-remove]');
    if (!button) return;
    const word = button.dataset.wfRemove;
    if (!await askConfirm(`Remove "${word}" from the list?

New messages with it are stored again from now on. Messages already deleted because of it do not come back.`)) return;
    button.disabled = true;
    try {
        await kachat('word-filter/remove', { method: 'POST', body: { word } });
        toast(`Removed "${word}".`);
    } catch (e) {
        toast(e instanceof IndexerDown ? 'The indexer is not running.' : e.message, 'bad');
    }
    loadWordFilter();
});

$('kachat-wf-search').addEventListener('input', renderWordFilterWords);
$('kachat-wf-scan').addEventListener('click', scanWordFilter);

$('kachat-wf-purge').addEventListener('click', async () => {
    const total = Number($('kachat-wf-purge').dataset.total) || 0;
    if (!await askConfirm(`Delete ${total === 1 ? 'this stored message' : `these ${fmtNum(total)} stored messages`}?

The indexer deletes them and keeps them out for good. They are still on the Kaspa chain. This cannot be undone here.`)) return;
    const button = $('kachat-wf-purge');
    button.disabled = true;
    const base = kachatBase();
    try {
        const r = await kachat('word-filter/purge', { method: 'POST', body: {} });
        const text = `Deleted ${fmtNum(r.public_chats ?? 0)} public chat${r.public_chats === 1 ? '' : 's'} and ${fmtNum(r.kaposts ?? 0)} post${r.kaposts === 1 ? '' : 's'}.`;
        // Switched while it ran: this screen is the other network's, so say it in a toast instead.
        if (kachatBase() !== base) {
            toast(`${text.slice(0, -1)} on ${base.includes('testnet') ? 'Testnet-10' : 'Mainnet'}.`);
            return;
        }
        const done = $('kachat-wf-purged');
        done.className = 'verdict ok';
        done.textContent = text;
        done.hidden = false;
        $('kachat-wf-scan-result').hidden = true;
        setWfTag('kachat-wf-scan-tag', 'nothing caught', 'ok');
    } catch (e) {
        toast(e instanceof IndexerDown ? 'The indexer is not running.' : e.message, 'bad');
    } finally {
        button.disabled = false;
    }
});
$('kachat-jump').addEventListener('click', (event) => {
    const tile = event.target.closest('[data-goto]');
    if (tile) selectSubtab($('tab-kachat'), tile.dataset.goto);
});
$('kachat-bcast-refresh').addEventListener('click', () => {
    bcastPage = { page: 1, total: 0 };
    loadKachatBroadcasts();
});

$('kachat-recent-refresh').addEventListener('click', () => loadKachatKaposts({ fromStart: true }));
$('kachat-sched-refresh').addEventListener('click', () => loadKachatScheduled({ fromStart: true }));
$('kachat-sched-status').addEventListener('change', () => loadKachatScheduled({ fromStart: true }));
$('kachat-sched-pager').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-sched-page]');
    if (!btn || btn.disabled) return;
    const page = Number(btn.dataset.schedPage);
    if (page && page !== schedPage.page) loadSchedPage(page).catch((err) => toast(err.message, 'bad'));
});
$('kachat-recent-pager').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-recent-page]');
    if (!btn || btn.disabled) return;
    const page = Number(btn.dataset.recentPage);
    if (page && page !== kapostsPage.page) {
        loadRecentPage(page).catch((err) => toast(err.message, 'bad'));
    }
});

for (const input of document.querySelectorAll('#tab-kachat input[data-feature]')) {
    input.addEventListener('change', () =>
        saveKachatSettings(
            { [input.dataset.feature]: input.checked },
            (input.checked ? input.dataset.onText : input.dataset.offText) ??
                `${input.dataset.label}: ${input.checked ? 'indexing' : 'not indexing'}.`,
        ),
    );
}

$('kachat-personal-save').addEventListener('click', () =>
    saveKachatSettings(
        { personal_addresses: $('kachat-personal-addrs').value.trim() },
        'Saved. The chat indexer is restarting.',
        () => (chatsDirty.addrs = false),
    ),
);

$('kachat-group-save').addEventListener('click', () => {
    const entries = $('kachat-group-ids').value.split(/[\s,]+/).filter(Boolean);
    const bad = entries.filter((id) => !GROUP_ID_RE.test(id));
    if (bad.length) {
        toast(
            `${bad.length} of ${entries.length} is not a group id. They are 64 hex characters; ` +
                `"${bad[0].slice(0, 12)}${bad[0].length > 12 ? '…' : ''}" is ${bad[0].length}.`,
            'bad',
        );
        return;
    }
    saveKachatSettings(
        { personal_group_ids: entries.join('\n') },
        entries.length
            ? `Keeping ${entries.length} group${entries.length === 1 ? '' : 's'}. The chat indexer is restarting.`
            : 'Keeping every group. The chat indexer is restarting.',
        () => (chatsDirty.groups = false),
    );
});

// --- export and import ---

// Set while an export downloads: a network switch hides this card's results, but not the one
// still coming in.
let kachatExporting = false;

$('kachat-export').addEventListener('click', async () => {
    const bar = $('kachat-export-progress');
    // kachat lets a download finish after a switch, so the result says which indexer it is from.
    const net = networkView === 'testnet' ? 'Testnet-10' : 'Mainnet';
    kachatExporting = true;
    // Phase 1: the server assembles the whole store in memory before it sends a byte, so show an
    // indeterminate bar (no value) until the response starts arriving.
    if (bar) { bar.hidden = false; bar.removeAttribute('value'); }
    kResult('kachat-file-result', 'Preparing the export on the server (large stores take a moment)…');
    try {
        const res = await kachat('chat-export', { raw: true });
        // Phase 2: stream the download so we can report real progress.
        const total = Number(res.headers.get('content-length')) || 0;
        if (res.body && res.body.getReader) {
            const reader = res.body.getReader();
            const chunks = [];
            let received = 0;
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                chunks.push(value);
                received += value.length;
                if (total) {
                    const pct = Math.floor((received / total) * 100);
                    if (bar) bar.value = pct;
                    kResult('kachat-file-result', `Downloading… ${kBytes(received)} / ${kBytes(total)} (${pct}%)`);
                } else {
                    if (bar) bar.removeAttribute('value');
                    kResult('kachat-file-result', `Downloading… ${kBytes(received)}`);
                }
            }
            downloadBlob(new Blob(chunks), 'kachat-chat-store.bin');
            if (bar) bar.value = 100;
            kResult('kachat-file-result', `Exported ${kBytes(received)} from the ${net} indexer.`);
        } else {
            // Streaming unsupported: fall back to a single blob read.
            const blob = await res.blob();
            downloadBlob(blob, 'kachat-chat-store.bin');
            kResult('kachat-file-result', `Exported ${kBytes(blob.size)} from the ${net} indexer.`);
        }
    } catch (e) {
        kResult('kachat-file-result', `The ${net} export failed. ${e instanceof IndexerDown ? 'The indexer is not running.' : e.message}`, true);
    } finally {
        kachatExporting = false;
        if (bar) setTimeout(() => { bar.hidden = true; bar.removeAttribute('value'); }, 2000);
    }
});

function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
}

$('kachat-import-file-btn').addEventListener('click', () => $('kachat-import-file').click());

$('kachat-import-file').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    kResult('kachat-file-result', `Uploading ${file.name} (${kBytes(file.size)}).`);
    try {
        const res = await fetch(`${kachatBase()}chat-import-file`, { method: 'POST', body: file });
        // Upstream answers this one in plain text, not JSON.
        const text = (await res.text()).trim();
        if (!res.ok) throw new Error(text || res.statusText);
        kResult('kachat-file-result', text || 'Imported.');
    } catch (err) {
        kResult('kachat-file-result', err.message, true);
    } finally {
        // Let the same file be picked again if the first go failed.
        e.target.value = '';
    }
});

$('kachat-import').addEventListener('click', async () => {
    const address = $('kachat-import-addr').value.trim();
    if (!address) return toast('Enter an address to import.', 'bad');
    kResult('kachat-import-result', 'Importing. This pages through the block explorer, so give it a moment.');
    $('kachat-import').disabled = true;
    try {
        const d = await kachat('chat-import', { method: 'POST', body: { address } });
        kResult(
            'kachat-import-result',
            d.error
                ? `${d.error} (scanned ${d.scanned}, imported ${d.imported})`
                : `Scanned ${fmtNum(d.scanned)} transactions over ${d.pages} pages, forwarded ${fmtNum(
                      d.forwarded,
                  )}, imported ${fmtNum(d.imported)}, skipped ${fmtNum(d.skipped)}.`,
            Boolean(d.error),
        );
    } catch (e) {
        kResult('kachat-import-result', e.message, true);
    } finally {
        $('kachat-import').disabled = false;
    }
});

// --- deletions ---

$('kachat-del-content-btn').addEventListener('click', async () => {
    const tx = $('kachat-del-content').value.trim();
    if (!tx) return toast('Enter a transaction id.', 'bad');
    try {
        const d = await kachat('kaposts/delete', { method: 'POST', body: { tx_id: tx } });
        kResult('kachat-kaposts-del-result', `Deleted ${d.deleted} row${d.deleted === 1 ? '' : 's'}.`);
        $('kachat-del-content').value = '';
    } catch (e) {
        kResult('kachat-kaposts-del-result', e.message, true);
    }
});

$('kachat-del-bcast-btn').addEventListener('click', async () => {
    const tx = $('kachat-del-bcast').value.trim();
    if (!tx) return toast('Enter a transaction id.', 'bad');
    try {
        const d = await kachat('broadcasts/delete', { method: 'POST', body: { tx_id: tx } });
        kResult('kachat-bcast-del-result', `Deleted ${d.deleted} broadcast${d.deleted === 1 ? '' : 's'}.`);
        $('kachat-del-bcast').value = '';
    } catch (e) {
        kResult('kachat-bcast-del-result', e.message, true);
    }
});

$('kachat-purge-channel-btn').addEventListener('click', async () => {
    const channel = $('kachat-purge-channel').value;
    if (!await askConfirm(`Delete every stored public chat in #${channel}?`)) return;
    try {
        const d = await kachat('broadcasts/delete', { method: 'POST', body: { channel } });
        kResult('kachat-bcast-del-result', `Deleted ${d.deleted} broadcasts from #${channel}.`);
    } catch (e) {
        kResult('kachat-bcast-del-result', e.message, true);
    }
});

$('kachat-purge-all-btn').addEventListener('click', async () => {
    if (!await askConfirm('Delete every stored public chat in every channel?\n\nThis cannot be undone here.')) return;
    try {
        const d = await kachat('broadcasts/delete', { method: 'POST', body: { all: true } });
        kResult('kachat-bcast-del-result', `Deleted ${d.deleted} broadcasts.`);
    } catch (e) {
        kResult('kachat-bcast-del-result', e.message, true);
    }
});

$('kachat-purge-chat-btn').addEventListener('click', async () => {
    if (!await askConfirm('Wipe every message, group, handshake and payment from the chat store?\n\nThis cannot be undone here.'))
        return;
    try {
        await kachat('chat/purge', { method: 'POST' });
        kResult('kachat-chat-del-result', 'The chat store is empty. It will refill from the chain going forward.');
    } catch (e) {
        kResult('kachat-chat-del-result', e.message, true);
    }
});

// Row buttons are created as the tables render, so they are handled from the
// section rather than bound one by one.
$('tab-kachat').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-kachat-del-content], button[data-kachat-del-bcast]');
    if (!button) return;
    const d = button.dataset;

    try {
        if (d.kachatDelContent) {
            if (!await askConfirm('Delete this post from the index?\n\nThis removes the indexer\'s stored copy only. It is still on chain, and a re-index would bring it back. This cannot be undone here.')) return;
            await kachat('kaposts/delete', { method: 'POST', body: { tx_id: d.kachatDelContent } });
            toast('Deleted.');
            loadKachatKaposts();
        } else if (d.kachatDelBcast) {
            if (!await askConfirm('Delete this public chat from the index?\n\nThis removes the indexer\'s stored copy only. It is still on chain, and a re-index would bring it back. This cannot be undone here.')) return;
            await kachat('broadcasts/delete', { method: 'POST', body: { tx_id: d.kachatDelBcast } });
            toast('Deleted.');
            loadKachatBroadcasts();
        }
    } catch (e) {
        toast(e.message, 'bad');
    }
});

// -------------------------------------------------------------- kassigner ---

/**
 * KasSigner is a device rather than a service, so this page is a sequence
 * instead of a dashboard: pick the board, plug it in, find it, write to it.
 *
 * Nothing runs in the background and nothing here holds a key. The firmware is
 * downloaded and hash-checked by the manager, and the write happens in a
 * throwaway container with only that one serial port passed into it.
 */
let kassignerState = null;
let kassignerBoards = {};
let chosenBoard = null;
let kassignerFactory = {};

async function loadKassigner() {
    const r = await api('/api/kassigner');
    kassignerState = r.state;
    kassignerBoards = r.boards;
    kassignerFactory = r.factory || {};
    // First, before the rest of the tab: Factory reset must not be left blank
    // because something below it failed.
    renderKassignerFactory();

    const on = Boolean(r.state.enabled);
    const tag = $('kassigner-state');
    tag.textContent = on ? r.state.release || 'ready' : 'off';
    tag.className = `tag ${on ? 'ok' : 'off'}`;
    setNavSwitch('kassigner', on);
    setNavHealth('kassigner', on ? 'ok' : 'off');

    const notice = $('kassigner-notice');
    notice.hidden = on;
    if (!on) {
        notice.className = 'verdict';
        notice.textContent = 'Switch it on to download the firmware and check it. Nothing is written to a device until you ask.';
    }

    $('kassigner-build').textContent = r.state.verifiedAt
        ? `${r.state.release} verified on ${new Date(r.state.verifiedAt).toLocaleString()}`
        : 'Nothing downloaded yet.';
    renderKassignerRebuild(r.state.rebuild);

    renderKassignerBoards();
    // Choosing a board only makes sense once the firmware is actually here.
    $('kassigner-step-board').hidden = !on;
}

function renderKassignerBoards() {
    $('kassigner-boards').innerHTML = Object.entries(kassignerBoards)
        .map(
            ([key, b]) => `<article class="card board-card" data-board="${escapeHtml(key)}">
              <h3>${escapeHtml(b.label)}</h3>
              <p class="muted">${escapeHtml(b.blurb)}</p>
              <div class="row"><button type="button" class="primary" data-pick-board="${escapeHtml(key)}">This is mine</button></div>
              ${
                  b.buy
                      ? `<p class="hint buy">Do not have one? <a href="${escapeHtml(b.buy.url)}" target="_blank" rel="noreferrer noopener">${escapeHtml(b.buy.label)} ↗</a></p>`
                      : ''
              }
            </article>`,
        )
        .join('') +
        // Not a choice, so it has no button and nothing to click. It is here to
        // answer "is this the whole list?" without anyone having to ask.
        `<article class="card board-card soon">
              <h3>More devices</h3>
              <p class="muted">Coming soon. These are the boards KasSigner has firmware for today, and more are being added.</p>
            </article>`;
}

const boardAsset = (key) => kassignerBoards[key].asset;

$('kassigner-boards').addEventListener('click', (event) => {
    const key = event.target.dataset?.pickBoard;
    if (!key) return;
    chosenBoard = { key, asset: boardAsset(key), label: kassignerBoards[key].label };

    $('kassigner-step-board').hidden = true;
    $('kassigner-step-plug').hidden = false;
    $('kassigner-board-chosen').textContent = chosenBoard.label;
    $('kassigner-plug-hint').textContent =
        key === 'm5stack'
            ? 'Connect it over USB. If it has been used before, hold its reset button for two to three seconds, until a small green light comes on, then let go: when the light goes out it is ready to be written to.'
            : key === 'p4'
              ? 'Connect it over USB. If it has been used before, switch it off first (unplugging alone does not, it has a battery), then hold its BOOT button while plugging it in.'
              : 'Connect it over USB. If it has been used before, hold the BOOT button while plugging it in so it comes up ready to be written to.';
    $('kassigner-devices').innerHTML = '';
    $('kassigner-detect-note').textContent = '';
});

$('kassigner-back').addEventListener('click', () => {
    chosenBoard = null;
    $('kassigner-step-plug').hidden = true;
    $('kassigner-step-board').hidden = false;
});

$('kassigner-detect').addEventListener('click', async () => {
    const button = $('kassigner-detect');
    button.disabled = true;
    $('kassigner-detect-note').textContent = 'Looking at the USB ports…';
    try {
        const { devices } = await api('/api/kassigner/devices');
        renderKassignerDevices(devices);
        $('kassigner-detect-note').textContent = devices.length
            ? `${devices.length} serial device${devices.length === 1 ? '' : 's'} found.`
            : 'Nothing there yet.';
    } catch (e) {
        $('kassigner-detect-note').textContent = '';
        toast(e.message, 'bad');
    } finally {
        button.disabled = false;
    }
});

/** The serial ports found, each with one button; Setup and Factory reset differ only in the button. */
function renderSerialDevices(box, devices, button, hint) {
    if (!devices.length) {
        box.innerHTML =
            '<p class="verdict">No serial device is connected. Check the cable is a data cable rather than charge-only, ' +
            'and that the board is in download mode.</p>';
        return;
    }
    box.innerHTML = `<div class="scroll-x"><table class="blocks">
        <thead><tr><th>Port</th><th>What it says it is</th><th></th></tr></thead>
        <tbody>${devices
            .map(
                (d) => `<tr>
                  <td class="mono">${escapeHtml(d.port)}</td>
                  <td class="muted">${escapeHtml(d.id || 'no identifier')}${
                      d.looksLikeEsp32 ? ' <span class="tag ok">looks right</span>' : ''
                  }</td>
                  <td>${button(d.port)}</td>
                </tr>`,
            )
            .join('')}</tbody></table></div>
        <p class="hint">${hint}</p>`;
}

function renderKassignerDevices(devices) {
    renderSerialDevices(
        $('kassigner-devices'),
        devices,
        (port) => `<button type="button" class="primary" data-flash="${escapeHtml(port)}">Write firmware</button>`,
        'Writing replaces everything on the board. It does not touch a seed, because a KasSigner never stores one: ' +
            'keys live in RAM and are gone at power-off.',
    );
}

$('kassigner-devices').addEventListener('click', async (event) => {
    const port = event.target.dataset?.flash;
    if (!port || !chosenBoard) return;
    if (
        !await askConfirm(
            `Write KasSigner ${kassignerState?.release || ''} to ${port}?\n\n` +
                `Board: ${chosenBoard.label}\n\n` +
                'Everything currently on the device is replaced. The image was checked against the hash the project publishes.',
        )
    ) {
        return;
    }
    const panel = $('kassigner-flash');
    const state = $('kassigner-flash-state');
    panel.hidden = false;
    state.textContent = 'working';
    state.className = 'tag';
    for (const b of document.querySelectorAll('[data-flash]')) b.disabled = true;

    claimJob('Write firmware', {
        el: $('kassigner-log'),
        state,
        onEnd: (job) => {
            state.textContent = job.status === 'succeeded' ? 'done' : 'failed';
            state.className = `tag ${job.status === 'succeeded' ? 'ok' : 'off'}`;
            for (const b of document.querySelectorAll('[data-flash]')) b.disabled = false;
        },
    });

    try {
        await api('/api/kassigner/flash', { method: 'POST', body: { port, board: chosenBoard.asset, image: 'full' } });
    } catch (e) {
        inlineJob = null;
        panel.hidden = true;
        for (const b of document.querySelectorAll('[data-flash]')) b.disabled = false;
        toast(e.message, 'bad');
    }
});

// --- factory reset ---

/**
 * Putting a board back to what it shipped with. Separate from Setup because it
 * is the opposite of it, and not gated on KasSigner being switched on: somebody
 * finished with KasSigner should not need its firmware downloaded to be rid of it.
 *
 * Scan and restore, with no board to pick: only the M5Stack has a factory image
 * here. Nor could the panel pick for you -- the M5Stack and the Waveshare both
 * use the ESP32-S3's own USB port and announce themselves identically.
 */
const factoryBoard = () => Object.keys(kassignerFactory)[0] ?? null;

/** The factory image, loading it first if the tab never got it (a failed load at startup). */
async function ensureKassignerFactory() {
    if (!factoryBoard()) {
        const r = await api('/api/kassigner');
        kassignerFactory = r.factory || {};
        renderKassignerFactory();
    }
    const board = factoryBoard();
    if (!board) throw new Error('This panel has no factory firmware to restore.');
    return board;
}

function renderKassignerFactory() {
    const f = kassignerFactory[factoryBoard()];
    $('kassigner-factory-detect').disabled = !f;
    $('kassigner-factory-about').textContent = f
        ? `For the ${f.label}: M5Stack's factory firmware (${f.name}, ${f.publishedAt}), SHA-256 ${f.sha256}. ` +
          'Waveshare boards are not covered yet: Waveshare does not publish its factory software anywhere it can be checked against a hash.'
        : 'No factory firmware is available here.';
}

$('kassigner-factory-detect').addEventListener('click', async () => {
    const button = $('kassigner-factory-detect');
    const note = $('kassigner-factory-detect-note');
    button.disabled = true;
    note.textContent = 'Looking at the USB ports…';
    try {
        const { devices } = await api('/api/kassigner/devices');
        renderSerialDevices(
            $('kassigner-factory-devices'),
            devices,
            (port) => `<button type="button" class="danger" data-factory-port="${escapeHtml(port)}">Erase and restore</button>`,
            'Everything on the board is erased first. KasSigner never stores a seed on the board, so nothing is lost ' +
                'that power-off would not already have cleared.',
        );
        note.textContent = devices.length ? `${devices.length} serial device${devices.length === 1 ? '' : 's'} found.` : 'Nothing there yet.';
    } catch (e) {
        note.textContent = '';
        toast(e.message, 'bad');
    } finally {
        button.disabled = false;
    }
});

$('kassigner-factory-devices').addEventListener('click', async (event) => {
    const port = event.target.closest('[data-factory-port]')?.dataset.factoryPort;
    if (!port) return;
    let board;
    try {
        board = await ensureKassignerFactory();
    } catch (e) {
        toast(e.message, 'bad');
        return;
    }
    const f = kassignerFactory[board];
    if (
        !await askConfirm(
            `Erase ${port} and restore the ${f.label} factory software?\n\n` +
                'Only for the M5Stack. Everything on the board is erased, KasSigner included. ' +
                'To use it as a KasSigner again, write the firmware from Setup.',
        )
    ) {
        return;
    }
    const panel = $('kassigner-factory-run');
    const state = $('kassigner-factory-state');
    const buttons = () => document.querySelectorAll('[data-factory-port]');
    panel.hidden = false;
    state.textContent = 'working';
    state.className = 'tag';
    for (const b of buttons()) b.disabled = true;

    claimJob('Restore factory firmware', {
        el: $('kassigner-factory-log'),
        state,
        onEnd: (job) => {
            state.textContent = job.status === 'succeeded' ? 'done' : 'failed';
            state.className = `tag ${job.status === 'succeeded' ? 'ok' : 'off'}`;
            for (const b of buttons()) b.disabled = false;
        },
    });

    try {
        await api('/api/kassigner/factory-restore', { method: 'POST', body: { port, board } });
    } catch (e) {
        inlineJob = null;
        panel.hidden = true;
        for (const b of buttons()) b.disabled = false;
        toast(e.message, 'bad');
    }
});

// --- updates ---

async function loadKassignerReleases({ force = false } = {}) {
    const select = $('kassigner-release');
    const { releases } = await api(`/api/kassigner/releases${force ? '?force=1' : ''}`);
    const stable = releases.filter((r) => !r.prerelease);
    const pre = releases.filter((r) => r.prerelease);
    const opts = (list) => list.map((r) => `<option value="${escapeHtml(r.tag)}">${escapeHtml(r.tag)}</option>`).join('');
    select.innerHTML =
        '<option value="">newest release</option>' +
        (stable.length ? `<optgroup label="Releases">${opts(stable)}</optgroup>` : '') +
        (pre.length ? `<optgroup label="Prereleases">${opts(pre)}</optgroup>` : '');
    if (kassignerState?.release) select.value = kassignerState.release;
    return releases;
}

$('kassigner-releases-scan').addEventListener('click', async () => {
    try {
        const r = await loadKassignerReleases({ force: true });
        toast(`${r.length} releases upstream.`);
    } catch (e) {
        toast(e.message, 'bad');
    }
});

$('kassigner-check').addEventListener('click', async () => {
    const status = $('kassigner-update-status');
    setUpdateStatus(status, 'checking', 'Checking GitHub…');
    try {
        const releases = await loadKassignerReleases({ force: true });
        const newest = releases.find((r) => !r.prerelease) ?? releases[0];
        const have = kassignerState?.release;
        if (!have) {
            setUpdateStatus(status, 'info', `${newest.tag} is the newest release. Nothing is downloaded here yet.`);
        } else if (have === newest.tag) {
            setUpdateStatus(status, 'current', `You have ${have}, which is the newest.`);
        } else {
            setUpdateStatus(status, 'available', `${newest.tag} is out, and you have ${have}.`);
        }
    } catch (e) {
        setUpdateStatus(status, 'error', e.message);
    }
});

$('kassigner-fetch').addEventListener('click', async () => {
    const tag = $('kassigner-release').value || null;
    await runAction({
        key: 'kassigner',
        title: tag ? `Fetching KasSigner ${tag}` : 'Fetching the newest KasSigner firmware',
        note: 'Downloaded from the release and checked against the hashes it publishes.',
        request: () => api('/api/kassigner', { method: 'PUT', body: { enabled: true, tag } }),
    });
});

// ---------------------------------------------------------------- proxies ---

let proxies = [];
// The kinds a proxy host can forward to, as the server defines them. The dialog
// used to carry its own copy in markup, which went stale the moment the apps
// became targets: editing a Nextcloud host showed an empty "Forwards to".
let targetKinds = {};
// The public names a proxy host can be for, with whether each is on the tunnel.
let proxyNames = [];

async function loadProxies() {
    const r = await api('/api/proxies');
    proxies = r.proxies;
    targetKinds = r.targets ?? {};
    proxyNames = r.names ?? [];
    renderUnsafeRpcNotice();

    // Reflect whether the proxy is running before anything else: with it off,
    // adding a host would write config nothing is serving.
    const on = Boolean(r.enabled);
    const badge = $('proxy-state');
    badge.textContent = containerWord(r.container);
    badge.className = `tag ${!r.container?.exists ? 'off' : r.container.running ? 'ok' : ''}`;
    // The dot follows the container, not the saved setting: with the proxy
    // installed and stopped this used to stay green, and disagree with the
    // services poll writing the same dot from what docker says.
    setNavHealth('proxy', r.container?.running ? 'ok' : on ? 'bad' : 'off');

    // With the proxy off, the settings are not just unusable, they are
    // misleading: a saved host writes nginx config nothing is serving. So the
    // page says what to do rather than showing controls that cannot work.
    $('proxy-config').hidden = !on;

    // With nothing else on the page, a full-width card of two sentences is
    // mostly empty space; narrowed and centred it reads as the one thing there
    // is to do. It goes back to full width once the settings are under it.
    $('tab-proxy').classList.toggle('alone', !on);

    for (const id of ['proxy-reload']) {
        const button = $(id);
        button.disabled = !on;
        button.title = on ? '' : 'Switch Tunnel & domains on first.';
    }

    $('px-names').innerHTML = proxyNames.map((n) => `<option value="${escapeHtml(n.domain)}"></option>`).join('');

    // The one table on this page is the service view, which reads the same
    // proxy list back from its own endpoint.
    await loadPublish();
}

// ------------------------------------------------- services and domains ---

/**
 * The whole of this page. It asks "what do you want reachable" rather than
 * "what is an upstream", and the wizard behind the Set up button answers every
 * other question -- the name, its DNS record, whatever the service needs
 * switched on -- so that nobody has to learn nginx or Cloudflare to publish a
 * node. The proxy-host dialog is still here for the details, reached from a
 * published row rather than from a screen of its own.
 */

async function loadPublish() {
    try {
        publishState = await api('/api/publish');
        if ($('shared-client-notice')) $('shared-client-notice').hidden = !publishState.sharedClientAddress;
        const p = publishState.panel;
        // The panel needs a name of its own, and was taken off one it shared when it started.
        const moved = p?.movedOff?.domains ?? [];
        $('panel-moved-off').hidden = !moved.length;
        $('panel-moved-off').textContent = moved.length
            ? `This control panel no longer answers on ${moved.join(', ')}: it needs a name of its own, and ${
                  moved.length > 1 ? 'those also served' : 'that one also served'
              } something else. The other services there still work. Set up the panel on a name of its own to reach it from outside again.`
            : '';
        if (p) {
            $('panel-port').value = p.port;
            $('panel-port-state').textContent = `This panel answers on port ${p.port}.`;
            const lan = $('panel-lan');
            if (lan) {
                lan.checked = Boolean(p.lan);
                // Never offered without a password: the panel controls Docker.
                lan.disabled = !p.lan && !p.hasPassword;
                $('panel-lan-state').textContent = p.lan
                    ? `Other machines on your network can open it at this computer's address, port ${p.port} (bound to ${p.bind}).`
                    : p.hasPassword
                      ? `Only this machine can open it (bound to ${p.bind}).`
                      : `Only this machine can open it. Set an admin password first to open it to your network.`;
            }
        }
    } catch {
        // The proxy card above already reports anything that is actually wrong.
        return;
    }
    renderTunnel();
    renderNames();
    renderPublishServices();
}

const tunnelConnected = () => publishState.tunnel?.mode === 'connected';

/** The Cloudflare connection: a form to connect, or how the tunnel is doing. */
function renderTunnel() {
    const t = publishState.tunnel ?? {};
    const connected = t.mode === 'connected';
    $('tunnel-setup').hidden = connected;
    $('tunnel-live').hidden = !connected;
    $('tunnel-disconnect-card').hidden = t.mode === 'off';
    $('tunnel-legacy').hidden = t.mode !== 'legacy';
    $('tunnel-legacy-id').textContent = t.tunnelId ?? '–';

    if (!connected) return;
    // Cloudflare's own word for the tunnel when it can be asked; the connector's
    // view of itself otherwise.
    const cfStatus = t.cloudflare?.status;
    const running = t.container?.running;
    const [word, cls] = !running
        ? ['connector stopped', 'off']
        : cfStatus === 'healthy' || t.connection?.ready
          ? ['healthy', 'ok']
          : cfStatus === 'degraded'
            ? ['degraded', 'warn']
            : ['connecting', 'warn'];
    $('tunnel-state').textContent = word;
    $('tunnel-state').className = `tag ${cls}`;
    $('tunnel-account').textContent = t.accountName || '–';
    $('tunnel-name').textContent = t.tunnelName || '–';
    $('tunnel-zones').textContent = (t.zones ?? []).map((z) => z.name).join(', ') || '–';
}

/**
 * A host that no row under Public addresses owns: something else on the network,
 * or a kind the rows do not offer (one made by hand before, say). It is changed
 * and taken off here, since nowhere else shows it.
 */
const isExtraHost = (h) => h.kind === 'custom' || !publishState.services.some((s) => s.kind === h.kind);

/** What one host on a name is, in words. */
function hostWords(h) {
    const what = h.target ? h.target : serviceLabel(h.kind);
    const where = h.path === '/' ? '' : ` at ${h.path}`;
    return `${what}${where}${h.enabled ? '' : ' (disabled)'}`;
}

/** Every name, what is on it, whether it is on the tunnel, and a way to retry, change or remove. */
function renderNames() {
    const list = $('names-list');
    const domains = publishState.domains ?? [];
    if (!domains.length) {
        list.innerHTML = '<p class="muted">No names yet. <strong>Set up</strong> on a service above makes the first one.</p>';
        return;
    }
    list.innerHTML = `<table class="proxies"><tbody>${domains
        .map((d) => {
            const state =
                d.tunnel === 'on'
                    ? '<span class="tag ok">on the tunnel</span>'
                    : `<span class="tag warn" title="${escapeHtml(d.problem ?? '')}">not on the tunnel</span>`;
            const hosts = d.hosts ?? [];
            const serving = hosts.length
                ? hosts
                      .map((h) =>
                          isExtraHost(h)
                              ? `<span class="name-host">${escapeHtml(hostWords(h))}
                    <button type="button" class="ghost mini" data-host-options="${escapeHtml(h.id)}" title="Password, IP allowlist, rate limit, custom nginx.">Options</button>
                    <button type="button" class="ghost mini danger" data-host-off="${escapeHtml(h.id)}">Take off</button></span>`
                              : `<span class="name-host">${escapeHtml(hostWords(h))}</span>`,
                      )
                      .join('')
                : '<span class="name-host muted">nothing on it yet</span>';
            const actions = [
                d.tunnel !== 'on' && tunnelConnected() ? `<button type="button" class="ghost mini" data-name-retry="${escapeHtml(d.id)}">Retry</button>` : '',
                hosts.length ? '' : `<button type="button" class="ghost mini danger" data-name-del="${escapeHtml(d.id)}">Remove</button>`,
            ].join(' ');
            return `<tr>
          <td><a href="https://${escapeHtml(d.domain)}/" target="_blank" rel="noreferrer noopener"><strong>${escapeHtml(d.domain)}</strong></a>
            <small class="service-detail">${serving}</small>
            ${d.tunnel !== 'on' && d.problem ? `<small class="error">${escapeHtml(d.problem)}</small>` : ''}</td>
          <td>${state}</td>
          <td class="row-actions">${actions}</td>
        </tr>`;
        })
        .join('')}</tbody></table>`;
}

$('names-list').addEventListener('click', async (event) => {
    const { nameRetry, nameDel, hostOptions, hostOff } = event.target.dataset ?? {};
    if (hostOptions) return openProxyDialog(proxies.find((p) => p.id === hostOptions));
    if (hostOff) {
        const proxy = proxies.find((p) => p.id === hostOff);
        const where = `${proxy?.domain ?? 'that name'}${(proxy?.path ?? '/') === '/' ? '' : proxy.path}`;
        if (!(await askConfirm(`Stop publishing it on ${where}?\n\nThe name stays on your list, on the tunnel, for something else.`))) return;
        try {
            await api(`/api/proxies/${hostOff}`, { method: 'DELETE' });
            toast(`${where} is no longer published.`);
        } catch (e) {
            toast(e.message, 'bad');
        }
        return loadProxies().catch(() => {});
    }
    if (nameRetry) {
        event.target.disabled = true;
        try {
            await api(`/api/domains/${nameRetry}/retry`, { method: 'POST' });
            toast('It is on the tunnel now.', 'good');
        } catch (e) {
            toast(e.message, 'bad');
        }
        return loadProxies().catch(() => {});
    }
    if (!nameDel) return;
    const record = publishState.domains.find((d) => d.id === nameDel);
    if (!(await askConfirm(`Remove ${record?.domain}?\n\nNothing is published on it. Its DNS record is removed from Cloudflare too.`))) return;
    try {
        await api(`/api/domains/${nameDel}`, { method: 'DELETE' });
        await loadProxies();
    } catch (e) {
        toast(e.message, 'bad');
    }
});

/** What a target kind reads as, for "in use by" and for taken-domain options. */
const serviceLabel = (kind) => publishState.services.find((s) => s.kind === kind)?.label ?? 'another proxy host';

// What each network view offers to publish: the testnet view is the testnet indexer
// (plus this panel, which serves both); mainnet is everything else.
const publishableInView = (s) => (networkView === 'testnet' ? s.testnet || s.key === 'panel' : !s.testnet);

function renderPublishServices() {
    const { services } = publishState;
    const connected = tunnelConnected();

    $('publish-body').innerHTML = services
        .filter(publishableInView)
        .map((s) => {
            const proxy = proxies.find((p) => p.id === s.proxyId);
            const name = (publishState.domains ?? []).find((d) => d.domain === s.domain);

            // "not running" is a state, not a problem: a domain can be assigned
            // now and answer when the service is started. "unavailable" is the
            // one that means the panel will refuse.
            const status = s.blocked
                ? `<span class="tag off" title="${escapeHtml(s.reason)}">unavailable</span>`
                : s.ready
                  ? '<span class="tag ok">ready</span>'
                  : `<span class="tag" title="${escapeHtml(s.reason ?? '')}">not running</span>`;

            const address = s.multiple
                ? s.count
                    ? `<span class="muted">${s.count} published, under Your names</span>`
                    : '<span class="muted">–</span>'
                : s.url
                ? `${
                      // grpcs:// is for apps; a browser cannot open it, so it is shown, not linked.
                      s.url.startsWith('grpcs://')
                          ? `<code>${escapeHtml(s.url)}</code>`
                          : `<a href="${escapeHtml(s.url)}" target="_blank" rel="noreferrer noopener">${escapeHtml(s.domain)}${
                                s.path && s.path !== '/' ? escapeHtml(s.path) : ''
                            }</a>`
                  }${name && name.tunnel !== 'on' ? ' <span class="tag warn" title="See Your names below.">not on the tunnel</span>' : ''}${
                      proxy?.auth?.enabled ? ' <span class="tag">password</span>' : ''
                  }${(proxy?.allowlist || []).length ? ' <span class="tag">ip filter</span>' : ''}`
                // The button beside this already says "Set up", so repeating
                // "not published" here would be two answers to one question.
                : '<span class="muted">–</span>';

            // Setting up and moving to another name are the same walk from a
            // different starting point, so one button covers both. Everything
            // the advanced screen offers for a host is on the row that host
            // belongs to: open the details, take it down.
            const why = s.blocked ? s.reason : connected ? '' : 'Connect your Cloudflare account first, above.';
            const actions = why
                ? `<button class="ghost" disabled title="${escapeHtml(why)}">Set up</button>${
                      s.domain ? ` <button class="ghost danger" data-unpublish="${s.key}">Unpublish</button>` : ''
                  }`
                : [
                      `<button class="primary" data-setup="${s.key}">${s.domain ? 'Change' : s.multiple && s.count ? 'Add another' : 'Set up'}</button>`,
                      s.proxyId ? `<button class="ghost" data-options="${s.proxyId}" title="Basic auth, IP allowlist, rate limit, custom nginx.">Options</button>` : '',
                      s.domain ? `<button class="ghost danger" data-unpublish="${s.key}">Unpublish</button>` : '',
                  ]
                      .filter(Boolean)
                      .join(' ');

            return `<tr title="${escapeHtml(`Forwards to ${s.upstreamLabel}`)}">
      <td><span class="service-name">${escapeHtml(s.label)}</span><small class="service-detail">${escapeHtml(s.detail)}</small></td>
      <td>${status}</td>
      <td>${address}</td>
      <td class="row-actions">${actions}</td>
    </tr>`;
        })
        .join('');
}

// Everything a published address needs is on its own row: set it up, open the
// details, take it down.
$('publish-body').addEventListener('click', async (event) => {
    const { setup, unpublish, options } = event.target.dataset ?? {};
    if (setup) return openSetup(setup);
    if (options) return openProxyDialog(proxies.find((p) => p.id === options));
    if (!unpublish) return;

    const service = publishState.services.find((s) => s.key === unpublish);
    if (!await askConfirm(`Stop publishing ${service?.label ?? unpublish} on ${service?.domain}?\n\nThe name stays on your list, on the tunnel, for something else.`)) {
        return;
    }
    event.target.disabled = true;
    try {
        await api(`/api/publish/${unpublish}`, { method: 'POST', body: { domain: null } });
        toast(`${service?.label ?? unpublish} is no longer published`);
        await loadProxies();
    } catch (e) {
        toast(e.message, 'bad');
        event.target.disabled = false;
    }
});

// --- the Cloudflare connection (lib/cloudflare.js) ---

$('tunnel-connect').addEventListener('click', async () => {
    const input = $('tunnel-token');
    const token = input.value.trim();
    if (!token) return toast('Paste the API token from Cloudflare first.', 'bad');
    const job = await queueAction({
        title: 'Connecting Cloudflare',
        request: (headers) => api('/api/cloudflare/connect', { method: 'POST', body: { token }, headers }),
    });
    if (job?.ok) input.value = '';
    loadProxies().catch(() => {});
});

$('tunnel-disconnect').addEventListener('click', async () => {
    const legacy = publishState.tunnel?.mode === 'legacy';
    const question = legacy
        ? 'Stop the tunnel from the Cloudflare dashboard?\n\nEvery name it carries stops answering. Its routes and DNS records stay in the dashboard until you remove them there.'
        : 'Disconnect from Cloudflare?\n\nEvery name stops answering and its DNS record is removed. Your names and the services on them stay listed here, and connecting again puts them back.';
    if (!(await askConfirm(question))) return;
    await queueAction({
        title: 'Disconnecting Cloudflare',
        request: (headers) => api('/api/cloudflare/disconnect', { method: 'POST', headers }),
    });
    loadProxies().catch(() => {});
});

// A button elsewhere on a page that opens one of its sub-tabs, like the link
// from the connect form to the Setup API token guide.
for (const button of document.querySelectorAll('[data-goto-subtab]')) {
    button.addEventListener('click', () => selectSubtab(button.closest('section'), button.dataset.gotoSubtab));
}

// The connector comes up a few seconds after connecting, so the tab watches it.
let tunnelTimer = null;
function setTunnelPolling(active) {
    clearInterval(tunnelTimer);
    tunnelTimer = null;
    if (!active) return;
    loadProxies().catch(() => {});
    tunnelTimer = setInterval(
        noOverlap(async () => {
            const t = await api('/api/cloudflare').catch(() => null);
            if (!t) return;
            publishState.tunnel = t;
            renderTunnel();
        }),
        5000,
    );
}

// -------------------------------------------------------- browser extension ---
//
// Built on this machine (Install in the sidebar), loaded into a browser in developer mode. The
// tab says where the unpacked build is, offers the zips, and rebuilds from the repository.

let extensionInstalled = null;
let extensionBuild = null;

async function loadExtension() {
    const r = await api('/api/extension');
    const b = r.build;
    extensionBuild = b;
    const tag = $('extension-state');
    tag.textContent = b ? `v${b.version ?? '?'}` : 'not built';
    tag.className = `tag ${b ? 'ok' : 'off'}`;

    const info = $('extension-build-info');
    info.hidden = !b;
    if (b) {
        info.className = 'verdict ok';
        info.textContent = `Version ${b.version ?? '?'}, built from ${String(b.sha ?? '').slice(0, 7) || 'an unknown commit'}${b.builtAt ? ` on ${new Date(b.builtAt).toLocaleString()}` : ''}.`;
    }
    for (const target of Object.keys(r.targets)) {
        $(`extension-folder-${target}`).textContent = b?.folders?.[target] ?? 'Not built yet. Install it from the sidebar.';
        $(`extension-dl-${target}`).disabled = !b;
    }
    $('extension-build').textContent = b?.sha ? `Built from ${b.sha.slice(0, 7)} (${b.ref})${b.builtAt ? ` on ${new Date(b.builtAt).toLocaleString()}` : ''}` : 'Not built yet.';
    $('extension-rebuild').disabled = !b;
}

for (const target of ['chromium']) {
    $(`extension-dl-${target}`).addEventListener('click', () => {
        location.href = `/api/extension/download/${target}`;
    });
}

$('extension-check').addEventListener('click', async () => {
    const status = $('extension-update-status');
    const button = $('extension-check');
    button.disabled = true;
    status.textContent = 'Checking…';
    try {
        const latest = await api('/api/extension/latest');
        const behind = Boolean(extensionBuild?.sha) && latest.sha !== extensionBuild.sha;
        status.textContent = !extensionBuild
            ? `Latest is ${latest.shortSha}: ${latest.message}`
            : behind
              ? `Update available: ${latest.shortSha}, ${latest.message}`
              : 'Up to date.';
        $('extension-update').disabled = !behind;
    } catch (e) {
        status.textContent = e.message;
    } finally {
        button.disabled = false;
    }
});

async function buildExtension(title) {
    // Into the Update Queue, where its build log can be watched (System, Update Queue).
    await queueAction({ title, request: (headers) => api('/api/extension/build', { method: 'POST', headers }) });
    $('extension-update').disabled = true;
    $('extension-update-status').textContent = 'Not checked yet.';
    loadExtension().catch(() => {});
}
$('extension-update').addEventListener('click', () => buildExtension('Updating the K Extension'));
$('extension-rebuild').addEventListener('click', () => buildExtension('Rebuilding the K Extension'));

// ------------------------------------------------------- kassigner verify ---

/**
 * Runs the firmware check and shows the whole comparison.
 *
 * The output is the feature, not the verdict: this is a device that holds keys,
 * and "trust me, it matched" is worth less than a log naming both hashes for
 * every file. So it streams into the tab rather than a modal that closes.
 */
$('kassigner-verify-btn').addEventListener('click', async () => {
    const button = $('kassigner-verify-btn');
    const state = $('kassigner-verify-state');

    button.disabled = true;
    state.textContent = 'checking';
    state.className = 'tag';

    claimJob('Verify KasSigner', {
        el: $('kassigner-verify-log'),
        state,
        onEnd: (job) => {
            const ok = job.status === 'succeeded';
            state.textContent = ok ? 'matches the release' : 'failed';
            state.className = `tag ${ok ? 'ok' : 'off'}`;
            button.disabled = false;
        },
    });

    try {
        await api('/api/kassigner/verify', { method: 'POST', body: {} });
    } catch (e) {
        inlineJob = null;
        state.textContent = 'failed';
        state.className = 'tag off';
        button.disabled = false;
        toast(e.message, 'bad');
    }
});

// ------------------------------------------------------ kassigner rebuild ---

/** The last rebuild's verdict, kept in kassigner.json: shown until the next one. */
function renderKassignerRebuild(rb) {
    const last = $('kassigner-rebuild-last');
    const state = $('kassigner-rebuild-state');
    if (!last || !state) return;
    last.hidden = !rb;
    if (!rb) return;
    const when = new Date(rb.at).toLocaleString();
    last.textContent = rb.ok
        ? `${rb.tag} rebuilt on ${when}: all ${rb.files} files identical to its SHA256SUMS (commit ${String(rb.commit).slice(0, 12)}).`
        : `${rb.tag} rebuilt on ${when}: ${rb.differ.length} of ${rb.files} files differ${rb.signOk ? '' : ', and SIGN.TXT does not match'}. Don't flash this release until that is explained.`;
    if (!$('kassigner-rebuild-btn').disabled) {
        state.textContent = rb.ok ? `${rb.tag} reproduced` : `${rb.tag} differs`;
        state.className = `tag ${rb.ok ? 'ok' : 'off'}`;
    }
}

/**
 * Rebuilds the release from source and compares. Like Verify, the log is the point: it names
 * every file that matched or didn't, so it streams into the tab.
 */
$('kassigner-rebuild-btn').addEventListener('click', async () => {
    // Always the newest release: the server asks GitHub which that is when the job runs.
    if (!await askConfirm(
        'Rebuild the newest KasSigner release from source and compare it with what the release publishes?\n\n' +
            'It needs about 40 GB of free disk while it runs and often takes an hour or more. ' +
            'Other jobs in the Update Queue wait behind it. Its build space and cache are removed when it ends.',
    )) return;
    const button = $('kassigner-rebuild-btn');
    const state = $('kassigner-rebuild-state');
    button.disabled = true;
    state.textContent = 'rebuilding';
    state.className = 'tag';

    claimJob('Rebuild KasSigner', {
        el: $('kassigner-rebuild-log'),
        state,
        onEnd: (job) => {
            button.disabled = false;
            // A mismatch fails the job too; the saved verdict (renderKassignerRebuild) tells it
            // apart from a build that never finished.
            state.textContent = job.status === 'succeeded' ? 'reproduced' : job.status === 'cancelled' ? 'cancelled' : 'failed';
            state.className = `tag ${job.status === 'succeeded' ? 'ok' : 'off'}`;
            loadKassigner().catch(() => {});
        },
    });

    try {
        await api('/api/kassigner/rebuild', { method: 'POST', body: {} });
    } catch (e) {
        inlineJob = null;
        state.textContent = 'failed';
        state.className = 'tag off';
        button.disabled = false;
        toast(e.message, 'bad');
    }
});

// -------------------------------------------------------------- lifecycle ---

/**
 * Install, run, uninstall.
 *
 * The sidebar switch used to mean "exists or does not", so turning something
 * off threw away an hour of building. Now a service that has never been
 * installed offers a button that says so, and the switch only appears once
 * there is something to switch: from then on it starts and stops, and nothing
 * it does removes anything.
 *
 * Removing is its own tab, per service, and says what it will delete.
 */
let serviceState = {};

const UNINSTALL_COPY = {
    kachat: 'the indexed chat history and its Postgres database',
    desktop: 'nothing: it keeps no state of its own',
    nextcloud: 'every photo, video and voice message sent from it, and the contacts backups in it. Every link sent from it stops working',
    bot: 'nothing it collected. Its settings, including the wallet key, stay in the stack directory and are kept',
    node: 'the entire synced blockchain. Tens of gigabytes, and days of syncing to get back',
    kassigner: 'the downloaded firmware and the record of what was verified. A device you have already flashed is unaffected',
    extension: 'the built extension folders and zips. A browser that already loaded it keeps working until you remove it on its extensions page',
    mining: "the bridge's own share and block records",
    proxy: 'nothing. Your names, the services on them and the Cloudflare connection live in the stack directory and are kept',
    translate: 'the downloaded language models, which are several gigabytes and have to be fetched again',
    'node-testnet': 'the synced testnet-10 chain. The mainnet node is not touched',
    'mining-testnet': "the testnet bridge's share and block records. Mainnet mining is not touched",
    'cpuminer-testnet': 'only the miner container. Your testnet rewards stay on the chain at your address. Mainnet mining is not touched',
    'kachat-testnet': 'the testnet indexed history and its Postgres database. The mainnet indexer and Usernames are not touched',
    'kachat-domains':
        'the mainnet .kachat registry it indexed (its Postgres database) and the verified manifest it published. The registry tooling stays if testnet still uses it. .kachat names stop answering on mainnet until it is installed again. Testnet is not touched',
    'kachat-domains-testnet':
        'the testnet .kachat registry it indexed (its Postgres database) and the verified manifest it published. The registry tooling stays if mainnet still uses it. .kachat names stop answering on testnet until it is installed again. Mainnet is not touched',
};

async function loadServices() {
    try {
        serviceState = (await api('/api/services')).services ?? {};
    } catch {
        return;
    }
    for (const [key, state] of Object.entries(serviceState)) {
        // The *-testnet units have no sidebar row of their own; the shared
        // Kaspad/Mining/Indexer rows render them when the testnet view is on. Every
        // one of them, not just the switch-driven ones: the testnet stratum bridge
        // (mining-testnet) also lives on the Mining tab, and drawing its gate here put
        // "Stratum bridge (testnet-10) is not installed" over mainnet's Mining tab.
        if (TESTNET_UNIT_VALUES.has(key) || key.endsWith('-testnet')) continue;
        // Push has no container, so it gets no Install button or "stopped = red" treatment: just
        // the switch (on = master flag) and a dot that reads grey off, green on, amber on-but-no-keys.
        // It runs inside the K-Digital-Freedom-Indexer, so until that is installed the switch is locked and
        // the tab sends you to the indexer instead.
        if (key === 'push') {
            const installed = Boolean(state?.installed);
            const on = installed && Boolean(state?.running);
            setNavSwitch('push', on, { disabled: !installed });
            const label = navSwitch('push')?.closest('.switch');
            if (label) label.title = installed ? 'Turn the push service on or off' : 'Install the K-Digital-Freedom-Indexer first: it is what sends the pushes';
            setNavHealth('push', !on ? 'absent' : state?.configured ? 'ok' : 'warn');
            renderPushGate(installed);
            continue;
        }
        renderServiceRow(key, state);
        renderInstallGate(key, state);
    }
    // The one service with no sidebar row, so renderServiceRow leaves it alone.
    renderTranslateRow(serviceState.translate);
    // The extension tab shows its build, which only changes when it is installed or removed.
    const extInstalled = Boolean(serviceState.extension?.installed);
    if (extInstalled !== extensionInstalled) {
        extensionInstalled = extInstalled;
        loadExtension().catch(() => {});
    }
    renderUninstallCards();
    // Its page reads more than this poll knows, so it is read again whenever
    // the switch or an install changes what this poll does know.
    const nc = serviceState.nextcloud;
    if (nc && ncState && (nc.installed !== ncState.installed || nc.running !== ncState.running)) loadNextcloud();
}

/**
 * The same Install-then-switch pair as a sidebar row, for the one service that
 * does not have one: the translation engine lives on the indexer's own tab.
 */
function renderTranslateRow(state) {
    const button = $('translate-install');
    const label = $('translate-switch-label');
    if (!button || !label) return;

    const installed = Boolean(state?.installed);
    button.hidden = installed;
    label.hidden = !installed;

    const input = navSwitch('translate');
    if (input && installed && input.dataset.busy !== '1') input.checked = Boolean(state.running);
}

/** The sidebar row: a button before it exists, a switch after. */
function renderServiceRow(key, state) {
    const input = navSwitch(key);
    if (!input) return;
    const label = input.closest('.switch');
    const row = label?.closest('.nav-row');
    if (!row) return;

    // In the testnet view, a shared row (node/mining/kachat) reflects and installs
    // its *-testnet unit instead. The testnet units carry the same `tab` as their
    // mainnet twin, so the health dot still resolves to the right light.
    const unitKey = effectiveService(key);
    if (unitKey !== key) state = serviceState[unitKey] ?? { installed: false, running: false, tab: state?.tab };

    let button = row.querySelector('[data-install]');
    if (!button) {
        button = document.createElement('button');
        button.className = 'nav-install';
        button.textContent = 'Install';
        row.appendChild(button);
    }
    button.dataset.install = unitKey;

    const installed = Boolean(state?.installed);
    // Something with nothing to run gets the Install button like everything
    // else, and then no control at all. KasSigner's switch used to be its
    // install -- flipping it downloaded firmware -- which left it showing a
    // toggle where every other service showed Install, and a toggle that
    // claimed to start something that does not run.
    const runnable = state?.runnable !== false;

    button.hidden = installed;
    if (label) label.hidden = !installed || !runnable;

    // Set before any tab has been opened, so a service nobody has looked at
    // still shows the right colour.
    // Something with nothing to run (KasSigner, the browser extension) is fine once it is installed.
    setNavHealth(state?.tab ?? key, !installed ? 'absent' : !runnable || state.running ? 'ok' : 'bad');

    // A switch that is showing should say what is actually true, without
    // waiting for the next status poll to correct it.
    if (installed && runnable && input.dataset.busy !== '1') input.checked = Boolean(state.running);
}

/**
 * A service that is not installed has nothing to show, so it does not show it.
 *
 * The page underneath is real markup with empty numbers and dead switches, and
 * reading it as though it meant something is the obvious mistake. Blurred and
 * covered, it reads as what it is: a preview of what installing gets you.
 */
function renderInstallGate(key, state) {
    // In the testnet view the shared tabs gate on their *-testnet unit's install
    // state (and install it).
    const unitKey = effectiveService(key);
    if (unitKey !== key) state = serviceState[unitKey] ?? { installed: false, tab: state?.tab, label: state?.label };

    // The switch key and the tab name are not always the same word: the node's
    // switch is 'node' and its tab is 'kaspad'.
    const section = document.getElementById(`tab-${state?.tab ?? key}`);
    if (!section) return;

    const installed = Boolean(state?.installed);
    section.classList.toggle('not-installed', !installed);

    let gate = section.querySelector(':scope > .install-gate');
    if (installed) return gate?.remove();

    // Left alone while its install runs: the overlay in front of it has the
    // log, and rebuilding this would put a live Install button back underneath.
    if (pendingAction?.key === unitKey && gate) return;

    if (!gate) {
        gate = document.createElement('div');
        gate.className = 'install-gate';
        section.appendChild(gate);
    }
    // Already built and still saying the same thing. The poll comes round every
    // ten seconds and there is nothing here that changes in between. Keyed by
    // view too, so flipping Mainnet/Testnet rebuilds it for the other unit.
    if (gate.dataset.builtFor === `${unitKey}:${networkView}`) return;
    gate.dataset.builtFor = `${unitKey}:${networkView}`;

    const label = escapeHtml(state?.label ?? unitKey);
    gate.innerHTML = `
      <div class="install-gate-card">
        <h3>${label} is not installed</h3>
        <p class="muted">${
            unitKey === 'extension'
                ? 'Installing builds the extension from its repository on this machine, ready to load in your browser in developer mode. Nothing runs here.'
                : state?.runnable === false
                ? 'Installing downloads the firmware and checks it against the hashes the release publishes.'
                : 'Installing builds its image and creates its container. It stays switched off afterwards -- the switch in the sidebar is what starts it. Everything behind this is what it will look like.'
        }</p>
        <button class="primary big" data-install="${escapeHtml(unitKey)}">Install ${label}</button>
      </div>`;
}

/**
 * The Push tab's cover while no K-Digital-Freedom-Indexer is installed. Push has nothing to install of its
 * own (it runs inside the indexer), so instead of an Install button it points to the indexer.
 */
function renderPushGate(installed) {
    const section = $('tab-push');
    if (!section) return;
    section.classList.toggle('not-installed', !installed);
    let gate = section.querySelector(':scope > .install-gate');
    if (installed) return gate?.remove();
    if (gate) return;
    gate = document.createElement('div');
    gate.className = 'install-gate';
    gate.innerHTML = `
      <div class="install-gate-card">
        <h3>Push Service needs the K-Digital-Freedom-Indexer</h3>
        <p class="muted">Push notifications are sent by the K-Digital-Freedom-Indexer, so there is nothing to install here on its own. Install the indexer on its tab, and this tab and the switch in the sidebar open up.</p>
        <button class="primary big" data-push-goto="kachat">Go to K-Digital-Freedom-Indexer</button>
      </div>`;
    gate.querySelector('[data-push-goto]').addEventListener('click', () => document.querySelector('.nav-item[data-tab="kachat"]')?.click());
    section.appendChild(gate);
}

/**
 * Rebuilt only when something actually changed. These cards carry a checkbox
 * somebody may have just ticked, and the services poll comes round every ten
 * seconds; rewriting the markup underneath them would untick it.
 */
let uninstallSignature = null;

function renderUninstallCards() {
    const signature = `${networkView}|${Object.entries(serviceState)
        .map(([key, state]) => `${key}:${state?.installed ? 1 : 0}`)
        .join(',')}`;
    if (signature === uninstallSignature) return;
    uninstallSignature = signature;

    for (const card of document.querySelectorAll('.uninstall-card')) {
        // In the Testnet view the node / mining / indexer cards remove the testnet unit.
        const key = effectiveService(card.dataset.uninstall);
        const state = serviceState[key];
        const installed = Boolean(state?.installed);

        // The testnet node and miner share mainnet's images, so they never remove any; the
        // testnet indexer has its own image (KQS-008) and removes it like any service.
        const testnetUnit = TESTNET_UNIT_VALUES.has(key) && key !== 'kachat-testnet' && key !== 'kachat-domains-testnet';
        const removes = key.startsWith('kachat-domains')
            ? `Removes the ${networkView} Usernames server (its containers and image) and, by default, its database. The registry tooling is shared by both networks and goes only when neither has it installed.`
            : testnetUnit
              ? 'Removes the testnet containers and, by default, their data. The images are shared with mainnet, so they are kept (Global settings → Clear cache frees them when nothing uses them).'
              : 'Removes the containers, the images built for it, and by default its data.';
        // One nginx serves both networks: there is no testnet-only proxy to remove.
        const sharedProxy =
            key === 'proxy' && networkView === 'testnet'
                ? `<div class="notice"><p><strong>Shared with mainnet.</strong> There is one proxy for both networks, so this removes the proxy mainnet uses too: every published mainnet and testnet name stops answering until it is installed again. Your names and the Cloudflare connection are kept.</p></div>`
                : '';
        card.innerHTML = `
      <h3>Uninstall ${escapeHtml(state?.label ?? key)}</h3>
      <p class="muted">
        ${removes}
        Everything else in the panel leaves all of that alone: stopping a service
        keeps it, and this is the only place that does not.
      </p>
      ${sharedProxy}
      <div class="notice">
        <p><strong>What goes:</strong> ${escapeHtml(UNINSTALL_COPY[key] ?? 'its data')}.</p>
        <p class="muted">Installing it again afterwards starts from nothing, and rebuilds.</p>
      </div>
      <label class="check">
        <input type="checkbox" data-keepdata="${key}"> Keep the data, remove only the containers and images
      </label>
      ${
          installed
              ? `<label class="stack">Type <code>${escapeHtml(key)}</code> to confirm
        <span class="row">
          <input data-uninstall-typed="${key}" placeholder="${escapeHtml(key)}" size="20" autocomplete="off" spellcheck="false">
          <button class="ghost danger" data-douninstall="${key}" disabled>Uninstall</button>
        </span>
      </label>`
              : `<div class="row">
        <button class="ghost danger" disabled>Not installed</button>
        <span class="muted">There is nothing here to remove.</span>
      </div>`
      }`;
    }
}

document.addEventListener('click', async (event) => {
    const key = event.target?.dataset?.install;
    if (!key) return;

    const label = serviceState[key]?.label ?? key;
    await queueAction({
        title: `Installing ${label}`,
        request: (headers) => api(`/api/services/${key}/install`, { method: 'POST', headers }),
    });
});

// The Uninstall button arms only once the name is typed exactly.
document.addEventListener('input', (event) => {
    const key = event.target?.dataset?.uninstallTyped;
    if (!key) return;
    const button = document.querySelector(`[data-douninstall="${key}"]`);
    if (button) button.disabled = event.target.value.trim() !== key;
});

document.addEventListener('click', async (event) => {
    const key = event.target?.dataset?.douninstall;
    if (!key) return;

    const state = serviceState[key];
    const keepData = document.querySelector(`[data-keepdata="${key}"]`)?.checked === true;

    // Typed rather than clicked. This is the one action in the panel that
    // deletes something a person cannot get back. Typed into the card, not a
    // prompt(): some browsers block or auto-dismiss dialogs, which made the
    // button silently do nothing.
    const typed = document.querySelector(`[data-uninstall-typed="${key}"]`)?.value.trim();
    if (typed !== key) return toast('Type the name exactly to confirm. Nothing was removed.');

    // Stopping partway would leave half of it behind, so once
    // it starts it runs to the end (it can still leave the queue while it waits).
    await queueAction({
        title: `Uninstalling ${state?.label ?? key}`,
        noCancel: true,
        request: (headers) => api(`/api/services/${key}/uninstall`, { method: 'POST', body: { confirm: key, keepData }, headers }),
    });
});

// ---------------------------------------------------------------- kachat bot ---

/**
 * The block notifier: a bot that messages you when this node finds a block.
 *
 * It is the first app here whose configuration includes a wallet key, so the
 * screen is built around that. The key goes one way. What comes back is whether
 * one is stored, never the value, so nothing on this tab is worth a screenshot
 * and leaving the page open in an office is not a mistake.
 */
/**
 * What the bot will actually send, with the placeholders filled in.
 *
 * Rendered here as well as on the server, from the same list of names, because
 * the alternative is a round trip on every keystroke -- and because the first
 * time somebody sees whether their message works should not be the first time
 * this node finds a block.
 */
function renderQr(el, text) {
    el.textContent = '';
    if (!text || typeof window.qrcode !== 'function') return;
    try {
        const qr = window.qrcode(0, 'M'); // type 0 = auto-size, medium correction
        qr.addData(text);
        qr.make();
        // An image, not inline SVG: night modes recolour inline SVG (white turns dark grey and
        // the code stops scanning) but leave images alone.
        const svg = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
        const img = document.createElement('img');
        img.alt = 'QR code';
        img.src = `data:image/svg+xml;base64,${btoa(svg)}`;
        el.replaceChildren(img);
    } catch {
        /* an address too long for a QR is not worth a broken tab */
    }
}

// --- KaChat bots: one square per kind (lib/bots.js on the server) ---

let botsState = null;
const STAGE_TEXT = {
    off: 'Off',
    awaiting_pairing: 'Starting',
    setup: 'Setting up in your K chat',
    active: 'Running',
    paused: 'Paused',
    disabled: 'Paused',
};

async function loadBot({ fresh = false } = {}) {
    let app;
    let payout;
    try {
        [app, botsState, payout] = await Promise.all([api('/api/bot'), api(`/api/bots${fresh ? '?fresh=1' : ''}`), api('/api/bots/payout')]);
    } catch {
        return;
    }
    botsState.payout = payout.address;
    $('bot-payout-net').textContent = payout.network;
    if (document.activeElement !== $('bot-payout')) $('bot-payout').value = payout.address;
    $('bot-payout-note').textContent = payout.address
        ? 'Saved. Send to wallet on any bot sends its funds here.'
        : 'Not set yet.';
    const container = app.container;
    const asContainer = { exists: container?.installed, running: container?.running, status: container?.status };
    $('bot-state').textContent = containerWord(asContainer);
    $('bot-state').className = `tag ${!container?.installed ? 'off' : container.running ? 'ok' : ''}`;
    setNavHealth('bot', !container?.installed ? 'absent' : container.running ? 'ok' : 'bad');
    if (document.activeElement !== $('bot-network')) $('bot-network').value = app.app.network;
    if (document.activeElement !== $('bot-ref')) $('bot-ref').value = app.app.ref;
    $('bot-build').textContent = app.build?.sha
        ? `Built from ${String(app.build.sha).slice(0, 7)} on ${new Date(app.build.builtAt).toLocaleString()}`
        : 'Not built yet.';

    const notice = $('bot-notice');
    const problems = [...(app.blockers ?? [])];
    // The new bot program is not built yet: Rebuild is the next step, so it is always open.
    if (botsState.needsRebuild) $('bot-update').disabled = false;
    if (botsState.needsRebuild) problems.push('One step first: open Updates and click Rebuild. The new bots need the new bot program, which is not built on this machine yet.');
    if (container?.installed && !container.running && botsState.bots.length) problems.push('The bot is switched off, so your bots are not listening. Turn it on with its switch in the sidebar.');
    notice.hidden = !problems.length;
    notice.className = 'verdict bad';
    notice.textContent = problems.join(' ');
    renderBotGrid();
}

function renderBotGrid() {
    const d = botsState;
    const grid = $('bot-grid');
    if (!d) return;
    grid.innerHTML = d.catalog
        .map((kind) => {
            const mine = d.bots.filter((b) => b.type === kind.type);
            const body = mine.length
                ? mine.map((b) => botCard(b, d)).join('')
                : `<p class="muted">${escapeHtml(kind.description)}</p>
                   <div class="row"><button type="button" class="primary" data-bot-setup="${escapeHtml(kind.type)}" ${d.installed && !d.needsRebuild ? '' : 'disabled'}>Set up</button></div>
                   ${!d.installed ? '<p class="hint">Install the KaChat Bot first (sidebar).</p>' : d.needsRebuild ? '<p class="hint">Rebuild it first (Updates, Rebuild).</p>' : ''}`;
            // The balance it holds, next to its name (one bot per kind in practice).
            const bals = mine.map((b) => b.balanceKas).filter((v) => v != null);
            const bal = bals.length ? bals.reduce((a, v) => a + v, 0) : null;
            const tag = mine.length ? `<span class="tag bot-balance">${bal == null ? 'balance unknown' : `${bal.toFixed(bal < 1 ? 4 : 2)} KAS`}</span>` : '';
            return `<article class="card bot-square"><h3 class="bot-title">${escapeHtml(kind.title)} ${tag}</h3>${body}</article>`;
        })
        .join('');
    for (const el of grid.querySelectorAll('.bot-qr')) renderQr(el, el.dataset.address);
    renderBotReset();
}

/** Reset sub-tab: every bot, with Reset (wipe it) and New owner (keep its wallet). */
function renderBotReset() {
    const box = $('bot-reset-list');
    const list = botsState?.bots ?? [];
    if (!list.length) {
        box.innerHTML = '<p class="muted">No bots set up yet.</p>';
        return;
    }
    box.innerHTML = list
        .map(
            (b) => `
      <div class="bot-reset-row" data-bot="${escapeHtml(b.id)}">
        <div><strong>${escapeHtml(b.title)}</strong>
          <div class="muted"><code>${escapeHtml(kasShort(b.address))}</code>${
              b.balanceKas != null ? `, holds ${b.balanceKas.toFixed(8)} KAS` : ''
          }</div></div>
        <div class="row">
          <button type="button" class="ghost mini" data-bot-resetsettings>Reset</button>
          <button type="button" class="ghost mini danger" data-bot-wipe>Remove</button>
        </div>
      </div>`,
        )
        .join('');
}

$('bot-reset-list')?.addEventListener('click', async (ev) => {
    const row = ev.target.closest('[data-bot]');
    if (!row) return;
    const id = row.dataset.bot;
    const b = botsState?.bots.find((x) => x.id === id);
    if (ev.target.closest('[data-bot-resetsettings]')) {
        const ok = await askConfirm(
            b?.type === 'faq'
                ? `Reset ${b.title}?\n\nIts counts (answers given, people today, each person's daily answers) and its list of unanswered questions start over. Its wallet and its KAS stay.`
                : `Reset ${b?.title ?? 'this bot'}?\n\nIt forgets everyone's setup: each person gets its first setup questions again the next time they message it. ` +
                      'Its wallet and its KAS stay.',
        );
        if (!ok) return;
        try {
            await api(`/api/bots/${id}/reset-settings`, { method: 'POST' });
        } catch (e) {
            await askConfirm(e.message);
        }
        return loadBot().catch(() => {});
    }
    if (ev.target.closest('[data-bot-wipe]')) {
        const holds = b?.balanceKas > 0 ? ` It still holds ${b.balanceKas.toFixed(8)} KAS.` : '';
        const ok = await askConfirm(
            `Remove ${b?.title ?? 'this bot'}?\n\nEverything is wiped: its wallet key, everyone's settings and its messages.${holds}\n\n` +
                'Any KAS left in its wallet is lost for good unless you have used Send to wallet or saved its wallet key first.',
        );
        if (!ok) return;
        try {
            await api(`/api/bots/${id}`, { method: 'DELETE', body: { confirm: id } });
        } catch (e) {
            await askConfirm(e.message);
        }
        return loadBot().catch(() => {});
    }
});

function botCard(b, d) {
    const st = b.status;
    const bal = b.balanceKas;
    const funded = st ? st.funded : bal != null && bal > 0.01;
    // Every bot is public: no owner, no pairing code, live as soon as it runs.
    const isFaq = b.type === 'faq';
    // Written by the bot container, which talks to anyone on KaChat: numbers only, never markup.
    const n = (v) => Number(v) || 0;
    const stats = st?.stats
        ? { answered: n(st.stats.answered), peopleToday: n(st.stats.peopleToday), active: n(st.stats.active), people: n(st.stats.people) }
        : null;
    const stage = b.enabled === false ? 'off' : st?.stage || 'active';
    // Only once it has been funded: before that, step 1 already says to fund it.
    const low = funded && bal != null && bal < 0.25;
    return `
      <div class="bot-card" data-bot="${escapeHtml(b.id)}">
        <div class="node-head"><span class="tag ${stage === 'active' ? 'ok' : stage === 'paused' ? '' : 'warn'}">${escapeHtml(STAGE_TEXT[stage] || stage)}</span>
          <span class="row bot-head-actions">
          <button type="button" class="ghost mini" data-bot-act="refresh" title="Read its balance from the node now, and how many people use it">Refresh</button>
          <label class="switch mini bot-switch" title="Turn this bot on or off. Off keeps its wallet and everyone's settings.">
            <input type="checkbox" data-bot-toggle ${b.enabled === false ? '' : 'checked'} aria-label="Turn this bot on or off"><span class="track"></span>
          </label></span></div>
        ${st?.summary ? `<p><strong>${escapeHtml(st.summary)}</strong></p>` : ''}
        ${!funded ? '<p class="hint">Send it about 5 KAS to start: it pays for every message it sends.</p>' : ''}
        ${isFaq && stats ? `<p class="muted">${stats.answered} answers given, ${stats.peopleToday} ${stats.peopleToday === 1 ? 'person' : 'people'} asked today.</p>` : ''}
        ${!isFaq && stats ? `<p class="muted">${stats.active} ${stats.active === 1 ? 'person' : 'people'} set up${stats.people > stats.active ? `, ${stats.people - stats.active} still setting up` : ''}.</p>` : ''}
        <div class="bot-wallet-row">
          <div class="bot-wallet-qr bot-qr" data-address="${escapeHtml(b.address)}"></div>
          <div>
            <div class="row x4kas-copy"><code title="${escapeHtml(b.address)}">${escapeHtml(kasShort(b.address))}</code>
              <button type="button" class="ghost mini" data-copy="${escapeHtml(b.address)}">Copy</button></div>
            ${low ? '<p class="hint bad">Its balance is low: send it a few KAS so it can keep messaging you.</p>' : ''}
            ${st?.error ? `<p class="error">${escapeHtml(st.error)}</p>` : ''}
          </div>
        </div>
        <details class="bot-more"><summary>Messages and options</summary>
          ${isFaq ? `<p class="muted"><strong>Questions it had no answer for</strong>${
              st?.stats?.missed?.length
                  ? `</p><ul class="bot-msgs">${st.stats.missed.map((m) => `<li>${escapeHtml(m)}</li>`).join('')}</ul>`
                  : ': none yet.</p>'
          }` : ''}
          <div class="bot-history" data-history="${escapeHtml(b.id)}"><p class="muted">Loading...</p></div>
          <div class="row">
            <button type="button" class="ghost mini" data-bot-act="sweep">Send to wallet</button>
            <button type="button" class="ghost mini" data-bot-act="reveal">Reveal wallet key</button>
          </div>
          <div class="verdict" data-bot-key hidden></div>
        </details>
      </div>`;
}

$('bot-grid')?.addEventListener('click', async (ev) => {
    const setup = ev.target.closest('[data-bot-setup]')?.dataset.botSetup;
    if (setup) {
        ev.target.disabled = true;
        try {
            await api('/api/bots', { method: 'POST', body: { type: setup } });
        } catch (e) {
            await askConfirm(`Could not set it up: ${e.message}`);
        }
        return loadBot().catch(() => {});
    }
    const act = ev.target.closest('[data-bot-act]')?.dataset.botAct;
    const card = ev.target.closest('[data-bot]');
    if (!act || !card) return;
    const id = card.dataset.bot;
    if (act === 'refresh') {
        const btn = ev.target.closest('[data-bot-act]');
        btn.disabled = true;
        btn.textContent = 'Refreshing...';
        await loadBot({ fresh: true }).catch(() => {});
        // Re-rendered with the fresh numbers; if this square was kept, give its button back.
        if (btn.isConnected) {
            btn.disabled = false;
            btn.textContent = 'Refresh';
        }
        return;
    }
    if (act === 'reveal') {
        // The manager asks for the password again before it hands out a key (audit #34):
        // a session cookie on its own is not enough to empty a wallet.
        const current = await askPassword("Show this bot's wallet key?\nAnyone with it can spend this bot's KAS. Enter the panel password to show it.");
        if (current === null) return;
        let r;
        try {
            r = await api(`/api/bots/${id}/reveal`, { method: 'POST', body: { current } });
        } catch (e) {
            return toast(e.message, 'bad');
        }
        const box = card.querySelector('[data-bot-key]');
        box.hidden = false;
        box.innerHTML = `Wallet key: <code>${escapeHtml(r.privateKeyHex)}</code> <button type="button" class="ghost mini" data-copy="${escapeHtml(r.privateKeyHex)}">Copy</button><br><span class="hint">Import it into any Kaspa wallet to move what is left. Anyone with it can spend this bot's KAS.</span>`;
        return;
    }
    if (act === 'sweep') {
        const to = botsState?.payout;
        if (!to) {
            await askConfirm('Set your wallet address first: Bot, Wallet.');
            return selectSubtab($('tab-bot'), 'bot-wallet');
        }
        const b = botsState.bots.find((x) => x.id === id);
        const amount = b?.balanceKas != null ? `${b.balanceKas.toFixed(8)} KAS` : 'everything';
        const ok = await askConfirm(
            `Send ${amount} from this bot to your wallet?\n\n${to}\n\nThe network fee comes out of it. The bot cannot message you again until you fund it again.`,
        );
        if (!ok) return;
        await runAction({
            key: null,
            title: 'Sending the bot\'s funds to your wallet',
            note: 'The bot sends everything in its wallet to your address. It takes a few seconds once it starts.',
            request: () => api(`/api/bots/${id}/sweep`, { method: 'POST', body: { confirm: id } }),
        });
        return loadBot().catch(() => {});
    }
    loadBot().catch(() => {});
});

// A bot's switch: off stops it listening and sending; its wallet and everyone's settings stay.
$('bot-grid')?.addEventListener('change', async (ev) => {
    const input = ev.target.closest('[data-bot-toggle]');
    if (!input) return;
    const id = input.closest('[data-bot]').dataset.bot;
    input.disabled = true;
    try {
        await api(`/api/bots/${id}/${input.checked ? 'resume' : 'pause'}`, { method: 'POST' });
    } catch (e) {
        input.checked = !input.checked;
        await askConfirm(e.message);
    }
    loadBot().catch(() => {});
});

// A bot's messages load when its details open.
$('bot-grid')?.addEventListener(
    'toggle',
    async (ev) => {
        const det = ev.target;
        if (!det.matches?.('details.bot-more') || !det.open) return;
        const box = det.querySelector('[data-history]');
        try {
            const r = await api(`/api/bots/${box.dataset.history}/history`);
            box.innerHTML = r.messages.length
                ? `<ul class="plain bot-msgs">${r.messages
                      .map(
                          (m) => `<li class="${m.dir}"><span class="muted">${m.ts ? escapeHtml(new Date(m.ts * 1000).toLocaleString()) : ''} ${
                              m.dir === 'in' ? 'You' : 'Bot'
                          }:</span> ${escapeHtml(m.text)}</li>`,
                      )
                      .join('')}</ul>`
                : '<p class="muted">No messages yet.</p>';
        } catch (e) {
            box.innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`;
        }
    },
    true,
);

$('bot-payout-save')?.addEventListener('click', async () => {
    const note = $('bot-payout-note');
    try {
        await api('/api/bots/payout', { method: 'PUT', body: { address: $('bot-payout').value.trim() } });
        note.className = 'hint';
        note.textContent = 'Saved. Send to wallet on any bot sends its funds here.';
    } catch (e) {
        note.className = 'hint bad';
        note.textContent = e.message;
    }
});

// The branch the bot is built from, saved as soon as it changes (Updates, Check, Rebuild).
$('bot-ref')?.addEventListener('change', async () => {
    try {
        await api('/api/bot/field', { method: 'POST', body: { field: 'ref', value: $('bot-ref').value.trim() || 'main' } });
        $('bot-update-status').className = 'update-status';
        $('bot-update-status').textContent = 'Branch saved. Check for updates, then Rebuild.';
    } catch (e) {
        await askConfirm(e.message);
    }
    loadBot().catch(() => {});
});

$('bot-network')?.addEventListener('change', async () => {
    const value = $('bot-network').value;
    const ok = await askConfirm(
        `Run the bots on ${value}?\n\nEach bot's wallet belongs to one network, so bots set up on the other network stop working until you switch back.`,
    );
    if (!ok) return loadBot().catch(() => {});
    try {
        await api('/api/bot/field', { method: 'POST', body: { field: 'network', value } });
    } catch (e) {
        await askConfirm(e.message);
    }
    loadBot().catch(() => {});
});

$('bot-check').addEventListener('click', async () => {
    const notice = $('bot-update-status');
    setUpdateStatus(notice, 'checking', 'Checking GitHub…');
    try {
        const r = await api('/api/apps/bot/check');
        $('bot-update').disabled = !r.updateAvailable;
        if (r.neverBuilt) {
            setUpdateStatus(notice, 'info', `${r.repo}@${r.ref} is at ${r.shortSha}: "${r.message}". Nothing built yet, so install it first.`);
        } else if (r.builtUnknown) {
            setUpdateStatus(notice, 'available', `This is running an image from an earlier setup, so the panel cannot tell its version. Rebuild to move to the latest commit (${r.shortSha}) and start tracking updates.`);
        } else if (r.updateAvailable) {
            setUpdateStatus(notice, 'available', `Update available: ${r.shortSha}, "${r.message}". You are running ${String(r.builtSha).slice(0, 7)}.`);
        } else {
            setUpdateStatus(notice, 'current', `Up to date, running ${r.shortSha}, the newest commit on ${r.ref}.`);
        }
    } catch (e) {
        setUpdateStatus(notice, 'error', e.message);
    }
});

$('bot-update').addEventListener('click', async () => {
    if (!await askConfirm('Rebuild the bot from the newest commit?\n\nIt stops sending notifications while it rebuilds.')) return;
    await queueAction({
        title: 'Rebuilding KaChat Bot',
        request: (headers) => api('/api/apps/bot/update', { method: 'POST', headers }),
    });
});

// ------------------------------------------------------------------- Arcade ---

// Read-only views of Arcade's boards: the chess leaderboard the K-Digital-Freedom-Indexer replays from
// #chess-arena and #chess-bots, and the Snake and 2048 scores from #kplay-arcade.
const chessWhen = (ms) => {
    if (!ms) return '–';
    try {
        return new Date(Number(ms)).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    } catch {
        return '–';
    }
};

// Every board comes from the same indexer, so any answer sets the one tag.
function setKaplayState(data) {
    const state = $('kaplay-state');
    state.textContent = !data.installed ? 'not installed' : data.running ? 'live' : 'stopped';
    state.className = data.installed && data.running ? 'tag ok' : 'tag off';
}

// The Arcade card shows one game's one leaderboard at a time. Chess's 1v1 and tournament boards
// cover the indexer's last 30 days, so they have no period to pick.
const ARCADE_BOARDS = {
    chess: [
        { id: 'duel', label: '1v1' },
        { id: 'tournament', label: 'Tournaments' },
        { id: 'bots', label: 'Against the bots', period: true },
    ],
    snake: [{ id: 'best', label: 'Best scores', period: true }],
    2048: [{ id: 'best', label: 'Best scores', period: true }],
};
// The game on screen, and the board last picked for each, so switching game and back keeps it.
const arcadeView = { game: 'chess', board: { chess: 'duel', snake: 'best', 2048: 'best' } };
// Only the latest pick's answer is drawn: a slow one for the previous pick is dropped.
let arcadeSeq = 0;

function arcadeBoard() {
    const boards = ARCADE_BOARDS[arcadeView.game];
    return boards.find((b) => b.id === arcadeView.board[arcadeView.game]) || boards[0];
}

function renderArcadePickers() {
    for (const button of document.querySelectorAll('#arcade-games .arcade-game')) {
        const on = button.dataset.game === arcadeView.game;
        button.classList.toggle('active', on);
        button.setAttribute('aria-selected', String(on));
    }
    const boards = ARCADE_BOARDS[arcadeView.game];
    const pick = $('arcade-board-pick');
    pick.innerHTML = boards.map((b) => `<option value="${b.id}">${escapeHtml(b.label)}</option>`).join('');
    pick.value = arcadeBoard().id;
    // A game with one board has nothing to choose between.
    pick.hidden = boards.length < 2;
    $('arcade-period').hidden = !arcadeBoard().period;
}

function loadKaplay() {
    loadArcadeBoard().catch(() => {});
}

async function loadArcadeBoard() {
    renderArcadePickers();
    const { game } = arcadeView;
    const board = arcadeBoard();
    const seq = ++arcadeSeq;
    const err = $('arcade-error');
    err.hidden = true;
    try {
        const query = new URLSearchParams({ period: $('arcade-period').value });
        if (game !== 'chess') query.set('game', game);
        if (networkView === 'testnet') query.set('net', 'testnet');
        const data = await api(game === 'chess' ? `/api/chess?${query}` : `/api/arcade?${query}`);
        if (seq !== arcadeSeq) return;
        setKaplayState(data);
        if (game === 'chess') renderChess(data, board.id);
        else renderArcade(data);
    } catch (e) {
        if (seq !== arcadeSeq) return;
        err.textContent = e.message;
        err.hidden = false;
        $('arcade-board').innerHTML = '';
    }
}

const kaplayNameCell = (a) => addrCell(a);

function renderChess(data, board) {
    const err = $('arcade-error');
    const summary = $('arcade-summary');
    const box = $('arcade-board');
    const failed = board === 'bots' ? data.botsError || data.error : data.error;
    err.textContent = failed || '';
    err.hidden = !failed;
    if (failed || !data.installed) {
        summary.textContent = '';
        box.innerHTML = '';
        return;
    }
    if (board === 'bots') return renderChessBots(data);

    // Sorted panel-side the way the app sorts each board (§6). The server returns the raw
    // per-player breakdown; the phone (and here) re-sorts by the board it is showing.
    const players = data.leaderboard || [];
    const duel = board === 'duel';
    const won = duel ? 'duelWins' : 'tournamentsWon';
    const lost = duel ? 'duelLosses' : 'tournamentsLost';
    summary.textContent = duel
        ? 'Last 30 days. Most wins first, then fewest losses.'
        : 'Last 30 days, whole tournaments only: won as champion, lost when knocked out.';
    const ranked = players
        .filter((p) => (p[won] || 0) + (p[lost] || 0) > 0)
        .sort((a, b) => (b[won] || 0) - (a[won] || 0) || (a[lost] || 0) - (b[lost] || 0) || (b.lastPlayedAt || 0) - (a.lastPlayedAt || 0));
    if (!ranked.length) {
        box.innerHTML = `<p class="muted">No ${duel ? '1v1 games' : 'tournaments'} in the last 30 days yet.</p>`;
        return;
    }
    box.innerHTML =
        `<table class="blocks"><thead><tr><th>#</th><th>Player</th><th>${duel ? 'Wins' : 'Won'}</th><th>${duel ? 'Losses' : 'Lost'}</th><th>Last</th></tr></thead><tbody>` +
        ranked
            .map(
                (p, i) =>
                    `<tr><td>${i + 1}</td>${kaplayNameCell(p.address)}<td>${escapeHtml(fmtNum(p[won]))}</td><td>${escapeHtml(fmtNum(p[lost]))}</td><td>${escapeHtml(chessWhen(p.lastPlayedAt))}</td></tr>`,
            )
            .join('') +
        '</tbody></table>';
}

// One board per Arcade bot level the indexer has games for, lowest first. The indexer has
// already ranked each one (fewest moves, then earliest), so the order is kept as it comes.
function renderChessBots(data) {
    $('arcade-summary').textContent = 'Fewest of their own moves each player needed to checkmate each bot.';
    const box = $('arcade-board');
    const bots = data.bots || [];
    if (!bots.length) {
        box.innerHTML =
            `<p class="muted">No bot games ${data.period === 'month' ? 'this month' : 'yet'}. Arcade sends them on ` +
            '#chess-bots, so if none ever show, check that room under Game rooms below.</p>';
        return;
    }
    box.innerHTML =
        '<div class="grid">' +
        bots
            .map((bot) => {
                const games = `${fmtNum(bot.games)} game${bot.games === 1 ? '' : 's'}`;
                const players = bot.players || [];
                const board = players.length
                    ? '<table class="blocks"><thead><tr><th>#</th><th>Player</th><th>Moves</th><th>When</th></tr></thead><tbody>' +
                      players
                          .map(
                              (p, i) =>
                                  `<tr><td>${i + 1}</td>${kaplayNameCell(p.address)}<td>${escapeHtml(fmtNum(p.moves))}</td><td>${escapeHtml(chessWhen(p.at))}</td></tr>`,
                          )
                          .join('') +
                      '</tbody></table>'
                    : '<p class="muted">Played, but nobody has checkmated it yet.</p>';
                return `<div class="chess-bot"><h4>Bot ${escapeHtml(String(bot.level))} · ${escapeHtml(games)}</h4>${board}</div>`;
            })
            .join('') +
        '</div>';
}

// The indexer ranks the board (best score, then the earlier game), so its order is kept.
function renderArcade(data) {
    const err = $('arcade-error');
    err.textContent = data.error || '';
    err.hidden = !data.error;

    const gameName = data.game === '2048' ? '2048' : 'Snake';
    const summary = $('arcade-summary');
    const box = $('arcade-board');
    if (!data.installed || data.error) {
        summary.textContent = '';
        box.innerHTML = '';
        return;
    }
    const games = `${fmtNum(data.games)} ${gameName} game${data.games === 1 ? '' : 's'}`;
    // `since` is the start of a UTC calendar month, so it is shown in UTC: local time would make
    // November 1 read as October 31 west of Greenwich.
    const since = data.since
        ? new Date(Number(data.since)).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })
        : null;
    summary.textContent = since
        ? `${games} since ${since} (UTC). Each player's best score; every game was replayed and reaches its score.`
        : `${games}. Each player's best score; every game was replayed and reaches its score.`;

    const players = data.players || [];
    if (!players.length) {
        box.innerHTML = `<p class="muted">No ${escapeHtml(gameName)} games ${data.period === 'month' ? 'this month' : 'yet'}. They show up once people play it in K.</p>`;
        return;
    }
    const explorer = networkView === 'testnet' ? 'https://explorer-tn10.kaspa.org/txs/' : 'https://explorer.kaspa.org/txs/';
    box.innerHTML =
        '<table class="blocks"><thead><tr><th>#</th><th>Player</th><th>Score</th><th>When</th></tr></thead><tbody>' +
        players
            .map((p, i) => {
                const when = escapeHtml(chessWhen(p.at));
                const whenCell = /^[0-9a-f]{64}$/i.test(p.tx || '')
                    ? `<a href="${explorer}${p.tx}" target="_blank" rel="noreferrer noopener" title="Open this game's transaction">${when}</a>`
                    : when;
                return `<tr><td>${i + 1}</td>${kaplayNameCell(p.address)}<td>${escapeHtml(fmtNum(p.score))}</td><td>${whenCell}</td></tr>`;
            })
            .join('') +
        '</tbody></table>';
}

$('kaplay-refresh').addEventListener('click', () => {
    loadKaplay();
    loadKaplayRooms();
});
$('arcade-games').addEventListener('click', (event) => {
    const button = event.target.closest('[data-game]');
    if (!button || button.dataset.game === arcadeView.game) return;
    arcadeView.game = button.dataset.game;
    loadKaplay();
});
$('arcade-board-pick').addEventListener('change', (event) => {
    arcadeView.board[arcadeView.game] = event.target.value;
    loadKaplay();
});
$('arcade-period').addEventListener('change', loadKaplay);

// ---------------------------------------------------------- address profiles ---

// Read-only stats on people stamping their socials to an address (kchat:1:profile:). Profiles
// belong to the address, not to a .kachat name, so this shows on both networks.
async function loadProfiles() {
    const err = $('profiles-error');
    err.hidden = true;
    // An answer that lands after a network switch is the other network's: the switch has
    // already asked again for this one.
    const view = networkView;
    try {
        const data = await api(`/api/profiles${view === 'testnet' ? '?net=testnet' : ''}`);
        if (networkView !== view) return;
        renderProfiles(data);
        // Keep the page on a refresh; start over when the network changed.
        await loadProfilesHistory(profilesHistory.net === networkView ? profilesHistory.page : 1);
    } catch (e) {
        if (networkView !== view) return;
        err.textContent = e.message;
        err.hidden = false;
    }
}

function renderProfiles(data) {
    const state = $('profiles-state');
    const st = data.stats;
    if (!data.installed) {
        state.textContent = 'not installed';
        state.className = 'tag off';
    } else if (!data.running) {
        state.textContent = 'stopped';
        state.className = 'tag off';
    } else if (!st) {
        state.textContent = 'not following';
        state.className = 'tag warn';
    } else if (st.synced === false) {
        state.textContent = 'catching up';
        state.className = 'tag warn';
    } else {
        state.textContent = 'live';
        state.className = 'tag ok';
    }

    const err = $('profiles-error');
    err.textContent = data.error || '';
    err.hidden = !data.error;

    const num = (v) => (v == null ? '–' : fmtNum(v));
    $('profiles-total').textContent = num(st?.total);
    $('profiles-new24h').textContent = num(st?.new24h);
    $('profiles-new7d').textContent = num(st?.new7d);
    $('profiles-new30d').textContent = num(st?.new30d);
    $('profiles-saves7d').textContent = num(st?.saves7d);
    $('profiles-records').textContent = num(st?.records);

    const empty = (what) => `<p class="muted">${what}</p>`;
    const fields = $('profiles-fields');
    if (!st) {
        fields.innerHTML = empty('No data yet.');
    } else {
        const total = st.total || 0;
        const pct = (n) => (total ? ` <span class="muted">(${Math.round(((n || 0) * 100) / total)}%)</span>` : '');
        const rows = [
            ['Avatar', st.withAvatar],
            ['Banner', st.withBanner],
            ['Bio', st.withBio],
            ['Linktree', st.withLinktree],
            ['Primary .kachat name', st.withPrimaryName],
        ];
        fields.innerHTML =
            '<table class="blocks"><thead><tr><th>Field</th><th>Profiles</th></tr></thead><tbody>' +
            rows.map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(num(v))}${pct(v)}</td></tr>`).join('') +
            '</tbody></table>';
    }

    // platforms: {avatar: {x: 3, …}, banner: {…}, bio: {…}} -> one row per platform.
    const plat = $('profiles-platforms');
    const p = st?.platforms || {};
    const names = [...new Set(['avatar', 'banner', 'bio'].flatMap((k) => Object.keys(p[k] || {})))];
    if (!names.length) {
        plat.innerHTML = empty(st ? 'No social links yet.' : 'No data yet.');
    } else {
        const used = (n) => ['avatar', 'banner', 'bio'].reduce((t, k) => t + ((p[k] || {})[n] || 0), 0);
        names.sort((a, b) => used(b) - used(a));
        const cell = (k, n) => `<td>${escapeHtml(num((p[k] || {})[n] || 0))}</td>`;
        plat.innerHTML =
            '<table class="blocks"><thead><tr><th>Platform</th><th>Avatar</th><th>Banner</th><th>Bio</th></tr></thead><tbody>' +
            names.map((n) => `<tr><td>${escapeHtml(n)}</td>${cell('avatar', n)}${cell('banner', n)}${cell('bio', n)}</tr>`).join('') +
            '</tbody></table>';
    }

}

// "Every profile save": the indexer's all-time /profiles/history, 25 a page, with the
// same windowed numbered pager as the Posts tab's "Recently indexed".
let profilesHistory = { page: 1, total: 0, limit: 25, net: null };

async function loadProfilesHistory(page = 1) {
    const box = $('profiles-recent');
    const view = networkView;
    const qs = new URLSearchParams({ page: String(page) });
    if (view === 'testnet') qs.set('net', 'testnet');
    const address = $('profiles-history-address').value.trim();
    if (address) qs.set('address', address);
    let r;
    try {
        r = await api(`/api/profiles/history?${qs}`);
    } catch (e) {
        // The other network's failure is not this one's.
        if (networkView !== view) return;
        throw e;
    }
    // Drawn late, it put the other network's saves, and its page, on this one.
    if (networkView !== view) return;
    profilesHistory = { page: r.page || page, total: r.total || 0, limit: r.limit || 25, net: view };
    const empty = (what) => `<p class="muted">${escapeHtml(what)}</p>`;
    if (r.error) {
        box.innerHTML = empty(r.error);
    } else if (!r.items?.length) {
        box.innerHTML = empty(address ? 'This address has no profile saves.' : 'No profiles saved yet.');
    } else {
        // Links are shown as text, never fetched: the panel doesn't load anyone's pictures.
        const link = (u) => (u ? escapeHtml(String(u).replace(/^https:\/\//, '')) : '<span class="muted">–</span>');
        box.innerHTML =
            '<table class="blocks"><thead><tr><th>When</th><th>Address</th><th>Avatar</th><th>Banner</th><th>Bio</th><th>Linktree</th><th></th></tr></thead><tbody>' +
            r.items
                .map(
                    (x) =>
                        `<tr><td title="${escapeHtml(new Date(x.savedAt).toLocaleString())}">${escapeHtml(chessWhen(x.savedAt))}</td>` +
                        addrCell(x.address, `data-profiles-address="${escapeHtml(x.address)}" title="Show only ${escapeHtml(x.address)}"`) +
                        `<td>${link(x.avatar)}</td><td>${link(x.banner)}</td><td>${link(x.bio)}</td><td>${link(x.linktree)}</td>` +
                        `<td>${x.current ? '<span class="tag ok">current</span>' : '<span class="muted">replaced</span>'}</td></tr>`,
                )
                .join('') +
            '</tbody></table>';
    }
    renderProfilesPager();
}

function renderProfilesPager() {
    const pager = $('profiles-history-pager');
    const { page: cur, total, limit } = profilesHistory;
    if (!total) {
        pager.innerHTML = '';
        return;
    }
    const pages = Math.max(1, Math.ceil(total / limit));
    const want = new Set([1, pages, cur, cur - 1, cur - 2, cur + 1, cur + 2]);
    const shown = [...want].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
    const btn = (n, label, extra = '') =>
        `<button type="button" class="ghost mini" data-profiles-page="${n}" ${extra}>${label}</button>`;
    let html = btn(Math.max(1, cur - 1), '←', cur === 1 ? 'disabled' : '');
    let prev = 0;
    for (const n of shown) {
        if (n - prev > 1) html += '<span class="muted" style="padding:0 2px">…</span>';
        html += n === cur ? btn(n, String(n), 'aria-current="page" style="font-weight:700;text-decoration:underline"') : btn(n, String(n));
        prev = n;
    }
    html += btn(Math.min(pages, cur + 1), '→', cur === pages ? 'disabled' : '');
    html += `<span class="muted" style="margin-left:8px">${fmtNum(total)} save${total === 1 ? '' : 's'}</span>`;
    pager.innerHTML = html;
}

$('profiles-history-pager').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-profiles-page]');
    if (!btn || btn.disabled) return;
    const page = Number(btn.dataset.profilesPage);
    if (page && page !== profilesHistory.page) loadProfilesHistory(page).catch((err) => toast(err.message, 'bad'));
});

// Clicking an address narrows the list to it; clearing the box shows everyone again.
$('profiles-recent').addEventListener('click', (e) => {
    const a = e.target.closest('[data-profiles-address]');
    if (!a) return;
    e.preventDefault();
    $('profiles-history-address').value = a.dataset.profilesAddress;
    loadProfilesHistory(1).catch((err) => toast(err.message, 'bad'));
});

let profilesFilterTimer = null;
$('profiles-history-address').addEventListener('input', () => {
    clearTimeout(profilesFilterTimer);
    profilesFilterTimer = setTimeout(() => loadProfilesHistory(1).catch((err) => toast(err.message, 'bad')), 400);
});

$('profiles-refresh').addEventListener('click', () => loadProfiles().catch(() => {}));

// ---------------------------------------------------------- automatic backup ---
let backupPoll = null;
// Set while this page's own Back up now or Restore request is out: the poll must not free the
// buttons under it.
const backupClicked = { run: false, restore: false };

// Both are off while either runs: the server takes one at a time.
function setBackupButtons(busy) {
    if ($('backup-run')) $('backup-run').disabled = busy || backupClicked.run || backupClicked.restore;
    if ($('backup-restore')) $('backup-restore').disabled = busy || backupClicked.run || backupClicked.restore;
}

function renderBackupStatus(s) {
    const el = $('backup-status');
    const bar = $('backup-progress');
    if (!el) return;
    // A restore under way, started here or anywhere else, is as busy as a backup.
    const busy = Boolean(s && (s.running || s.restoring));
    setBackupButtons(busy);
    // Progress bar: advance through the backup's stages (step/of); indeterminate if unknown.
    if (bar) {
        if (s && s.restoring) {
            bar.hidden = false;
            bar.removeAttribute('value');
        } else if (s && s.running) {
            bar.hidden = false;
            if (s.progress && s.progress.of) bar.value = Math.floor((s.progress.step / s.progress.of) * 100);
            else bar.removeAttribute('value');
        } else {
            bar.hidden = true;
            bar.removeAttribute('value');
        }
    }
    let msg;
    if (s && s.restoring) msg = 'A restore is running. Backups and other changes wait until it has finished.';
    else if (s && s.running)
        msg = s.progress ? `${s.progress.label} (step ${s.progress.step} of ${s.progress.of})` : 'Backup running…';
    else if (s && s.last && s.last.ok)
        msg = `Last backup ✓ ${new Date(s.last.at).toLocaleString()}: ${s.last.file}`;
    else if (s && s.last)
        msg = `Last backup ✗ ${new Date(s.last.at).toLocaleString()}: ${s.last.error || 'failed'}`;
    else msg = 'No backup has run yet.';
    el.textContent = msg;
    el.hidden = false;
    // Poll while a run is in progress so the bar advances and the status settles on its own.
    // The Update Queue holds its jobs meanwhile, so it is re-read when one starts and ends: its
    // "waiting for a KaChat backup" line would otherwise outlive the backup.
    if (busy && !backupPoll) {
        loadUpdateQueue();
        backupPoll = setInterval(async () => {
            try {
                const cur = await api('/api/kachat/backup');
                if (!cur.running && !cur.restoring) {
                    clearInterval(backupPoll);
                    backupPoll = null;
                    loadUpdateQueue();
                }
                renderBackupStatus(cur);
            } catch {
                clearInterval(backupPoll);
                backupPoll = null;
                setBackupButtons(false);
            }
        }, 2500);
    }
}
// ---- Recover missed posts (Indexer, Export / Import): the processor's reindex ----

/**
 * The processor walks the node's blocks on request and indexes the KaChat transactions it
 * finds (K-Digital-Freedom-Indexer reindex.rs); the admin API carries the request and its status. Polled
 * every few seconds while it runs, and only while this card is on screen.
 */
let reindexTimer = null;
// What the status last said and when it last changed: a "running" that stops changing is a
// walk the processor lost (a restart mid-way), and Retry asks again with force (IDX-037).
let reindexSeen = { key: '', at: 0 };
const REINDEX_STALE_MS = 90_000;

function renderReindex(v) {
    const s = v.status;
    const running = v.requested || s?.state === 'running';
    const key = `${v.requested}:${s?.state}:${s?.blocks}:${s?.queued}:${s?.started_at}`;
    if (key !== reindexSeen.key) reindexSeen = { key, at: Date.now() };
    const stale = running && Date.now() - reindexSeen.at > REINDEX_STALE_MS;
    $('kachat-reindex').disabled = running;
    $('kachat-reindex-retry').hidden = !stale;
    const state = $('kachat-reindex-state');
    if (v.requested && s?.state !== 'running') state.textContent = 'Asked for. The processor picks it up within a few seconds.';
    else if (s?.state === 'running') {
        state.textContent =
            `Running: ${fmtNum(s.blocks)} blocks walked, ${fmtNum(s.found)} KaChat transactions seen, ` +
            `${fmtNum(s.queued)} queued for indexing${s.oldest_ms ? `, from ${kTime(s.oldest_ms)} on` : ''}.`;
    } else state.textContent = '';
    if (stale) state.textContent += ` No progress for ${Math.round((Date.now() - reindexSeen.at) / 1000)}s: the processor may have restarted. Retry starts it again.`;
    const result = $('kachat-reindex-result');
    if (s && s.state !== 'running' && !v.requested) {
        result.hidden = false;
        result.className = `update-status ${s.state === 'done' ? 'current' : 'error'}`;
        result.textContent =
            s.state === 'done'
                ? `Done ${kTime(s.finished_at)}: ${fmtNum(s.blocks)} blocks from ${kTime(s.oldest_ms)} to ${kTime(s.newest_ms)}, ` +
                  `${fmtNum(s.found)} KaChat transactions seen, ${fmtNum(s.queued)} were missing and are indexed now.`
                : `Failed ${kTime(s.finished_at)} after ${fmtNum(s.blocks)} blocks: ${s.error || 'no reason given'}.`;
    } else result.hidden = true;
    return running;
}

const reindexOnScreen = () =>
    Boolean($('sub-kachat-transfer')?.classList.contains('active') && $('tab-kachat')?.classList.contains('active'));
// Bumped by every call, so only the newest one re-arms: a Reindex or Retry click while a poll
// is waiting on the indexer would otherwise leave two timers going.
let reindexCall = 0;

async function loadReindex() {
    clearTimeout(reindexTimer);
    reindexTimer = null;
    const call = ++reindexCall;
    if (!reindexOnScreen()) return;
    try {
        // Rejected on a switch rather than dropped, which ended this 3-second poll for good;
        // resetTransferForView starts it again for the network now on screen.
        const status = await kachat('kaposts/reindex', { onSwitch: 'reject' });
        if (call !== reindexCall) return;
        const running = renderReindex(status);
        // Checked again after the wait: the sub-tab may have been left while it was out.
        if (running && reindexOnScreen()) {
            reindexTimer = setTimeout(() => loadReindex().catch(() => {}), 3000);
        }
    } catch (e) {
        if (e instanceof ViewSwitched || call !== reindexCall) return;
        $('kachat-reindex-state').textContent = e instanceof IndexerDown ? 'The indexer is not running.' : e.message;
    }
}

/**
 * A network switch: the reindex state and the Move-store and Backfill results belong to the
 * other indexer. Cleared, and the reindex re-read for this one if its card is on screen. An
 * export still downloading keeps its result: it says which network it is from.
 */
function resetTransferForView() {
    clearTimeout(reindexTimer);
    reindexTimer = null;
    // A poll still out for the other indexer neither draws nor re-arms.
    reindexCall += 1;
    reindexSeen = { key: '', at: 0 };
    $('kachat-reindex').disabled = false;
    $('kachat-reindex-retry').hidden = true;
    $('kachat-reindex-state').textContent = '';
    $('kachat-reindex-result').hidden = true;
    if (!kachatExporting) $('kachat-file-result').hidden = true;
    $('kachat-import-result').hidden = true;
    loadReindex().catch(() => {});
}

$('kachat-reindex-retry')?.addEventListener('click', async () => {
    try {
        renderReindex(await kachat('kaposts/reindex', { method: 'POST', body: { force: true } }));
        loadReindex().catch(() => {});
    } catch (e) {
        toast(e.message, 'bad');
    }
});

$('kachat-reindex')?.addEventListener('click', async () => {
    if (
        !(await askConfirm(
            "Reindex posts from the node's oldest block?\n\n" +
                'The processor walks every block the node still holds and indexes the KaChat transactions it finds. ' +
                'Anything already indexed is skipped, and no notifications go out for old activity. ' +
                'It takes a while and runs inside the indexer, so you can leave this page.',
        ))
    ) {
        return;
    }
    try {
        renderReindex(await kachat('kaposts/reindex', { method: 'POST', body: {} }));
        loadReindex().catch(() => {});
    } catch (e) {
        toast(e.message, 'bad');
    }
});

async function loadBackup() {
    const s = await api('/api/kachat/backup');
    if ($('backup-enabled')) $('backup-enabled').checked = !!s.enabled;
    if ($('backup-dest')) $('backup-dest').value = s.dest || '';
    if ($('backup-keep')) $('backup-keep').value = s.keep || 14;
    renderBackupStatus(s);
}
$('backup-detect')?.addEventListener('click', async () => {
    const sel = $('backup-drive');
    sel.innerHTML = '<option value="">detecting…</option>';
    try {
        const { drives } = await api('/api/kachat/backup/drives');
        if (!drives.length) {
            sel.innerHTML = '<option value="">no external drives found, type a path below</option>';
            return;
        }
        sel.innerHTML =
            '<option value="">Pick a detected drive</option>' +
            drives
                .map((d) => `<option value="${escapeHtml(d.path)}">${escapeHtml(d.label)} (${escapeHtml(d.path)})</option>`)
                .join('');
    } catch (e) {
        sel.innerHTML = '<option value="">detection failed, type a path below</option>';
    }
});
$('backup-drive')?.addEventListener('change', () => {
    const p = $('backup-drive').value;
    if (p) $('backup-dest').value = p.replace(/\/+$/, '') + '/kachat-backups';
});
$('backup-save')?.addEventListener('click', async () => {
    try {
        const s = await api('/api/kachat/backup', {
            method: 'PUT',
            body: {
                enabled: $('backup-enabled').checked,
                dest: $('backup-dest').value.trim(),
                keep: Number($('backup-keep').value) || 14,
            },
        });
        renderBackupStatus(s);
    } catch (e) {
        const el = $('backup-status'); el.hidden = false; el.textContent = `Save failed: ${e.message}`;
    }
});
$('backup-run')?.addEventListener('click', async () => {
    const el = $('backup-status'); el.hidden = false;
    // Held while the request runs, so a second click cannot start a second backup.
    backupClicked.run = true;
    setBackupButtons(true);
    let started = false;
    try {
        await api('/api/kachat/backup/run', { method: 'POST' });
        started = true;
    } catch (e) {
        el.textContent = `Could not start backup: ${e.message}`;
    } finally {
        backupClicked.run = false;
        setBackupButtons(Boolean(backupPoll));
    }
    if (started) {
        renderBackupStatus({ running: true });
        el.textContent = 'Backup started… (a full run can take a while)';
    }
});
$('backup-restore')?.addEventListener('click', async () => {
    const p = $('backup-restore-path').value.trim();
    if (!p) return;
    if (!await askConfirm(`Restore OVERWRITES the current Posts database and re-imports the chat store from:\n${p}\n\nContinue?`)) return;
    const el = $('backup-status'); el.hidden = false; el.textContent = 'Restoring… do not close this page.';
    // A restore runs for as long as the request does; a second click, or Back up now, would
    // start another over it.
    backupClicked.restore = true;
    setBackupButtons(true);
    // The Update Queue holds its jobs while it runs.
    loadUpdateQueue();
    try {
        await api('/api/kachat/backup/restore', { method: 'POST', body: { path: p } });
        el.textContent = 'Restore complete.';
    } catch (e) {
        // The server may already say "Restore failed"; it is not said twice.
        el.textContent = /^restore failed/i.test(e.message) ? e.message : `Restore failed: ${e.message}`;
    } finally {
        backupClicked.restore = false;
        setBackupButtons(Boolean(backupPoll));
        loadUpdateQueue();
    }
});

// -------------------------------------------------------------------- push ---
// The Push Service panel: FCM (Android) + APNs (iPhone) credentials for the
// K-Digital-Freedom-Indexer. Loaded on arrival, saved through /api/push.
// --- .kachat names registry (testnet) ---

// --- Usernames (installable registry tooling; Overview / Updates / Uninstall) ---

let kdState = null;

async function loadKachatDomains(indexerStatus = null) {
    const tag = $('kd-state');
    if (!tag) return;
    let d;
    try {
        d = await api(`/api/kachat-domains?net=${networkView}`);
    } catch {
        return;
    }
    kdState = d;
    const sm = d.summary;
    const short = (h) => (h ? `<code title="${escapeHtml(h)}">${escapeHtml(String(h).slice(0, 16))}…</code>` : '–');

    // Overview
    tag.textContent = !d.installed ? 'not installed' : d.running ? 'running' : 'stopped';
    tag.className = `tag ${!d.installed ? 'off' : d.running ? 'ok' : 'warn'}`;
    const rows = [];
    if (sm) {
        rows.push(
            ['Verified registry', `v${escapeHtml(String(sm.registryVersion))} ${short(sm.registryCovenantId)} (${escapeHtml(sm.network || '')})`],
            ['Genesis', short(sm.genesisTxid)],
            ['Verified manifest', short(sm.manifestSha256)],
        );
    }
    if (d.revision) rows.push(['Registry tooling', short(d.revision)]);
    if (d.serverBuilt) rows.push(['Server (K-Digital-Freedom-Indexer)', short(d.serverBuilt)]);
    $('kd-facts').innerHTML = rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('');
    const note = $('kd-note');
    const live = indexerStatus?.manifestRegistryCovenantId;
    const where = networkView === 'testnet' ? 'testnet' : 'mainnet';
    const view = networkView === 'testnet' ? 'Testnet' : 'Mainnet';
    const push = d.indexerInstalled
        ? ` Name pushes go out through the ${where} K-Digital-Freedom-Indexer's push service.`
        : ' No K-Digital-Freedom-Indexer here, so it sends no name pushes (nothing else is missing).';
    if (!d.nodeInstalled) {
        note.textContent = `Install the ${where} Kaspad first (Kaspad, in this ${view} view). That node is all Usernames needs: it runs its own names server and database, with no K-Digital-Freedom-Indexer.`;
    } else if (sm && live && live.toLowerCase() !== String(sm.registryCovenantId).toLowerCase()) {
        note.textContent = `Warning: the server follows registry ${live.slice(0, 12)}…, not the verified ${String(sm.registryCovenantId).slice(0, 12)}…. Run Updates → Update to hand it over.`;
    } else if (!d.installed) {
        note.textContent =
            'Installing builds the registry tooling (once, shared by both networks) and the names server, which only compiles the names parts of K-Digital-Freedom-Indexer. It needs only the node.';
    } else if (!sm) {
        note.textContent = `Installed. There is no ${d.network} registry yet, so there is nothing to start. Updates → Update picks one up once kachat-domains publishes it.`;
    } else if (!d.running) {
        note.textContent = `Installed and stopped. Turn it on with its switch in the sidebar.${push}`;
    } else if (!d.nodeRunning) {
        note.textContent = `Running, but the ${where} Kaspad is stopped: the server waits for it.`;
    } else {
        note.textContent = `On: this machine serves the .kachat names, profiles and identity API for ${d.network}.${push}`;
    }

    // Updates
    $('kd-source').textContent = `${d.repo} @ ${d.ref}`;
    $('kd-installed').innerHTML = d.installed
        ? `tooling ${short(d.revision)}${d.serverBuilt ? ` · server ${short(d.serverBuilt)}` : ''}`
        : 'not installed';
    $('kd-check').disabled = !d.installed;
    if (!d.installed) {
        $('kd-update').disabled = true;
        $('kd-update-status').textContent = 'Install Usernames first (Overview).';
    }

}

$('kd-check')?.addEventListener('click', async () => {
    const status = $('kd-update-status');
    status.textContent = 'Checking GitHub…';
    try {
        const r = await api('/api/kachat-domains/check');
        $('kd-latest').innerHTML =
            `tooling <code>${escapeHtml(r.latest.sha.slice(0, 12))}</code> ${escapeHtml(r.latest.message || '')}` +
            `<br>server <code>${escapeHtml(r.server.sha.slice(0, 12))}</code> ${escapeHtml(r.server.message || '')}`;
        $('kd-update').disabled = !r.updateAvailable;
        status.className = `update-status ${r.updateAvailable ? 'available' : 'current'}`;
        // Why, not only whether: which half moved, and for the server which of its files. The
        // indexer's own daily commits that leave the names server alone are not counted.
        const why = [];
        if (r.toolingUpdate) why.push(`The registry tooling has a newer commit (${r.latest.sha.slice(0, 7)}).`);
        if (r.serverUpdate) {
            const files = (r.serverFiles ?? []).map((f) => f.split('/').pop());
            why.push(
                files.length
                    ? `The names server's code changed: ${files.slice(0, 4).join(', ')}${files.length > 4 ? ` and ${files.length - 4} more` : ''}.`
                    : "The names server's code may have changed (GitHub could not list what did).",
            );
        }
        if (r.serverUnrecorded) {
            why.push('There is no record of which commit this names server was built from, so it cannot be compared. One update records it.');
        }
        status.textContent = r.updateAvailable
            ? why.join(' ') || 'A newer version of Usernames is available.'
            : 'Up to date. New K-Digital-Freedom-Indexer commits that leave the names server untouched are not counted.';
    } catch (e) {
        status.className = 'update-status error';
        status.textContent = e.message;
    }
});

$('kd-update')?.addEventListener('click', async () => {
    // Asked like every other Update; Update all's one question answers this one for it.
    if (
        !await askConfirm(
            'Update Usernames?\n\nIt rebuilds the registry tooling and the names server, and brings each installed network\'s server back on the new build. The names are unavailable while that server restarts.',
        )
    ) {
        return;
    }
    const result = await queueAction({
        title: 'Updating Usernames',
        request: (headers) => api('/api/kachat-domains/update', { method: 'POST', headers }),
        onEnd: (job) => {
            if (job.status === 'succeeded') $('kd-update-status').textContent = 'Updated. Check again any time.';
            loadNames().catch(() => {});
        },
    });
    // Off until checked again, once it has run. A request that never got queued leaves it pressable.
    if (result.id || result.ok) $('kd-update').disabled = true;
});

// ------------------------------------------------------ offer refund keeper ---

/**
 * Usernames, Refunds: the offer refund keeper's switch and each network's last run. The
 * keeper itself runs in the manager every few hours (lib/refund-keeper.js); this only shows it.
 */
const keeperWhen = (ms) => (ms ? new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never');

function renderKeeper(v) {
    $('keeper-enabled').checked = v.enabled;
    $('keeper-every').textContent = String(v.everyHours);
    const rows = [];
    const alerts = [];
    let tail = '';
    for (const [net, r] of Object.entries(v.nets)) {
        let result;
        if (r.running) result = 'running now…';
        else if (r.idle) result = `<span class="muted">${escapeHtml(r.idle)}</span>`;
        else if (r.ok === null) result = '<span class="muted">not run yet</span>';
        else if (r.ok) {
            const extra = [r.skipped ? `${r.skipped} skipped` : '', r.alreadySpent ? `${r.alreadySpent} already refunded elsewhere` : '', r.unreadable ? `${r.unreadable} could not be read` : ''].filter(Boolean).join(', ');
            result = `<span class="good">OK</span>, ${fmtNum(r.open)} open, ${fmtNum(r.due)} expired${extra ? `, ${escapeHtml(extra)}` : ''}`;
        } else result = `<span class="bad">failed</span>: ${escapeHtml(r.error || 'see the output')}`;
        if (r.fails >= 2) alerts.push(`${r.label}: failed ${r.fails} times in a row. Expired offers are not being refunded from this server.`);
        rows.push(
            `<tr><td>${escapeHtml(r.label)}</td><td>${escapeHtml(keeperWhen(r.lastAt))}</td><td>${result}</td>` +
                `<td>${r.ok === null ? '–' : fmtNum(r.refunded)}</td>` +
                `<td>${v.enabled && !r.idle ? escapeHtml(keeperWhen(r.nextAt)) : '–'}</td>` +
                `<td><button type="button" class="ghost" data-keeper-run="${net}" ${r.running || r.idle ? 'disabled' : ''}>Run now</button></td></tr>`,
        );
        if (r.tail?.length && (!tail || (r.lastAt ?? 0) > tail.at)) tail = { at: r.lastAt, text: `${r.label}, ${keeperWhen(r.lastAt)}\n\n${r.tail.join('\n')}` };
    }
    $('keeper-rows').innerHTML = rows.join('');
    $('keeper-alert').hidden = alerts.length === 0;
    $('keeper-alert').textContent = alerts.join(' ');
    $('keeper-tail').textContent = tail ? tail.text : 'Nothing yet.';
}

async function loadKeeper() {
    renderKeeper(await api('/api/kachat-domains/keeper'));
}

$('keeper-enabled')?.addEventListener('change', async (event) => {
    const on = event.target.checked;
    if (!on && !(await askConfirm('Turn the offer refund keeper off?\n\nExpired .kachat offers are then refunded only when their buyer opens their own app, or another server refunds them.'))) {
        event.target.checked = true;
        return;
    }
    try {
        renderKeeper(await api('/api/kachat-domains/keeper', { method: 'PUT', body: { enabled: on } }));
    } catch (e) {
        event.target.checked = !on;
        toast(e.message, 'bad');
    }
});

$('keeper-rows')?.addEventListener('click', async (event) => {
    const net = event.target.closest('[data-keeper-run]')?.dataset.keeperRun;
    if (!net) return;
    event.target.disabled = true;
    event.target.textContent = 'Running…';
    try {
        renderKeeper(await api('/api/kachat-domains/keeper/run', { method: 'POST', body: { net } }));
        toast('Refund keeper run finished.', 'good');
    } catch (e) {
        toast(e.message, 'bad');
        loadKeeper().catch(() => {});
    }
});

async function loadNames() {
    const setText = (id, v) => {
        const e = $(id);
        if (e) e.textContent = v;
    };
    const tag = $('names-state');
    const blank = () => {
        for (const id of ['names-network', 'names-covenant', 'names-genesis', 'names-daa', 'names-synced']) setText(id, '–');
    };
    const view = networkView;
    try {
        const s = await api(`/api/names/status?net=${view}`);
        if (networkView !== view) return;
        loadKachatDomains(s).catch(() => {});
        loadNamesStats().catch(() => {});
        if (!s || s.available === false) {
            if (tag) {
                tag.textContent = { off: 'no manifest', unreachable: 'indexer off' }[s?.reason] || 'not running';
                tag.className = 'tag off';
            }
            blank();
            setText('names-status-note', s?.message || 'The names module is not available yet.');
            return;
        }
        // A start block the node has pruned never comes back by itself
        // (K-Digital-Freedom-Indexer docs/KACHAT_NAMES_PRUNED_START.md).
        const pruned = s.error === 'start_block_pruned';
        if (tag) {
            tag.textContent = pruned ? 'stuck' : s.synced ? 'synced' : 'syncing';
            tag.className = `tag ${pruned ? 'bad' : s.synced ? 'ok' : 'warn'}`;
        }
        setText('names-network', s.network || (networkView === 'testnet' ? 'testnet-10' : 'mainnet'));
        // The indexer withholds registryCovenantId until synced (it is the apps'
        // switch to use it); the manifest's id comes through separately.
        setText('names-covenant', s.manifestRegistryCovenantId || s.registryCovenantId || '–');
        setText('names-genesis', s.genesisTxId || '–');
        setText('names-daa', s.indexedDaa != null ? fmtNum(s.indexedDaa) : '–');
        setText('names-synced', s.synced ? 'yes' : 'no');
        setText(
            'names-status-note',
            pruned
                ? `The follower cannot start: block ${String(s.startBlock || '').slice(0, 16)}… is older than this node keeps (about a day). Load a manifest the same day its genesis is sent, or run the node as an archival node. The apps are unaffected: they read the chain themselves.`
                : s.registryVersion
                  ? `Registry v${s.registryVersion}${
                        s.manifestPriceCovenantId ? `, price covenant ${s.manifestPriceCovenantId.slice(0, 12)}…` : ', fixed prices'
                    }.${
                        // The node had pruned the start block, so the indexer rebuilt the
                        // registry from the Kaspa REST API (K-Digital-Freedom-Indexer PRUNED_START.md §3).
                        s.bootstrappedAt
                            ? ` Rebuilt from the Kaspa REST API at DAA ${fmtNum(s.bootstrappedAt)}: offers made before then show up once they are accepted, declined or refunded.`
                            : ''
                    }`
                  : '',
        );
    } catch {
        // The other network's failure: the switch has already asked again for this one.
        if (networkView !== view) return;
        if (tag) {
            tag.textContent = 'not running';
            tag.className = 'tag off';
        }
        blank();
        setText('names-status-note', 'The names module is not available yet.');
    }
}

/** The overview's Registry stats card: names, the market and activity, from /stats/names. */
async function loadNamesStats() {
    const box = $('kd-stats');
    if (!box) return;
    let d;
    try {
        d = await api(`/api/names/stats?net=${networkView}`);
    } catch {
        d = { available: false, message: 'Stats are not available right now.' };
    }
    if (!d.available) {
        box.innerHTML = '';
        $('kd-stats-note').textContent = d.message || '';
        $('kd-stats-when').textContent = '';
        return;
    }
    const kas = (sompi) => (sompi == null ? '–' : `${fmtNum(Math.round(Number(sompi) / 1e8 * 100) / 100)} KAS`);
    const a = d.activity || {};
    const act = (k) => a[k] || { total: 0, last24h: 0, last7d: 0 };
    const tile = (label, value, sub = '') =>
        `<div class="stat"><span>${escapeHtml(String(value))}</span><small>${escapeHtml(label)}</small>${
            sub ? `<small class="stat-sub">${escapeHtml(sub)}</small>` : ''
        }</div>`;
    const recent = (k) => `${fmtNum(act(k).last24h)} today, ${fmtNum(act(k).last7d)} this week`;
    box.innerHTML = [
        tile('Names registered', fmtNum(d.names.active), `${fmtNum(d.names.owners)} owners`),
        tile('In grace', fmtNum(d.names.grace), `${fmtNum(d.names.lapsed)} lapsed`),
        tile('For sale', fmtNum(d.market.listed), d.market.floorPrice ? `from ${kas(d.market.floorPrice)}` : 'none listed'),
        tile('Open offers', fmtNum(d.market.openOffers), `${kas(d.market.openOfferValue)} offered`),
        tile('Registrations', fmtNum(act('registrations').total), recent('registrations')),
        tile('Renewals', fmtNum(act('renewals').total), recent('renewals')),
        tile('Sales', fmtNum(act('sales').total), `${kas(d.salesVolume)} in fixed-price sales`),
        tile('Offers made', fmtNum(act('offers').total), recent('offers')),
        tile('Listings', fmtNum(act('listings').total), recent('listings')),
        tile('Transfers', fmtNum(act('transfers').total), recent('transfers')),
        // What .kachat activity paid miners: network fees plus the registry's prices (paid as fee).
        d.fees
            ? tile('Paid to miners', kas(d.fees.total), d.fees.pending
                ? `${kas(d.fees.last7d)} this week, ${fmtNum(d.fees.pending)} older transactions still being added`
                : `${kas(d.fees.last24h)} today, ${kas(d.fees.last7d)} this week`)
            : '',
    ].join('');
    $('kd-stats-note').textContent = '';
    $('kd-stats-when').textContent = d.updatedAt ? `as of ${new Date(d.updatedAt).toLocaleTimeString()}` : '';
}

$('names-refresh')?.addEventListener('click', () => { loadNames().catch(() => {}); loadNamesStats().catch(() => {}); });
async function loadPush() {
    loadWebPush().catch(() => {});
    let d;
    try {
        d = await api('/api/push');
    } catch {
        return;
    }
    $('push-fcm-project').value = d.fcmProjectId || '';
    $('push-apns-team').value = d.apns?.teamId || '';
    $('push-apns-keyid').value = d.apns?.keyId || '';
    $('push-apns-topic').value = d.apns?.topic || 'com.kachat.app';
    $('push-apns-env').value = d.apns?.environment || 'production';
    // Never fill the key boxes: the panel does not read keys back out, and an
    // empty box means "keep what is saved".
    $('push-fcm-key').value = '';
    $('push-apns-key').value = '';
    const setPill = (id, present) => {
        const n = $(id);
        n.textContent = present ? 'key saved' : 'no key';
        n.className = present ? 'pill' : 'pill warn';
    };
    setPill('push-fcm-status', d.credentials?.fcm);
    setPill('push-apns-status', d.credentials?.apns);
    // A key alone does not sign anything: Apple also needs the Team ID and Key ID it belongs to,
    // and Firebase the project. Say what is missing instead of a reassuring "key saved".
    const incomplete = (id, missing) => {
        if (!missing.length) return;
        const n = $(id);
        n.textContent = `missing ${missing.join(' and ')}`;
        n.className = 'pill warn';
    };
    if (d.credentials?.apns) incomplete('push-apns-status', [!d.apns?.teamId && 'Team ID', !d.apns?.keyId && 'Key ID'].filter(Boolean));
    if (d.credentials?.fcm) incomplete('push-fcm-status', [!d.fcmProjectId && 'Project ID'].filter(Boolean));
    const on = (d.credentials?.fcm ? 1 : 0) + (d.credentials?.apns ? 1 : 0);
    const pushOn = Boolean(d.pushEnabled);
    // The on/off control is the sidebar switch (data-service="push"), like every other service;
    // here we only reflect the resulting state in the tab's status tag.
    const tag = $('push-state');
    if (!pushOn) {
        tag.textContent = 'off';
        tag.className = 'tag off';
    } else {
        tag.textContent = on === 2 ? 'on' : on === 1 ? 'on (partly set)' : 'on (no keys)';
        tag.className = on === 2 ? 'tag ok' : 'tag warn';
    }
    // Device census is its own call so a slow/absent indexer never blocks the settings form.
    loadPushStats().catch(() => {});
}

/** Render the indexer's device-registry census (GET /api/push/stats), degrading gracefully. */
async function loadPushStats() {
    const dl = $('push-stats');
    const note = $('push-stats-note');
    if (!dl) return;
    let d;
    try {
        d = await api('/api/push/stats');
    } catch {
        d = { available: false, reason: 'offline' };
    }
    if (!d.available) {
        dl.innerHTML = '';
        note.textContent =
            d.reason === 'unsupported'
                ? 'Update the indexer to enable the device census (GET /push/stats).'
                : 'The indexer is not reachable right now, so start it to see the device census.';
        return;
    }
    const rows = [['Total devices', d.total ?? 0]];
    const plat = d.by_platform || {};
    for (const k of Object.keys(plat).sort()) rows.push([k, plat[k]]);
    const env = d.apns_by_environment || {};
    for (const k of Object.keys(env).sort()) rows.push([`APNs ${k}`, env[k]]);
    rows.push(['VoIP-capable', d.voip_capable ?? 0]);
    rows.push(['With primary addr', d.with_primary_address ?? 0]);
    rows.push(['Posts on', d.kaposts_enabled ?? 0]);
    dl.innerHTML = rows
        .map(([k, v]) => `<div><dt>${escapeHtml(String(k))}</dt><dd>${escapeHtml(String(v))}</dd></div>`)
        .join('');
    note.textContent =
        'A live census from the indexer. A large “sandbox” or “unknown” iOS share is the usual reason notifications never arrive on iPhone.';
}

// ---- Web Push (the installed web app): one VAPID key per network ----

function webpushState(r) {
    if (r.live === 'on') return `<span class="good">on</span>, key served to browsers`;
    if (r.live === 'pending') return 'key stored; the indexer serves it after its next restart or update';
    if (r.live === 'offline') return r.keySet ? 'key stored; the indexer is not running' : 'the indexer is not running';
    if (r.live === 'error') return '<span class="bad">the indexer answered with an error</span>';
    return 'off: no key yet';
}

async function loadWebPush() {
    const box = $('webpush-rows');
    if (!box) return;
    const d = await api('/api/push/webpush');
    box.innerHTML = Object.entries(d.nets)
        .map(
            ([net, r]) =>
                `<tr><td>${escapeHtml(net)}</td><td>${webpushState(r)}</td>` +
                `<td><button type="button" class="ghost" data-webpush-setup="${net}" data-rotate="${r.keySet ? '1' : ''}">${r.keySet ? 'Rotate key' : 'Set up'}</button></td></tr>`,
        )
        .join('');
}

$('webpush-rows')?.addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-webpush-setup]');
    if (!btn) return;
    const net = btn.dataset.webpushSetup;
    const rotate = btn.dataset.rotate === '1';
    if (
        rotate &&
        !(await askConfirm(
            `Rotate the ${net} Web Push key?\n\nEvery browser subscribed on ${net} stops getting pushes until it notices the new key and signs up again, which its app does by itself within a day.`,
        ))
    ) {
        return;
    }
    btn.disabled = true;
    try {
        const r = await api('/api/push/webpush/setup', { method: 'POST', body: { net, rotate } });
        kResult('webpush-result', r.applied === 'next start' ? `The ${net} key is stored. The indexer is not running; it reads the key when it starts.` : `The ${net} key is stored. The indexer is restarting to read it (System, Update Queue).`, false);
    } catch (e) {
        kResult('webpush-result', e.message, true);
    } finally {
        btn.disabled = false;
        loadWebPush().catch(() => {});
    }
});

$('push-save').addEventListener('click', async () => {
    const body = {
        fcmProjectId: $('push-fcm-project').value.trim(),
        apns: {
            teamId: $('push-apns-team').value.trim(),
            keyId: $('push-apns-keyid').value.trim(),
            topic: $('push-apns-topic').value.trim(),
            environment: $('push-apns-env').value,
        },
    };
    // Keys travel only when the box is non-empty; blank keeps the saved one.
    const fcmKey = $('push-fcm-key').value.trim();
    const apnsKey = $('push-apns-key').value.trim();
    if (fcmKey) body.fcmServiceAccount = fcmKey;
    if (apnsKey) body.apnsKey = apnsKey;

    await runAction({
        key: 'push',
        title: 'Save push settings',
        request: () => api('/api/push/config', { method: 'POST', body }),
    });
    await loadPush();
});

// ------------------------------------------------------------ setup wizard ---

/**
 * The guided path to a public address, which is the only path most people
 * should need. It asks for a name on one of the Cloudflare account's domains,
 * shows exactly what it is about to change, and then does all of it: the DNS
 * record into the tunnel, whatever the service needs switched on, and the vhost.
 *
 * The alternative -- pick an upstream by hand -- is still there under Advanced.
 * This is for the person who wants their node reachable and does not want to
 * learn nginx to get there.
 */
let setupState = { key: null, step: 1, plan: null, mode: 'new', domain: null };

async function openSetup(key) {
    const service = publishState.services.find((s) => s.key === key);
    setupState = { key, step: 1, plan: null, mode: 'new', domain: null };

    $('setup-title').textContent = `Publish ${service?.label ?? key}`;
    $('setup-error').hidden = true;
    $('setup-subdomain').value = '';

    let info;
    try {
        info = await api(`/api/setup/${key}`);
    } catch (e) {
        return toast(e.message, 'bad');
    }
    setupState.plan = info;

    const zones = info.tunnel?.zones ?? [];
    $('setup-zone').innerHTML = zones.map((z) => `<option value="${escapeHtml(z.id)}">${escapeHtml(z.name)}</option>`).join('');
    renderSetupPreview();

    $('setup-after').textContent = (service?.afterNote ?? '').replace('{domain}', 'that name');
    $('setup-auth').checked = false;
    $('setup-auth-fields').hidden = true;
    // gRPC apps cannot answer a password prompt, and the manager refuses one on a gRPC name:
    // the allowlist is the lock there.
    const grpc = service?.kind === 'grpc' || key === 'kaspad-grpc';
    $('setup-auth').disabled = grpc;
    $('setup-auth-row').hidden = grpc;
    $('setup-auth-grpc').hidden = !grpc;
    $('setup-allowlist').value = '';
    // Something else on the network: the one thing the panel cannot know is where it is.
    $('setup-origin-row').hidden = !service?.multiple;
    $('setup-origin').value = '';

    // A second service starts from a list of names rather than from a blank one.
    renderDomainChoices();
    setupState.step = publishState.domains.length ? 0 : 1;
    renderSetupStep();
    $('setup-dialog').showModal();
}

/**
 * The names already here, and one more choice: a new one. The list answers the
 * two questions worth asking at the point a name is chosen -- which names do I
 * have, and what is on them already.
 */
function renderDomainChoices() {
    const list = $('setup-domain-list');
    const service = publishState.services.find((s) => s.key === setupState.key);

    list.innerHTML = publishState.domains
        .map((d) => {
            // One of many (something else on the network) is never already on a
            // name: every host there, its own kind included, is somebody else.
            const others = (d.hosts ?? []).filter((h) => service?.multiple || h.kind !== service?.kind);
            const mine = service?.multiple ? null : (d.hosts ?? []).find((h) => h.kind === service?.kind);

            // A name can carry several services, so "in use" is information
            // rather than a refusal. What cannot work, the server's own rules
            // (publish.pathFor): gRPC or the panel sharing a name, either way
            // round, and a service that must own the root joining a name whose
            // root is taken.
            const loner = !others.length
                ? null
                : service?.ownName
                  ? service
                  : publishState.services.find((sv) => sv.ownName && others.some((h) => h.kind === sv.kind));
            const rootTaken = service?.rootOnly && !d.rootFree;
            const blocked = !mine && Boolean(loner || rootTaken);
            const sharing = others.map(hostWords).join(', ');

            // Plain text, escaped once below: host words and labels come from saved hosts.
            const note = blocked && loner
                ? loner === service
                    ? `${service.label} needs a name of its own, and this one has ${sharing}`
                    : `${loner.label} is on this name and needs it to itself, so give this one a name of its own instead`
                : blocked
                  ? `${serviceLabel(d.usedBy)} is at the root, so give this one a name of its own instead`
                  : mine
                    ? `already serving this${mine.path === '/' ? '' : ` at ${mine.path}`}`
                    : others.length
                      ? `shared with ${sharing}, so this joins at ${service?.sharedPath ?? '/' + setupState.key}`
                      : d.tunnel === 'on'
                        ? 'free, and on the tunnel'
                        : 'free, not on the tunnel yet';

            return `<label class="domain-choice${blocked ? ' taken' : ''}">
        <input type="radio" name="setup-domain" value="${escapeHtml(d.domain)}"${blocked ? ' disabled' : ''}>
        <span>
          <strong>${escapeHtml(d.domain)}</strong>
          <small>${escapeHtml(note)}</small>
        </span>
      </label>`;
        })
        .join('')
        .concat(`<label class="domain-choice">
        <input type="radio" name="setup-domain" value="" checked>
        <span><strong>Give it a name of its own</strong><small>a new name on your domain, like <code>node.${escapeHtml(
            setupState.plan?.tunnel?.zones?.[0]?.name ?? 'example.com',
        )}</code></small></span>
      </label>`);
}

/** The full name the name step would make, or null while it is not a valid one. */
function enteredName() {
    const zone = (setupState.plan?.tunnel?.zones ?? []).find((z) => z.id === $('setup-zone').value);
    if (!zone) return null;
    const sub = $('setup-subdomain').value.trim().toLowerCase().replace(/\.+$/, '');
    if (!sub || sub === '@') return zone.name;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(sub)) return null;
    return `${sub}.${zone.name}`;
}

function renderSetupPreview() {
    const name = enteredName();
    $('setup-preview').textContent = name
        ? `This publishes on https://${name}`
        : $('setup-subdomain').value.includes('.')
          ? 'One word in front of the domain, with no dots.'
          : 'Letters, numbers and dashes, not starting or ending with a dash.';
}
$('setup-subdomain').addEventListener('input', renderSetupPreview);
$('setup-zone').addEventListener('change', renderSetupPreview);

/** The name this run will publish on, whichever way it was chosen. */
const setupDomain = () => (setupState.mode === 'existing' ? setupState.domain : enteredName());

function renderSetupStep() {
    const { step, plan } = setupState;
    for (const section of document.querySelectorAll('#setup-form .setup-step')) {
        section.hidden = Number(section.dataset.step) !== step;
    }
    $('setup-back').hidden = step === (publishState.domains.length ? 0 : 1);
    $('setup-next').hidden = step === 3;
    $('setup-run').hidden = step !== 3;

    if (step !== 3) return;

    const domain = setupDomain();
    const record = publishState.domains.find((d) => d.domain === domain);
    const joining = (record?.hosts ?? []).filter((h) => plan.service.multiple || h.kind !== plan.service.kind);
    // The address is the name plus wherever this service lands on it, which is
    // not always the root once a name is shared.
    const path = joining.some((h) => h.path === '/') ? (plan.service.sharedPath ?? `/${setupState.key}`) : '';
    setupState.address = `https://${domain}${path}`;

    const what = plan.service.multiple ? 'It' : plan.service.label;
    $('setup-summary').textContent = joining.length
        ? `${what} will answer on ${setupState.address}, alongside ${joining
              .map(hostWords)
              .join(', ')} already on that name. Everything below happens in one go:`
        : `${what} will answer on ${setupState.address}. Everything below happens in one go:`;
    $('setup-plan').innerHTML = (plan.steps ?? [])
        // The DNS step belongs to a name not yet on the tunnel. One that already
        // is skips it, and listing it anyway would promise work that will not
        // happen.
        .filter((st) => !(st.key === 'dns' && record?.tunnel === 'on'))
        .map(
            (st) => `<li class="${st.done ? 'done' : ''}">
        <strong>${escapeHtml(st.label)}</strong>${st.done ? ' <span class="tag ok">already done</span>' : ''}
        <small>${escapeHtml(st.detail ?? '')}</small>
      </li>`,
        )
        .join('');

    const svc = publishState.services.find((s) => s.key === setupState.key);
    $('setup-after').textContent = (svc?.afterNote ?? '').replace('{domain}', setupState.address.replace(/^https:\/\//, ''));
}

$('setup-next').addEventListener('click', () => {
    const { step } = setupState;
    $('setup-error').hidden = true;

    if (step === 0) {
        const chosen = document.querySelector('input[name="setup-domain"]:checked')?.value ?? '';
        if (chosen) {
            // A name already here needs nothing else.
            setupState.mode = 'existing';
            setupState.domain = chosen;
            setupState.step = 3;
        } else {
            setupState.mode = 'new';
            setupState.domain = null;
            $('setup-subdomain').value = '';
            renderSetupPreview();
            setupState.step = 1;
        }
        renderSetupStep();
        return;
    }

    if (step === 1) {
        if (!(setupState.plan?.tunnel?.zones ?? []).length) return toast('Your Cloudflare account has no domain the panel can see.', 'bad');
        const name = enteredName();
        if (!name) return toast('Use one word in front of the domain: letters, numbers and dashes.', 'bad');
        // Typing a name that is already here is choosing it.
        if (publishState.domains.some((d) => d.domain === name)) {
            setupState.mode = 'existing';
            setupState.domain = name;
        }
        setupState.step = 3;
        renderSetupStep();
    }
});

$('setup-back').addEventListener('click', () => {
    const { step, mode } = setupState;
    // Retrace the path forward took: an existing name skipped the name step and
    // lands on the list it was chosen from.
    if (step === 3) setupState.step = mode === 'existing' && publishState.domains.length ? 0 : 1;
    else setupState.step = publishState.domains.length ? 0 : 1;
    if (setupState.step === 1) setupState.mode = 'new';
    renderSetupStep();
});

$('setup-auth').addEventListener('change', (event) => {
    $('setup-auth-fields').hidden = !event.target.checked;
});

$('setup-run').addEventListener('click', async () => {
    const { key, mode, domain } = setupState;
    const body = {
        domain: mode === 'existing' ? domain : undefined,
        subdomain: mode === 'existing' ? undefined : $('setup-subdomain').value.trim(),
        zoneId: mode === 'existing' ? undefined : $('setup-zone').value,
        auth: $('setup-auth').checked && !$('setup-auth').disabled
            ? { enabled: true, user: $('setup-auth-user').value.trim(), password: $('setup-auth-pass').value }
            : { enabled: false },
        allowlist: $('setup-allowlist').value,
        origin: $('setup-origin').value.trim() || undefined,
    };
    if (!$('setup-origin-row').hidden && !body.origin) {
        const box = $('setup-error');
        box.textContent = 'Enter its address on your network, like http://192.168.1.20:8123.';
        box.hidden = false;
        return;
    }

    if (key === 'kaspad' && unsafeRpcOn()) {
        if (!await confirmUnsafeRpc("Publish the node's RPC (wRPC Borsh) while unsafe RPC calls are on?")) return;
    }
    $('setup-run').disabled = true;
    try {
        await api(`/api/setup/${key}`, { method: 'POST', body });
        $('setup-dialog').close();
        // The job console is where every long job in this panel reports, and
        // this one has more to say than a toast can hold.
    } catch (e) {
        const box = $('setup-error');
        box.textContent = e.message;
        box.hidden = false;
    } finally {
        $('setup-run').disabled = false;
    }
});

$('proxy-reload').addEventListener('click', async () => {
    try {
        await api('/api/proxy/reload', { method: 'POST' });
        toast('nginx configuration reloaded.', 'good');
    } catch (e) {
        toast(e.message, 'bad');
    }
});

// Same action as "Re-apply nginx config" above, given its own tab so it is easy
// to find after an update: rewrite every domain's vhost from the current code
// and reload nginx, which is what makes a generator change (new headers, new
// routing) reach the live domains.
$('proxy-restart-btn').addEventListener('click', async () => {
    const btn = $('proxy-restart-btn');
    const err = $('proxy-restart-error');
    err.hidden = true;
    btn.disabled = true;
    const was = btn.textContent;
    btn.textContent = 'Restarting…';
    try {
        await api('/api/proxy/reload', { method: 'POST' });
        toast('All domains restarted: nginx configuration rewritten and reloaded.', 'good');
    } catch (e) {
        err.textContent = e.message;
        err.hidden = false;
    } finally {
        btn.disabled = false;
        btn.textContent = was;
    }
});

let editingId = null;

function openProxyDialog(proxy) {
    editingId = proxy?.id ?? null;
    $('proxy-dialog-title').textContent = proxy ? `Edit ${proxy.domain}` : 'Add proxy host';
    $('px-error').hidden = true;

    const kind = proxy?.target?.kind ?? 'borsh';
    $('px-target').innerHTML = Object.entries(targetKinds)
        .map(([key, meta]) => `<option value="${key}">${escapeHtml(meta.label ?? key)}</option>`)
        .join('');
    // A host pointing at something this panel no longer offers keeps its own
    // option, so opening it cannot silently repoint it at the first in the list.
    if (kind && !targetKinds[kind]) {
        $('px-target').insertAdjacentHTML('beforeend', `<option value="${escapeHtml(kind)}">${escapeHtml(kind)}</option>`);
    }

    $('px-domain').value = proxy?.domain ?? '';
    $('px-target').value = kind;
    $('px-scheme').value = proxy?.target?.scheme ?? 'http';
    $('px-host').value = proxy?.target?.host ?? '';
    $('px-port').value = proxy?.target?.port ?? '';
    $('px-websocket').checked = proxy?.websocket ?? true;
    $('px-auth').checked = Boolean(proxy?.auth?.enabled);
    $('px-user').value = proxy?.auth?.user ?? '';
    $('px-pass').value = '';
    $('px-allow').value = (proxy?.allowlist ?? []).join('\n');
    $('px-rate').value = proxy?.rateLimit ?? '';
    $('px-enabled').checked = proxy?.enabled !== false;

    pxAuthBeforeGrpc = null;
    toggleCustomTarget();
    $('proxy-dialog').showModal();
}

// The password box as it was before a gRPC target unticked it. Picking another target puts it
// back, or a host with a password would be saved open just for having passed through gRPC.
let pxAuthBeforeGrpc = null;

const toggleCustomTarget = () => {
    const kind = $('px-target').value;
    $('px-custom').hidden = kind !== 'custom';
    // No password on a gRPC name (the manager refuses one): its apps cannot answer the prompt.
    // Unticked as well as hidden, so a host saved with one before can still be saved.
    const grpc = kind === 'grpc' || Boolean(targetKinds[kind]?.grpc);
    if (grpc) {
        pxAuthBeforeGrpc ??= $('px-auth').checked;
        $('px-auth').checked = false;
    } else if (pxAuthBeforeGrpc !== null) {
        $('px-auth').checked = pxAuthBeforeGrpc;
        pxAuthBeforeGrpc = null;
    }
    $('px-auth').disabled = grpc;
    $('px-auth-row').hidden = grpc;
    // The fields show only with the box ticked: filled in under an unticked box, they read as a
    // password that is on while Save publishes the host open.
    $('px-auth-fields').hidden = grpc || !$('px-auth').checked;
    $('px-auth-grpc').hidden = !grpc;
};
$('px-target').addEventListener('change', toggleCustomTarget);
$('px-auth').addEventListener('change', toggleCustomTarget);

$('proxy-form').addEventListener('submit', async (event) => {
    if (event.submitter?.value !== 'save') return; // cancel
    event.preventDefault();

    const err = $('px-error');
    err.hidden = true;

    const payload = {
        domain: $('px-domain').value.trim().toLowerCase(),
        enabled: $('px-enabled').checked,
        websocket: $('px-websocket').checked,
        target: {
            kind: $('px-target').value,
            scheme: $('px-scheme').value,
            host: $('px-host').value.trim(),
            port: Number($('px-port').value) || undefined,
        },
        auth: {
            enabled: $('px-auth').checked,
            user: $('px-user').value.trim(),
            password: $('px-pass').value || undefined,
        },
        allowlist: lines('px-allow'),
        rateLimit: Number($('px-rate').value) || null,
    };

    if (RPC_PROXY_KINDS.has(payload.target.kind) && payload.enabled && unsafeRpcOn()) {
        if (!await confirmUnsafeRpc(`Publish the node's RPC on ${payload.domain || 'this name'} while unsafe RPC calls are on?`)) return;
    }
    try {
        if (editingId) await api(`/api/proxies/${editingId}`, { method: 'PUT', body: { proxy: payload } });
        else await api('/api/proxies', { method: 'POST', body: { proxy: payload } });

        $('proxy-dialog').close();
        await loadProxies();
        toast('Proxy host saved.', 'good');
    } catch (e) {
        err.textContent = e.message;
        err.hidden = false;
    }
});

// ------------------------------------------------------------------- logs ---

// Log text size, kept per view. Each log is read for its own reasons -- one
// gets skimmed for a single line, another gets stared at -- so a size that
// suits one is rarely the size that suits the next.
const LOG_ZOOM_KEY = 'kaspa-node-log-size';
const LOG_SIZE_MIN = 9;
const LOG_SIZE_MAX = 22;
const LOG_SIZE_DEFAULT = 11.5;
const LOG_SIZE_STEP = 1.5;

const logSizeKey = (view) => `${LOG_ZOOM_KEY}:${view}`;

function logSize(view) {
    const stored = Number(localStorage.getItem(logSizeKey(view)));
    return Number.isFinite(stored) && stored >= LOG_SIZE_MIN && stored <= LOG_SIZE_MAX ? stored : LOG_SIZE_DEFAULT;
}

/**
 * Sets the size on the view's own element, so the variable resolves for that
 * subtree only. The buttons that drive it disable at the ends of the range.
 */
function applyLogSize(view, size) {
    const clamped = Math.min(LOG_SIZE_MAX, Math.max(LOG_SIZE_MIN, size));
    const nodes = document.querySelectorAll(`[data-logview="${view}"]`);
    // One id, one view. Styling every match keeps this correct even if a view
    // id is ever reused, instead of silently resizing whichever came first.
    for (const node of nodes) node.style.setProperty('--log-size', `${clamped}px`);
    try {
        localStorage.setItem(logSizeKey(view), String(clamped));
    } catch {
        /* private browsing: the size just will not persist */
    }
    for (const button of document.querySelectorAll(`[data-zoom][data-zoom-view="${view}"]`)) {
        const step = Number(button.dataset.zoom);
        button.disabled = step < 0 ? clamped <= LOG_SIZE_MIN : clamped >= LOG_SIZE_MAX;
    }
    return clamped;
}

/** Re-applies a stored size to a view, for tiles that are created later. */
function restoreLogSize(view) {
    applyLogSize(view, logSize(view));
}

document.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-zoom][data-zoom-view]');
    if (!button) return;
    const view = button.dataset.zoomView;
    const node = document.querySelector(`[data-logview="${view}"]`);
    // Keep a view that is pinned to the bottom pinned after the text resizes.
    const atBottom = node ? node.scrollHeight - node.scrollTop - node.clientHeight < 4 : false;
    applyLogSize(view, logSize(view) + Number(button.dataset.zoom) * LOG_SIZE_STEP);
    if (node && atBottom) node.scrollTop = node.scrollHeight;
});


// None of these is a service, so their dots stay hollow rather than implying a
// state they cannot have.
setNavHealth('logs', 'none');
setNavHealth('queue', 'none');
setNavHealth('global', 'none');
setNavHealth('support', 'none');

// One tile per container, all fed by a single multiplexed EventSource. Per-tile
// streams would need one connection each, and browsers cap concurrent
// HTTP/1.1 connections per origin at about six -- which the status poll and the
// job console also need.
let logStream = null;
const logBuffers = new Map();
const LOG_TILE_LINES = 400;

function logTile(key, label) {
    return `<article class="log-tile" data-tile="${key}">
      <div class="log-tile-head">
        <span class="dot" data-tiledot="${key}"></span>
        <span class="name">${escapeHtml(label)}</span>
        <span class="count" data-tilecount="${key}">0</span>
        <span class="zoom" role="group" aria-label="Text size"><button type="button" class="zoom-btn" data-zoom="-1" data-zoom-view="tile:${key}" title="Smaller text">−</button><button type="button" class="zoom-btn" data-zoom="1" data-zoom-view="tile:${key}" title="Larger text">+</button></span>
        <button type="button" data-expand="${key}" title="Expand this one to full width" aria-label="Expand">⤢</button>
        <button type="button" class="tile-reset" data-clear="${key}" title="Clear this log">Reset</button>
        <button type="button" class="tile-close" data-close="${key}" title="Close the expanded view" aria-label="Close">✕</button>
      </div>
      <pre data-tilelog="${key}" data-logview="tile:${key}"></pre>
    </article>`;
}

function renderLogTile(key) {
    const pre = document.querySelector(`[data-tilelog="${key}"]`);
    if (!pre) return;
    const buf = logBuffers.get(key) ?? [];
    const filter = $('log-filter').value.trim().toLowerCase();
    const shown = filter ? buf.filter((l) => l.toLowerCase().includes(filter)) : buf;

    // While filtering, a container with no match is dropped rather than left as
    // an empty box: the point of a filter is to be shown only what matched.
    const tile = document.querySelector(`[data-tile="${key}"]`);
    if (tile) tile.hidden = Boolean(filter) && shown.length === 0;

    pre.textContent = shown.join('\n');
    const count = document.querySelector(`[data-tilecount="${key}"]`);
    if (count) count.textContent = filter ? `${shown.length}/${buf.length}` : String(buf.length);
    if ($('log-follow').checked) pre.scrollTop = pre.scrollHeight;
}

/** Keeps the toolbar honest about what the filter is hiding. */
function updateLogSummary() {
    const tiles = [...document.querySelectorAll('.log-tile')];
    if (!tiles.length) return;
    const visible = tiles.filter((t) => !t.hidden);
    const filter = $('log-filter').value.trim();
    const note = $('logs-note');

    if (!filter) {
        note.textContent = `${tiles.length} container${tiles.length === 1 ? '' : 's'} running`;
    } else if (visible.length) {
        note.textContent = `${visible.length} of ${tiles.length} container${tiles.length === 1 ? '' : 's'} match “${filter}”`;
    } else {
        note.textContent = `Nothing matches “${filter}”`;
    }

    let empty = document.getElementById('log-no-match');
    if (!visible.length && filter) {
        if (!empty) {
            empty = document.createElement('p');
            empty.id = 'log-no-match';
            empty.className = 'empty-tile';
            $('log-grid').appendChild(empty);
        }
        empty.textContent = `No lines in any container match “${filter}”.`;
        empty.hidden = false;
    } else if (empty) {
        empty.hidden = true;
    }
}

function connectLogs() {
    logStream?.close();
    logBuffers.clear();
    const grid = $('log-grid');
    grid.innerHTML = '<p class="empty-tile">Connecting…</p>';

    logStream = new EventSource('/api/logs/stream-all');

    logStream.addEventListener('containers', (event) => {
        const { containers } = JSON.parse(event.data);
        const up = containers.filter((c) => c.running !== false).length;
        // A stopped container still has a log worth reading -- usually the one
        // that says why it stopped -- so it keeps its tile and the count says
        // how many of them are actually running.
        $('logs-note').textContent = containers.length
            ? `${containers.length} container${containers.length === 1 ? '' : 's'}, ${up} running`
            : '';
        // The tiles are about to be replaced, so anything lifted over them is
        // gone too; leaving the scrim would dim the page with nothing on top.
        closeLogOverlay();
        // The panel's own jobs first: installs, tunnel changes, restarts. It is
        // the log somebody is looking for after something went wrong, and it
        // exists whether or not any container does.
        grid.innerHTML =
            logTile(JOB_LOG_KEY, 'Panel jobs') +
            (containers.length
                ? containers.map((c) => logTile(c.key, c.label)).join('')
                : '<p class="empty-tile">Nothing is installed yet, so there are no container logs. The panel\'s own log is above.</p>');
        logBuffers.set(JOB_LOG_KEY, [...jobLog]);
        renderLogTile(JOB_LOG_KEY);
        for (const c of containers) {
            logBuffers.set(c.key, []);
            // The tile was just recreated, so its stored size needs reapplying.
            restoreLogSize(`tile:${c.key}`);
            const dot = document.querySelector(`[data-tiledot="${c.key}"]`);
            if (dot) dot.className = `dot ${c.running === false ? 'off' : 'ok'}`;
        }
        updateLogSummary();
    });

    logStream.addEventListener('line', (event) => {
        const { key, line } = JSON.parse(event.data);
        const buf = logBuffers.get(key);
        if (!buf) return;
        buf.push(line);
        if (buf.length > LOG_TILE_LINES) buf.splice(0, buf.length - LOG_TILE_LINES);
        const wasHidden = document.querySelector(`[data-tile="${key}"]`)?.hidden;
        renderLogTile(key);
        // A newly arrived line can pull a hidden container back into the match.
        if (wasHidden !== document.querySelector(`[data-tile="${key}"]`)?.hidden) updateLogSummary();
    });

    logStream.addEventListener('error', () => {
        for (const dot of document.querySelectorAll('[data-tiledot]')) dot.className = 'dot bad';
    });
}

/**
 * Lifts one log out of the grid and centres it over the rest.
 *
 * The tile is not moved in the DOM, only positioned over everything else, so it
 * keeps receiving the same stream it was already getting. Re-parenting it would
 * have meant rebuilding the element and losing whatever had scrolled past.
 */
let logOverlay = null;

function toggleLogOverlay(key) {
    const tile = document.querySelector(`[data-tile="${key}"]`);
    if (!tile) return;
    if (logOverlay === key) return closeLogOverlay();

    closeLogOverlay();
    tile.classList.add('expanded');
    logOverlay = key;

    const scrim = document.createElement('div');
    scrim.className = 'log-scrim';
    scrim.addEventListener('click', closeLogOverlay);
    document.body.appendChild(scrim);

    // A log pinned to the bottom should still be pinned after it changes size.
    const pre = tile.querySelector('pre');
    if (pre) pre.scrollTop = pre.scrollHeight;
}

function closeLogOverlay() {
    if (!logOverlay) return;
    document.querySelector(`[data-tile="${logOverlay}"]`)?.classList.remove('expanded');
    document.querySelector('.log-scrim')?.remove();
    logOverlay = null;
}

// Escape closes it, which is what every other overlay on the web does.
document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeLogOverlay();
});

// Download logs: the browser saves what the manager builds (attachment), nothing kept here.
$('logs-dl')?.addEventListener('click', () => {
    const preset = $('logs-dl-preset').value;
    const since = $('logs-dl-since').value;
    location.href = `/api/logs/download?preset=${encodeURIComponent(preset)}&since=${encodeURIComponent(since)}`;
});

$('log-filter').addEventListener('input', () => {
    for (const key of logBuffers.keys()) renderLogTile(key);
    updateLogSummary();
});

$('log-grid').addEventListener('click', (event) => {
    const expand = event.target.dataset?.expand;
    const clear = event.target.dataset?.clear;
    const close = event.target.dataset?.close;
    if (close) {
        // The X closes the expanded overlay; clearing a log is the "Reset" button.
        closeLogOverlay();
    } else if (expand) {
        toggleLogOverlay(expand);
    } else if (clear) {
        logBuffers.set(clear, []);
        renderLogTile(clear);
    }
});

// ---------------------------------------------------------------- console ---

let jobStream = null;

/**
 * What is waiting behind the job on screen. The console shows one job at a
 * time, so without this a queue of three looks like one.
 */
/** What is waiting, now that there is no console head to put it in. */
let lastQueueNote = '';
function renderQueue(pending) {
    // Queued updates have their own page; this is for what waits behind an overlay.
    const list = (pending ?? []).filter((j) => !j.queued);
    const note = list.length ? `then: ${list.map((j) => j.name).join(', ')}` : '';
    // Only when it changes: this runs on every job event, and a toast repeating
    // itself is worse than no toast at all.
    if (note && note !== lastQueueNote) toast(note);
    lastQueueNote = note;
}

const refreshQueueSoon = debounce(async () => {
    try {
        const { job } = await api('/api/jobs/current');
        renderQueue(job?.pending);
    } catch {
        /* the console is cosmetic */
    }
}, 250);

/**
 * A job that renders on its own page rather than in the console overlay.
 *
 * Flashing is watched from the screen you started it on: you have a board in
 * your hand and the port you picked is on that screen, so throwing a modal over
 * it hides the context you need if something goes wrong.
 */
let inlineJob = null;

function claimJob(namePrefix, { el, state, onEnd }) {
    inlineJob = { namePrefix, el, state, onEnd };
    el.textContent = '';
}

function inlineJobHandles(name) {
    return inlineJob && String(name || '').startsWith(inlineJob.namePrefix);
}

function appendInline(line) {
    const el = inlineJob.el;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    el.textContent += `${line}\n`;
    if (atBottom) el.scrollTop = el.scrollHeight;
}

/**
 * Everything the panel's own jobs have printed this session.
 *
 * Kept whether or not the logs tab is open, because the interesting moment for
 * a job log is usually after it has finished: something did not work and the
 * question is what it said. This is the panel's own log, sitting beside the
 * containers' logs, which is where somebody looks for it.
 */
const JOB_LOG_KEY = 'panel-jobs';
const jobLog = [];

function pushJobLine(line) {
    jobLog.push(line);
    if (jobLog.length > LOG_TILE_LINES) jobLog.splice(0, jobLog.length - LOG_TILE_LINES);

    const buf = logBuffers.get(JOB_LOG_KEY);
    if (!buf) return;
    buf.push(line);
    if (buf.length > LOG_TILE_LINES) buf.splice(0, buf.length - LOG_TILE_LINES);
    renderLogTile(JOB_LOG_KEY);
}

/**
 * A job that this page is not already watching -- because it was started before
 * the page loaded, or queued behind the one that just finished.
 *
 * Refreshing the browser during a half-hour rebuild used to lose it entirely:
 * the job carried on in the manager, the page came back with no overlay and an
 * Update button that looked ready, and pressing it queued a second rebuild
 * behind the first. The work is on the server and always was; only the window
 * onto it was tied to the page.
 */
function adoptRunningJob(job, note) {
    // Watching something of our own that has not finished. That one wins, and so does the
    // panel's own update, which is not a job but must not be closed under it either.
    if (pendingAction && (!pendingAction.finished || pendingAction.panelUpdate)) return;
    // Closed by hand once already. The job stream re-sends its snapshot every
    // time it reconnects, and a dropped connection is not a reason to put an
    // overlay back over somebody who has read it and moved on.
    if (dismissedJobs.has(job.id)) return;
    if (pendingAction) closeAction();

    const action = openAction({ key: null, title: job.name, note });
    // Elapsed from when the job really started, not from when this page noticed.
    const began = Date.parse(job.startedAt ?? '');
    if (!Number.isNaN(began)) action.startedAt = began;

    // Replaying what it has printed also puts the progress bar where it belongs.
    for (const line of job.lines ?? []) actionAppend(line);
    adoptActionJob(job.id);
    tickElapsed();
}

function connectJobs() {
    jobStream?.close();
    const stream = new EventSource('/api/jobs/stream');
    jobStream = stream;
    // A browser that gives up on the stream for good (readyState CLOSED rather than
    // retrying) would leave this page deaf to every job after it. Reopen it once the
    // manager answers again; a signed-out page gets its 401 from api() and goes to sign-in
    // instead. The snapshot a new stream starts with catches up on whatever was missed.
    const reopen = () =>
        setTimeout(async () => {
            if (jobStream !== stream) return;
            try {
                await api('/api/jobs/current');
            } catch {
                // Not answering yet (restarting, a proxy in between): try again while the
                // panel is still on screen.
                if (!$('app').classList.contains('hidden')) reopen();
                return;
            }
            if (jobStream === stream) connectJobs();
        }, 5000);
    stream.addEventListener('error', () => {
        if (stream.readyState === EventSource.CLOSED) reopen();
    });
    // A job already running when this page loaded: what it has printed so far
    // goes into the panel's log, so opening All logs shows it rather than
    // starting from the next line.
    jobStream.addEventListener('snapshot', (event) => {
        const job = JSON.parse(event.data);
        loadUpdateQueue();
        if (job.status !== 'running') {
            // The overlay's own job ended while the stream was down, and its end event went with
            // it: this is the only word of it, or the overlay waits for good.
            if (pendingAction?.jobId === job.id) actionJobEnded(job);
            return;
        }
        for (const line of job.lines ?? []) pushJobLine(line);
        // Queued updates are watched on the Update Queue page, never in the overlay.
        if (job.queued) return;
        renderQueue(job.pending);
        adoptRunningJob(
            job,
            'This was already running when the page loaded. It runs in the manager, not in the browser, so refreshing or closing the tab never interrupted it.',
        );
    });
    jobStream.addEventListener('start', (event) => {
        const job = JSON.parse(event.data);
        queuedSaid.delete(job.id);
        heldSaid.delete(job.id);
        loadUpdateQueue();
        pushJobLine(`\n> ${job.name}`);
        if (job.queued) {
            // The popup is the notice for a job this page just sent; a job started from
            // elsewhere (another browser, a reload) still gets a word.
            if (queuePeek.is(job.id)) queuePeek.state('running');
            else if (!pendingAction && !queueActionsInFlight) toast(`${job.name}: started (System, Update Queue)`);
            return;
        }
        renderQueue(job.pending);

        // The overlay is open on a job that has finished, and another was
        // waiting behind it. Follow that one rather than leaving it to run with
        // nothing on screen -- which is the same hole a refresh used to open.
        if (pendingAction?.finished) {
            return adoptRunningJob({ ...job, lines: [], startedAt: null }, 'This was queued behind the one that just finished.');
        }
        // Nothing pops up any more, so a job with no log of its own on screen
        // says once that it has started.
        if (!inlineJobHandles(job.name) && !pendingAction) toast(`${job.name}…`);
    });
    // Something was accepted but has not started. Saying so is the difference
    // between a queue and a click that appeared to do nothing.
    jobStream.addEventListener('queued', (event) => {
        const job = JSON.parse(event.data);
        // The server's word on the hold, as of now; the queue read below follows.
        updateQueue.held = job.held ?? null;
        loadUpdateQueue();
        if (job.queued) {
            queuedSaid.set(job.id, { ahead: job.ahead ?? 0, running: job.running ?? null, held: job.held ?? null });
            // Usually ahead of the answer to the request, so queueAction reads it. Behind it,
            // queueAction went by the snapshot: put the popup or overlay right.
            if (job.held && !job.running) {
                const waiting = `waiting for ${job.held} to finish`;
                if (queuePeek.is(job.id)) queuePeek.state(waiting);
                if (pendingAction?.jobId === job.id && !heldSaid.has(job.id)) {
                    actionAppend(`Waiting for ${job.held} to finish; this starts after it.`);
                    heldSaid.add(job.id);
                }
            }
            // queueAction has already said where it went.
            return;
        }
        if (job.ahead === 0 && !job.running) return;
        const waiting = `Waiting for ${job.running ?? 'the job running now'} to finish first.`;
        // If this is the overlay's own job, it belongs in its log rather than
        // in a toast behind it. It has no id yet, so it goes in the same place
        // as any other line that arrived early.
        if (pendingAction) actionLine(job.id, waiting);
        else toast(`${job.name}: queued behind ${job.running ?? 'the job running now'}`);
        refreshQueueSoon();
    });
    jobStream.addEventListener('line', (event) => {
        const { line, jobId } = JSON.parse(event.data);
        pushJobLine(line);
        updateQueueLine(jobId, line);
        queuePeek.line(jobId, line);
        // The overlay shows the action it started; a tab watching its own job
        // shows that one. Everything is in All logs either way.
        actionLine(jobId, line);
        if (inlineJob) appendInline(line);
    });
    jobStream.addEventListener('end', (event) => {
        const job = JSON.parse(event.data);
        queuedSaid.delete(job.id);
        heldSaid.delete(job.id);
        loadUpdateQueue();
        queuePeek.ended(job);
        settleQueueJob(job);
        if (!job.queued) renderQueue(job.pending);
        const wasOurs = pendingAction?.jobId === job.id;
        actionJobEnded(job);
        // Whether a service exists changes when a job finishes, and nothing
        // else tells the page that. Without this the Install overlay sat there
        // for up to ten seconds after the log had already said Done.
        loadServices().catch(() => {});

        // The overlay has already said how it went, in front of everything.
        if (wasOurs) {
            refreshStatus();
            return;
        }

        if (inlineJob) {
            appendInline(job.status === 'succeeded' ? '\n✓ Done.' : `\n✗ Failed: ${job.error}`);
            inlineJob.onEnd?.(job);
            inlineJob = null;
            refreshStatus();
            return;
        }
        toast(
            { succeeded: `${job.name}: done`, cancelled: `${job.name}: cancelled` }[job.status] ?? `${job.name}: failed`,
            { succeeded: 'good', cancelled: '' }[job.status] ?? 'bad',
        );
        refreshStatus();
        loadProxies();
        loadMining();
        loadApps();
        loadKassigner();
    });
}

// ------------------------------------------------------------- queue peek ---

/**
 * The small popup after an Update, Rebuild, Install or a switch: the job's name, whether it
 * started or is waiting, and its first log lines as they arrive. It hides itself five seconds
 * after the last thing it had to show (at most twelve in all), stays while the pointer is on
 * it, and opens the Update Queue when clicked. Not shown on the Update Queue page itself,
 * where the same is already on screen.
 */
const queuePeek = (() => {
    const PEEK_AFTER_MS = 5000;
    const PEEK_MAX_MS = 12_000;
    let jobId = null;
    let timer = null;
    let shownAt = 0;
    let hovering = false;
    const box = () => $('queue-peek');

    // Five seconds from the last thing it had to say, never past twelve from when it opened;
    // under the pointer it waits, a second at a time, and goes as soon as the pointer leaves.
    function arm() {
        clearTimeout(timer);
        const remaining = shownAt + PEEK_MAX_MS - Date.now();
        if (remaining <= 0) return hovering ? wait() : hide();
        timer = setTimeout(() => (hovering ? wait() : hide()), Math.min(PEEK_AFTER_MS, remaining));
    }
    function wait() {
        clearTimeout(timer);
        timer = setTimeout(() => (hovering ? wait() : hide()), 1000);
    }
    function hide() {
        clearTimeout(timer);
        timer = null;
        jobId = null;
        box()?.setAttribute('hidden', '');
    }
    function show(id, title, state) {
        const el = box();
        if (!el || $('tab-queue')?.classList.contains('active')) return;
        jobId = id;
        shownAt = Date.now();
        $('queue-peek-title').textContent = title;
        $('queue-peek-state').textContent = state;
        $('queue-peek-log').textContent = '';
        el.removeAttribute('hidden');
        arm();
    }
    const is = (id) => jobId !== null && jobId === id;
    function state(text) {
        if (!jobId) return;
        $('queue-peek-state').textContent = text;
        arm();
    }
    function line(id, text) {
        if (!is(id)) return;
        // Lines mean it runs, whatever the stream's start event said or when it came.
        const st = $('queue-peek-state');
        if (st.textContent === 'starting' || st.textContent.startsWith('waiting')) st.textContent = 'running';
        const log = $('queue-peek-log');
        log.textContent += `${text}\n`;
        log.scrollTop = log.scrollHeight;
        // Lines do not keep it open: a build logs for minutes, and this is a glance.
    }
    function ended(job) {
        if (!is(job.id)) return;
        state({ succeeded: 'done', cancelled: 'cancelled' }[job.status] ?? `failed: ${job.error ?? ''}`);
    }
    const el = box();
    el?.addEventListener('mouseenter', () => (hovering = true));
    el?.addEventListener('mouseleave', () => {
        hovering = false;
        arm();
    });
    el?.addEventListener('click', () => {
        hide();
        selectTab('queue');
    });
    return { show, is, state, line, ended, hide };
})();

// ------------------------------------------------------------ update queue ---

/**
 * System, Update Queue: what the manager is doing, one job at a time, and what
 * it will do next. The job running now shows its log as it arrives and how long
 * it has been going; the ones waiting can be taken out of the line; the last ten
 * finished keep their logs for when something went wrong.
 *
 * Every job is listed, not only updates: there is one line for all of them, and
 * a Restart asked for during a rebuild waits behind it like anything else.
 */
let updateQueue = { current: null, pending: [], history: [] };
let updateQueueTimer = null;
const updateQueueOpen = new Set();

function queueClock(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
    return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

function queueSince(iso) {
    const t = Date.parse(iso ?? '');
    return Number.isNaN(t) ? null : t;
}

const loadUpdateQueue = debounce(async () => {
    try {
        updateQueue = await api('/api/jobs/queue');
    } catch {
        return;
    }
    for (const job of updateQueue.history ?? []) {
        if (queueEnds.has(job.id)) settleQueueJob(job);
        // Same for the overlay: a job that ended during a reconnect, with another started since,
        // is only in the history.
        if (pendingAction?.jobId === job.id) actionJobEnded(job);
    }
    renderUpdateQueue();
}, 200);

function renderUpdateQueueCount() {
    const count = (updateQueue.current ? 1 : 0) + updateQueue.pending.length;
    const badge = $('queue-count');
    if (badge) {
        badge.hidden = count === 0;
        badge.textContent = String(count);
    }
    setNavHealth('queue', updateQueue.current || (updateQueue.held && updateQueue.pending.length) ? 'warn' : 'none');
}

function renderUpdateQueue() {
    renderUpdateQueueCount();
    if (!$('tab-queue')?.classList.contains('active')) return;

    const cur = updateQueue.current;
    const empty = $('queue-current-empty');
    empty.dataset.idle ??= empty.textContent;
    empty.textContent = updateQueue.held
        ? `Waiting for ${updateQueue.held} to finish. What is lined up below starts after it.`
        : empty.dataset.idle;
    empty.hidden = Boolean(cur);
    $('queue-current').hidden = !cur;
    if (cur) {
        const card = $('queue-current');
        if (card.dataset.job !== cur.id) {
            card.dataset.job = cur.id;
            $('queue-current-name').textContent = cur.name;
            const log = $('queue-current-log');
            log.textContent = (cur.lines ?? []).join('\n') + '\n';
            log.scrollTop = log.scrollHeight;
            const cancel = $('queue-current-cancel');
            cancel.hidden = cur.noCancel === true;
            cancel.disabled = false;
            cancel.textContent = 'Cancel';
        }
        tickUpdateQueue();
    } else {
        $('queue-current').dataset.job = '';
    }

    const waiting = $('queue-pending');
    $('queue-pending-empty').hidden = updateQueue.pending.length > 0;
    waiting.innerHTML = updateQueue.pending
        .map(
            (j, i) =>
                `<li class="queue-row"><span class="queue-pos">${i + 1}</span>` +
                `<span class="queue-name">${escapeHtml(j.name)}</span>` +
                `<span class="muted queue-when" data-since="${escapeHtml(j.queuedAt ?? '')}"></span>` +
                `<button class="ghost" data-queue-cancel="${escapeHtml(j.id)}">Remove</button></li>`,
        )
        .join('');

    const done = $('queue-history');
    $('queue-history-empty').hidden = updateQueue.history.length > 0;
    done.innerHTML = updateQueue.history
        .map((j) => {
            const took = queueSince(j.finishedAt) && queueSince(j.startedAt) ? queueClock(queueSince(j.finishedAt) - queueSince(j.startedAt)) : '';
            const label = { succeeded: 'done', failed: 'failed', cancelled: 'cancelled' }[j.status] ?? j.status;
            const tone = { succeeded: 'good', failed: 'bad' }[j.status] ?? '';
            const when = queueSince(j.finishedAt) ? new Date(queueSince(j.finishedAt)).toLocaleString() : '';
            const open = updateQueueOpen.has(j.id);
            return (
                `<li class="queue-done"><button class="queue-done-head" data-queue-open="${escapeHtml(j.id)}">` +
                `<span class="queue-status ${tone}">${escapeHtml(label)}</span>` +
                `<span class="queue-name">${escapeHtml(j.name)}</span>` +
                `<span class="muted">${escapeHtml(took ? `took ${took}` : '')}</span>` +
                `<span class="muted">${escapeHtml(when)}</span></button>` +
                (open ? `<pre class="queue-log">${escapeHtml((j.lines ?? []).join('\n'))}</pre>` : '') +
                `</li>`
            );
        })
        .join('');
    tickUpdateQueue();
}

/** The clocks: how long the running job has been going, how long each waiting one has waited. */
function tickUpdateQueue() {
    const cur = updateQueue.current;
    const began = queueSince(cur?.startedAt);
    if (began) $('queue-current-elapsed').textContent = `Running for ${queueClock(Date.now() - began)}`;
    for (const node of document.querySelectorAll('#queue-pending [data-since]')) {
        const at = queueSince(node.dataset.since);
        node.textContent = at ? `waiting ${queueClock(Date.now() - at)}` : '';
    }
}

/** A line from the job stream, for the running job's log on the queue page. */
function updateQueueLine(jobId, line) {
    const cur = updateQueue.current;
    if (!cur || cur.id !== jobId) return;
    (cur.lines ??= []).push(line);
    if (cur.lines.length > 2000) cur.lines.shift();
    if (!$('tab-queue')?.classList.contains('active') || $('queue-current').dataset.job !== jobId) return;
    const log = $('queue-current-log');
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    log.textContent += `${line}\n`;
    if (atBottom) log.scrollTop = log.scrollHeight;
}

function setUpdateQueueView(on) {
    clearInterval(updateQueueTimer);
    updateQueueTimer = null;
    if (!on) return;
    $('queue-current').dataset.job = '';
    loadUpdateQueue();
    updateQueueTimer = setInterval(() => {
        if (!$('tab-queue')?.classList.contains('active')) return setUpdateQueueView(false);
        tickUpdateQueue();
    }, 1000);
}

async function cancelQueuedJob(id, name, running) {
    const question = running
        ? `Cancel "${name}"?\n\nWhatever it has already done stays done: this stops it where it is rather than undoing it. A build keeps the parts it finished, so starting again does not start from the beginning.`
        : `Take "${name}" out of the queue?\n\nIt has not started, so nothing has changed yet.`;
    if (!(await askConfirm(question))) return false;
    try {
        await api(`/api/jobs/${id}/cancel`, { method: 'POST' });
        return true;
    } catch (e) {
        toast(e.message, 'bad');
        return false;
    } finally {
        loadUpdateQueue();
    }
}

$('queue-current-cancel')?.addEventListener('click', async () => {
    const cur = updateQueue.current;
    if (!cur) return;
    const button = $('queue-current-cancel');
    if (await cancelQueuedJob(cur.id, cur.name, true)) {
        button.disabled = true;
        button.textContent = 'Cancelling…';
    }
});

$('queue-pending')?.addEventListener('click', (event) => {
    const id = event.target.closest('[data-queue-cancel]')?.dataset.queueCancel;
    const job = updateQueue.pending.find((j) => j.id === id);
    if (job) cancelQueuedJob(job.id, job.name, false);
});

$('queue-history')?.addEventListener('click', (event) => {
    const id = event.target.closest('[data-queue-open]')?.dataset.queueOpen;
    if (!id) return;
    if (updateQueueOpen.has(id)) updateQueueOpen.delete(id);
    else updateQueueOpen.add(id);
    renderUpdateQueue();
});

// ------------------------------------------------------------------- boot ---

// Which services exist at all, which decides whether each row shows a button or
// a switch. Refreshed alongside the status poll so an install or an uninstall
// finishing is reflected without a reload.
// Ten seconds, not thirty: this is now the only thing that writes the switches,
// so how stale it is, is how stale they are.
// Only while the panel itself is on screen: before sign-in (or before the first password is
// set) every request answers 401, and polling would only bounce the auth screens around.
const loadServicesPoll = noOverlap(() => loadServices());
setInterval(() => {
    if (!$('app').classList.contains('hidden')) loadServicesPoll().catch(() => {});
}, 10_000);

api('/api/session')
    .then((s) => {
        if (s.panelVersion) $('version-badge').textContent = `v${s.panelVersion}`;
        panelAccess = { viaProxy: Boolean(s.viaProxy), directUrl: s.directUrl || '' };
        renderPasswordCard(!s.needsSetup);
        if (s.passwordUnusable) {
            // No password will be accepted, so say that rather than let someone
            // retype a correct one until they give up.
            const note = $('login-error');
            note.hidden = false;
            note.textContent =
                'The stored password cannot be read, so none will be accepted. It was truncated by an old bug in how the hash was saved. Clear ADMIN_PASSWORD_HASH in the .env file in your install directory, recreate the panel container, and set a new password.';
        }
        // A password is always required (KQS-001): with none set, the only thing
        // the panel shows is the screen to set one.
        needsSetup = Boolean(s.needsSetup);
        if (s.needsSetup) {
            // Docker Desktop: the first password also takes the one-time code from the stack folder.
            applySetupCode(s.setupCodeFile);
            showFirstRun(true);
        } else if (s.authenticated) {
            showApp();
            loadServices().catch(() => {});
        } else showLogin();
    })
    .catch(() => showLogin());

// -------------------------------------------------------- admin password ---

/**
 * Setting a password is the one change that replaces the container serving this
 * page, so it cannot report success the way everything else does: the answer
 * arrives as the panel coming back with a sign-in screen.
 */
function renderPasswordCard(isSet) {
    $('password-state').textContent = isSet
        ? 'A password is required to open this panel. Change it below; it cannot be removed, because the panel controls Docker on this machine.'
        : 'No password is set yet.';
    $('password-current-row').hidden = !isSet;
    $('password-save').textContent = isSet ? 'Change it' : 'Set a password';
}

/**
 * Waits for the panel to go away and come back, then reloads. The restart is
 * done by a detached container a second or two after the request returns, so
 * "still answering" does not yet mean "finished".
 */
$('signout-all')?.addEventListener('click', async () => {
    if (!(await askConfirm('Sign out every browser that is signed in to this panel? This one stays signed in.'))) return;
    try {
        await api('/api/auth/signout-all', { method: 'POST' });
        kResult('signout-all-result', 'Every other session is signed out.', false);
    } catch (e) {
        kResult('signout-all-result', e.message, true);
    }
});

async function waitForPanelRestart(note, resultId = 'password-result') {
    const deadline = Date.now() + 120_000;
    let wentDown = false;
    kResult(resultId, note, false);

    while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1500));
        try {
            const res = await fetch('/healthz', { cache: 'no-store' });
            if (res.ok && wentDown) return location.reload();
        } catch {
            wentDown = true;
        }
    }
    kResult(resultId, 'The panel has not come back. Check `docker logs kaspa-node-manager`.', true);
}

// Eye toggles on password fields: show what is being typed, then hide it again.
const EYE_OPEN =
    '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_SHUT =
    '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 19c-7 0-11-7-11-7a20.3 20.3 0 0 1 5.06-5.94"/><path d="M9.9 4.24A10.4 10.4 0 0 1 12 4c7 0 11 7 11 7a20.4 20.4 0 0 1-2.16 3.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
for (const btn of document.querySelectorAll('[data-pw-toggle]')) btn.innerHTML = EYE_OPEN;
document.addEventListener('click', (event) => {
    const btn = event.target.closest?.('[data-pw-toggle]');
    if (!btn) return;
    const input = document.getElementById(btn.dataset.pwToggle);
    if (!input) return;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.innerHTML = show ? EYE_SHUT : EYE_OPEN;
    const label = show ? 'Hide password' : 'Show password';
    btn.setAttribute('aria-label', label);
    btn.setAttribute('aria-pressed', show ? 'true' : 'false');
    btn.title = label;
    // A mouse click hands the typing back to the field, so Enter still submits the
    // form rather than pressing the eye again. From the keyboard, focus stays put.
    if (event.detail > 0) input.focus();
});

// Hide every revealed password again once it has been used, so it is not left on screen.
function hidePasswords() {
    for (const btn of document.querySelectorAll('[data-pw-toggle]')) {
        const input = document.getElementById(btn.dataset.pwToggle);
        if (input) input.type = 'password';
        btn.innerHTML = EYE_OPEN;
        btn.setAttribute('aria-label', 'Show password');
        btn.setAttribute('aria-pressed', 'false');
        btn.title = 'Show password';
    }
}

$('password-save').addEventListener('click', async () => {
    const password = $('password-new').value;
    const repeat = $('password-repeat').value;

    if (password.length < 8) return toast('Use at least 8 characters.', 'bad');
    if (password !== repeat) return toast('The two passwords are not the same.', 'bad');

    $('password-save').disabled = true;
    try {
        await api('/api/auth/password', {
            method: 'POST',
            body: { password, current: $('password-current').value },
        });
        $('password-new').value = '';
        $('password-repeat').value = '';
        $('password-current').value = '';
        hidePasswords();
        // In force immediately (auth reads .env live) and the response refreshed
        // the session, so no restart to wait on.
        kResult('password-result', 'Password saved. It is in force now.', false);
        $('password-save').disabled = false;
    } catch (e) {
        toast(e.message, 'bad');
        $('password-save').disabled = false;
    }
});

$('panel-port-save').addEventListener('click', async () => {
    const port = Number($('panel-port').value);
    // The restart would kill the running job and lose the queue (KQS-033).
    if (await panelUpdateBlockedByQueue('Moving the panel to another port')) return;
    if (!await askConfirm(`Move this panel to port ${port}?\n\nIt restarts, and this page will follow it to the new address. Anything you have bookmarked stops working.`)) return;

    $('panel-port-save').disabled = true;
    try {
        const r = await api('/api/panel/port', { method: 'POST', body: { port } });
        if (r.unchanged) return toast('It is already on that port.');
        // The address this page is on is about to stop answering, so it waits
        // for the new one rather than for this one to come back.
        kResult('panel-port-result', `Moving to port ${port}. This page will go there once it answers.`, false);
        const target = `${location.protocol}//${location.hostname}:${port}${location.pathname}`;
        const deadline = Date.now() + 120_000;
        while (Date.now() < deadline) {
            await new Promise((res) => setTimeout(res, 2000));
            try {
                await fetch(`${location.protocol}//${location.hostname}:${port}/healthz`, { mode: 'no-cors', cache: 'no-store' });
                return location.assign(target);
            } catch {
                /* not up yet */
            }
        }
        kResult('panel-port-result', `It has not answered on ${port} yet. Try ${target} directly.`, true);
    } catch (e) {
        toast(e.message, 'bad');
    } finally {
        $('panel-port-save').disabled = false;
    }
});

$('panel-lan')?.addEventListener('change', async (event) => {
    const lan = event.target.checked;
    // The restart would kill the running job and lose the queue (KQS-033).
    if (await panelUpdateBlockedByQueue('Changing who can open the panel')) {
        event.target.checked = !lan;
        return;
    }
    const ok = await askConfirm(
        lan
            ? 'Let other machines on your network open this panel?\n\nThe panel restarts; the node and every app keep running (the Update Queue must be empty, since a restart would lose it). The panel speaks plain HTTP, so your password crosses the network unencrypted: only do this on a network you trust, and never on a server whose port faces the internet. For remote access use Tunnel & domains (HTTPS) or an SSH tunnel.'
            : 'Limit the panel to this machine only?\n\nIt restarts. Afterwards it opens only at http://localhost on the server itself.',
    );
    if (!ok) {
        event.target.checked = !lan;
        return;
    }
    event.target.disabled = true;
    try {
        const r = await api('/api/panel/bind', { method: 'POST', body: { lan } });
        if (r.unchanged) return;
        const onThisMachine = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(location.hostname);
        if (!lan && !onThisMachine) {
            // This address stops answering; the panel is now only on the server itself.
            kResult('panel-lan-result', 'Done. The panel now answers only on the server itself (http://localhost).', false);
            return;
        }
        await waitForPanelRestart('Restarting the panel with the new address…', 'panel-lan-result');
    } catch (e) {
        event.target.checked = !lan;
        toast(e.message, 'bad');
    } finally {
        event.target.disabled = false;
    }
});

// -------------------------------------------------------- global settings ---

// The banner every page shows once the background check has found a newer panel. "Not now"
// hides it for that commit only, so the next update brings it back.
const PANEL_DISMISS_KEY = 'kqs.panelUpdateDismissed';
let panelNotice = null;
let panelNoticeTimer = null;

function startPanelNotice() {
    loadPanelNotice();
    // The server checks GitHub; this only reads what it found, so it is cheap.
    if (!panelNoticeTimer) panelNoticeTimer = setInterval(loadPanelNotice, 30 * 60_000);
}

async function loadPanelNotice() {
    try {
        renderPanelNotice(await api('/api/system/panel-notice'));
    } catch {
        /* signed out or restarting: the banner stays as it was */
    }
}

function renderPanelNotice(n) {
    panelNotice = n;
    $('global-autocheck').checked = n.autoCheck;
    let dismissed = null;
    try {
        dismissed = localStorage.getItem(PANEL_DISMISS_KEY);
    } catch {
        /* storage blocked: the banner just cannot be put off */
    }
    const show = Boolean(n.available && n.latest && dismissed !== n.latest.sha);
    $('panel-update-banner').hidden = !show;
    if (!show) return;
    const behind = n.behind ? `${n.behind} change${n.behind === 1 ? '' : 's'} newer than yours. ` : '';
    $('panel-update-banner-what').textContent = `${behind}Latest: ${n.latest.message}`;
}

$('panel-update-banner-open').addEventListener('click', () => {
    selectTab('global');
    selectSubtab($('tab-global'), 'global-update');
    // Check the branch the banner was about, so the Updates tab shows the same answer.
    if (panelNotice?.repo && !$('global-repo').dataset.touched) $('global-repo').value = panelNotice.repo;
    if (panelNotice?.ref && !$('global-ref').dataset.touched) $('global-ref').value = panelNotice.ref;
    $('global-check-btn').click();
    $('global-check-status').scrollIntoView({ block: 'center' });
});

$('panel-update-banner-dismiss').addEventListener('click', () => {
    try {
        if (panelNotice?.latest?.sha) localStorage.setItem(PANEL_DISMISS_KEY, panelNotice.latest.sha);
    } catch {
        /* nothing to remember it in */
    }
    $('panel-update-banner').hidden = true;
});

$('global-autocheck').addEventListener('change', async (event) => {
    const box = event.target;
    box.disabled = true;
    try {
        const n = await api('/api/system/panel-autocheck', { method: 'POST', body: { enabled: box.checked } });
        renderPanelNotice(n);
        toast(n.autoCheck ? 'The panel checks for its own updates every six hours.' : 'The panel no longer checks for updates on its own.');
    } catch (e) {
        box.checked = !box.checked;
        toast(e.message, 'bad');
    } finally {
        box.disabled = false;
    }
});

/**
 * Both actions here replace or delete the container serving this page, so
 * neither reports back the way every other job does. The panel does not get to
 * see the end of its own update: the request returns as soon as a detached
 * container has picked the work up, and the result is read out of a status file
 * once the panel is running again.
 */
async function loadGlobal() {
    const r = await api('/api/system');
    $('global-panel-version').textContent = r.panelVersion || '–';
    // Update panel keeps you on the branch you are on (System > Experimental changes it).
    if (r.panelRef && $('global-ref') && !$('global-ref').dataset.touched) $('global-ref').value = r.panelRef;
    showPanelBranch(r.panelRef);
    $('global-stack-dir').textContent = r.stackDir || '–';

    const last = r.lastUpdate;
    if (!last) return;
    kResult(
        'global-update-result',
        last.ok
            ? `Updated from ${last.repo}@${last.ref} at ${new Date(last.at).toLocaleString()}.`
            : `Last update failed: ${last.error || 'no reason recorded'}`,
        !last.ok,
    );
}

/**
 * The panel's own update check is the one thing that runs in the background (every six
 * hours, server side, switchable below). The page only reads its answer, and this button
 * asks GitHub there and then.
 */
/**
 * The Update button stays a plain one until a check says there is something to update to:
 * filled and lit only then, so it never looks like an update is waiting when nobody knows.
 */
function markPanelUpdate(ready) {
    $('global-update-btn').className = ready ? 'primary ready' : 'ghost';
}

$('global-check-btn').addEventListener('click', async () => {
    const button = $('global-check-btn');
    const repo = $('global-repo').value.trim();
    const ref = $('global-ref').value.trim();
    button.disabled = true;
    const el = $('global-check-status');
    setUpdateStatus(el, 'checking', 'Checking…');
    try {
        const q = new URLSearchParams({ repo, ref });
        const r = await api(`/api/system/panel-latest?${q}`);
        const when = r.latest.date ? new Date(r.latest.date).toLocaleString() : 'unknown date';
        markPanelUpdate(r.upToDate === false);
        if (r.upToDate === true) {
            setUpdateStatus(el, 'current', `Up to date: ${ref} is at ${r.latest.shortSha}, ${when}.`);
        } else if (r.upToDate === false) {
            const behind = r.compare?.behind ? `, ${r.compare.behind} commit${r.compare.behind === 1 ? '' : 's'} ahead of yours` : '';
            setUpdateStatus(el, 'available', `Update available: ${r.latest.shortSha}${behind}. ${r.latest.message}`);
        } else {
            // No recorded sha, which is every install that has not used this
            // button yet. Saying "up to date" here would be a guess.
            setUpdateStatus(el, 'info', `${ref} is at ${r.latest.shortSha} (${when}). This install has no recorded commit, so there is nothing to compare it against yet.`);
        }
    } catch (e) {
        markPanelUpdate(false);
        setUpdateStatus(el, 'error', e.message);
    } finally {
        button.disabled = false;
    }
});

/**
 * Updating the panel recreates the manager, which would stop the job running and lose
 * everything waiting in the Update Queue, so the manager refuses while it is not empty
 * (KQS-032). Asked first here, so the answer is "wait" with a way to the queue, not an error.
 * True when the queue is busy (and the person has been told).
 */
async function panelUpdateBlockedByQueue(what = 'Updating the panel') {
    let q;
    try {
        q = await api('/api/jobs/queue');
    } catch {
        return false; // the manager answers for itself if it is busy
    }
    const names = [...(q.current ? [q.current.name] : []), ...(q.pending ?? []).map((j) => j.name)];
    if (!names.length) return false;
    const open = await askConfirm(
        `Wait for the Update Queue first\n\n${what} restarts the panel, which would stop what is running and lose what is waiting:\n\n• ${names.join('\n• ')}\n\nOpen the Update Queue? Try again once it is empty.`,
    );
    if (open) selectTab('queue');
    return true;
}

$('global-update-btn').addEventListener('click', async () => {
    const button = $('global-update-btn');
    const repo = $('global-repo').value.trim();
    const ref = $('global-ref').value.trim();
    if (await panelUpdateBlockedByQueue()) return;
    if (!await askConfirm(`Update the panel from ${repo}@${ref}?\n\nIt will go offline for a minute or two while it rebuilds. The node keeps running.`)) return;

    button.disabled = true;
    try {
        // Baseline, so a previous failed update is not mistaken for this one's.
        const baseAt = await api('/api/system').then((s) => s.lastUpdate?.at ?? null).catch(() => null);
        await api('/api/system/panel-update', { method: 'POST', body: { repo, ref } });
        kResult('global-update-result', 'Rebuilding. Watch the log; this page reloads itself when the new panel is up.');
        showPanelUpdateOverlay(repo, ref, baseAt);
    } catch (e) {
        kResult('global-update-result', e.message, true);
        button.disabled = false;
    }
});

/**
 * The panel update is a detached sidecar, not a job, so it does not ride the
 * normal job overlay. This drives the same overlay box by hand: it streams the
 * sidecar's log live, then watches for the panel to drop out for the rebuild
 * and come back, at which point it reloads onto the new version. A build that
 * fails leaves the old panel running, which the status file reports, so that
 * path offers a way out instead of waiting forever.
 */
function showPanelUpdateOverlay(repo, ref, baseAt) {
    const log = $('action-log');
    const close = $('action-close');
    // A finished sentinel keeps the job-stream handlers out of this overlay and
    // lets the shared Close button work without the job machinery.
    // panelUpdate keeps Escape and job adoption off it until finish() hands it a way out.
    pendingAction = { finished: true, jobId: null, panelUpdate: true, resolve() {} };

    $('action-title').textContent = `Updating the panel from ${repo}@${ref}`;
    $('action-note').textContent =
        'The page drops out while it rebuilds, then reloads itself when the new panel is up. Your node keeps running.';
    log.textContent = '';
    $('action-spinner').hidden = false;
    $('action-cancel').hidden = true;
    close.hidden = true;
    close.disabled = true;
    $('action-hide').hidden = true;
    $('action-bar').className = 'action-bar working';
    $('action-bar-fill').style.width = '100%';
    $('action-elapsed').textContent = '';
    renderActionSteps({ phase: 'work' });
    $('action-overlay').hidden = false;

    const append = (line) => {
        const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
        log.textContent += `${line}\n`;
        if (atBottom) log.scrollTop = log.scrollHeight;
    };
    append('> Starting the update...');

    // Live output from the sidecar. It outlives this manager, so the stream just
    // goes quiet when the panel is replaced; healthz is what confirms the end.
    let stream = null;
    try {
        stream = new EventSource('/api/logs/stream?container=panel-update');
        stream.addEventListener('line', (ev) => {
            try {
                append(JSON.parse(ev.data).line);
            } catch {
                /* ignore a malformed frame */
            }
        });
        stream.onerror = () => {}; // expected the moment the panel restarts
    } catch {
        /* no live log; the healthz watch below still finishes the job */
    }

    const stopStream = () => {
        try {
            stream?.close();
        } catch {
            /* already closed */
        }
    };

    const finish = ({ failed, message } = {}) => {
        stopStream();
        if (pendingAction) pendingAction.panelUpdate = false;
        if (message) append(message);
        $('action-spinner').hidden = true;
        $('action-bar').className = `action-bar${failed ? ' failed' : ''}`;
        $('action-bar-fill').style.width = '100%';
        renderActionSteps({ phase: 'work', outcome: failed ? 'failed' : 'succeeded' });
        close.hidden = false;
        close.disabled = false;
        close.focus();
        $('global-update-btn').disabled = false;
    };

    const deadline = Date.now() + 10 * 60_000;
    let wentDown = false;

    const tick = async () => {
        try {
            const res = await fetch('/healthz', { cache: 'no-store' });
            if (res.ok && wentDown) {
                renderActionSteps({ phase: 'finish' });
                append('\nThe new panel is up. Reloading...');
                stopStream();
                return location.reload();
            }
        } catch {
            wentDown = true;
        }

        // A failed build never takes the panel down, so the old one keeps
        // answering. Its result lands in the status file.
        if (!wentDown) {
            const last = await api('/api/system').then((s) => s.lastUpdate).catch(() => null);
            if (last && last.at !== baseAt && last.result === 'fail') {
                return finish({ failed: true, message: `\nThe update did not finish: ${last.error || 'the build failed. Your old panel is still running.'}` });
            }
        }

        if (Date.now() > deadline) {
            return finish({
                failed: true,
                message: '\nThe panel has not come back after ten minutes. The log above shows how far it got.',
            });
        }
        setTimeout(tick, 2500);
    };
    setTimeout(tick, 3000);
}

// Nothing else in the panel is guarded like this, because nothing else deletes
// the node, its chain data and the panel in one go.
const TEARDOWN_PHRASE = 'DELETE EVERYTHING';

// The phrase and the password: a session alone (a browser left signed in) is not enough.
function syncTeardownButton() {
    $('global-teardown-btn').disabled =
        $('global-teardown-confirm').value.trim() !== TEARDOWN_PHRASE || !$('global-teardown-password').value;
}
$('global-teardown-confirm').addEventListener('input', syncTeardownButton);
$('global-teardown-password').addEventListener('input', () => {
    $('global-teardown-error').hidden = true;
    syncTeardownButton();
});

$('global-teardown-btn').addEventListener('click', async () => {
    const error = $('global-teardown-error');
    error.hidden = true;
    let wallets = [];
    try {
        ({ wallets } = await api('/api/system/teardown/wallets'));
    } catch (err) {
        toast(err.message, 'error');
        return;
    }
    const walletNote = wallets.length
        ? '\n\nThese bot wallets may still hold KAS. Their keys are deleted too, so anything left in them is lost for good. ' +
          'Send it out from the Bot tab first.\n' +
          wallets
              .map((w) => `• ${w.name}: ${w.balanceKas === null ? 'balance unknown' : `${w.balanceKas.toFixed(4)} KAS`}`)
              .join('\n')
        : '';
    if (!await askConfirm(`Remove the node, all its data and this panel?\n\nThis cannot be undone. Docker itself stays installed.${walletNote}`)) return;

    $('global-teardown-btn').disabled = true;
    const password = $('global-teardown-password').value;
    const job = await runAction({
        key: null,
        title: 'Removing everything',
        note:
            'Every container, image, volume and file this stack created, including this panel. ' +
            'It cannot be cancelled: half a teardown leaves a stack with nothing left to finish taking it apart.',
        cancellable: false,
        terminal: true,
        request: () =>
            api('/api/system/teardown', { method: 'POST', body: { confirm: TEARDOWN_PHRASE, walletsOk: true, password } }).catch(
                (e) => {
                    // Said beside the box too, where it is retyped: a wrong password, say.
                    error.textContent = e.message;
                    error.hidden = false;
                    throw e;
                },
            ),
    });
    // Only reached when it never started -- the phrase or the password was wrong, or docker
    // refused to launch the container that does the removing.
    if (!job?.ok) syncTeardownButton();
});

// --- installable web app ---------------------------------------------------
// Register the network-first service worker (see public/sw.js) so the panel can
// be installed to the taskbar / home screen. Only works on a secure origin
// (https, or localhost), so a plain-http LAN visit simply skips it. Failure is
// never fatal to the panel.
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
}

// --- Global settings → Clear cache ---

const CACHE_TYPE_LABELS = {
    Images: 'Images',
    Containers: 'Containers (never removed here)',
    'Local Volumes': 'Volumes (never removed here)',
    'Build Cache': 'Build cache',
};

async function loadDiskCache() {
    const body = document.querySelector('#cache-usage tbody');
    body.innerHTML = '<tr><td colspan="4" class="muted">Reading…</td></tr>';
    try {
        const { rows } = await api('/api/system/disk-cache');
        body.innerHTML = rows
            .map(
                (r) =>
                    `<tr><td>${escapeHtml(CACHE_TYPE_LABELS[r.type] ?? r.type)}</td><td>${r.total}${r.active ? ` (${r.active} in use)` : ''}</td><td>${escapeHtml(r.size)}</td><td>${escapeHtml(r.reclaimable)}</td></tr>`,
            )
            .join('');
    } catch (e) {
        body.innerHTML = `<tr><td colspan="4" class="bad">${escapeHtml(e.message)}</td></tr>`;
    }
}

$('cache-refresh').addEventListener('click', () => loadDiskCache().catch(() => {}));

for (const button of document.querySelectorAll('[data-cache-clean]')) {
    button.addEventListener('click', async () => {
        const what = button.dataset.cacheClean;
        const title = button.textContent.trim();
        if (!await askConfirm(`${title}?\n\nVolumes, containers and images in use are kept. Unused images and build cache from other projects on this machine are cleared too.`)) return;
        await runAction({
            key: 'cache',
            title,
            note: 'Chain data, databases and running services are not touched.',
            request: () => api('/api/system/disk-cache/clean', { method: 'POST', body: { what } }),
        });
        loadDiskCache().catch(() => {});
    });
}

// --- Tunnel & domains: this machine's LAN address beside the title ---

async function loadLanIp() {
    const code = $('topbar-lan-ip');
    const button = $('topbar-lan-copy');
    try {
        const { ip } = await api('/api/network/lan');
        code.textContent = ip ?? 'unknown';
        // The shared copy handler reads data-copy.
        if (ip) button.dataset.copy = ip;
        else delete button.dataset.copy;
        button.disabled = !ip;
    } catch {
        code.textContent = 'unknown';
        button.disabled = true;
    }
}

// --- .kachat → Rules: the rules of the registry contract that is running ---
//
// Fixed rules come from the contracts themselves (kachat-domains contracts/*.sil and
// docs/REGISTRY_V4.md); every number comes from the manifest the viewed network's indexer follows
// (/api/names/rules), so a redeployment changes this page by itself.

const kasOf = (sompi) => {
    const n = Number(sompi);
    if (!Number.isFinite(n)) return '–';
    const kas = n / 1e8;
    return `${kas.toLocaleString(undefined, { maximumFractionDigits: 8 })} KAS`;
};

function spanOf(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '–';
    const units = [
        [365 * 86_400_000, 'year'],
        [86_400_000, 'day'],
        [3_600_000, 'hour'],
        [60_000, 'minute'],
        [1000, 'second'],
    ];
    for (const [size, word] of units) {
        if (n % size === 0 || n >= size * 2) {
            const v = Math.round((n / size) * 100) / 100;
            return `${v.toLocaleString()} ${word}${v === 1 ? '' : 's'}`;
        }
    }
    return `${n} ms`;
}

const TIER_LABELS = ['1 character', '2 characters', '3 characters', '4 characters', '5 or more characters'];
const TIER_KEYS = ['len1', 'len2', 'len3', 'len4', 'len5plus'];

/**
 * Registry v5 migrates its predecessor (kachat-domains docs/REGISTRY_V5.md): every name in the
 * old registry's snapshot can be imported with its owner and paid period, and new registrations
 * are refused until the import deadline.
 */
function migrationCard(r, p, short) {
    const mig = p.migration;
    if (!mig || !Number(mig.deadlineMs)) return '';
    const opens = new Date(Number(mig.deadlineMs));
    const open = Date.now() >= opens.getTime();
    const names = r.snapshot?.names;
    return `
      <article class="card span2 rules">
        <h3>Migration from the previous registry</h3>
        <ul class="plain">
          <li>This registry replaces registry ${short(mig.predecessorRegistryId)}. Contracts can't be upgraded, so a new
            version is a new registry that imports a snapshot of the old one${names != null ? ` (${escapeHtml(String(names))} name${names === 1 ? '' : 's'})` : ''}.</li>
          <li>An imported name keeps its owner and its paid period exactly as the snapshot recorded them. The contract checks
            each import against the snapshot's root (${short(mig.root)}), and only the name's owner or the migration sponsor can submit it.</li>
          <li>New registrations ${open ? 'opened' : 'open'} at <strong>${escapeHtml(opens.toLocaleString())}</strong>${open ? '' : '. Until then the contract refuses them, so every imported name is safe from being taken first'}.</li>
        </ul>
      </article>`;
}

async function loadNamesRules() {
    const box = $('names-rules');
    let r;
    try {
        r = await api(`/api/names/rules?net=${networkView}`);
    } catch (e) {
        box.innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`;
        return;
    }
    const p = r.params || {};
    const period = spanOf(p.periodMs);
    const maxYears = Number(p.maxYears) || 0;
    const prices = p.prices || {};
    const hasTables = prices.register && prices.renew;
    const v = Number(r.registryVersion) || 2;
    const esc = escapeHtml;
    const short = (h) => (h ? `<code title="${esc(h)}">${esc(String(h).slice(0, 16))}…</code>` : '–');

    const priceRows = TIER_KEYS.map((k, i) => {
        if (hasTables) {
            return `<tr><td>${TIER_LABELS[i]}</td><td>${kasOf(prices.register[k])}</td><td>${kasOf(prices.renew[k])}</td></tr>`;
        }
        return `<tr><td>${TIER_LABELS[i]}</td><td colspan="2">${kasOf(prices[k])}</td></tr>`;
    }).join('');

    const commitSecs = Number(p.tCommit) ? Math.round(Number(p.tCommit) / 10) : null;
    box.innerHTML = `
      <article class="card span2 rules">
        <h3>The registry</h3>
        <p class="muted">
          These are the rules the .kachat contract enforces on chain. Nobody can change them, not even
          the deployer: a change means a new contract version and a new registry. The numbers below
          come from the manifest Usernames verified against the contract source.
        </p>
        <dl class="kv vertical">
          <div><dt>Network</dt><dd>${esc(r.network || '–')}</dd></div>
          <div><dt>Contract version</dt><dd>registry v${v}${v >= 4 ? ' (fixed prices, no admin key)' : v === 3 ? ' (adjustable price record)' : ''}</dd></div>
          <div><dt>Registry id</dt><dd>${short(r.registryCovenantId)}</dd></div>
          <div><dt>Genesis transaction</dt><dd>${short(r.genesis?.txid)}</dd></div>
          ${Object.entries(r.templateHashes || {})
              .map(([k, h]) => `<div><dt>${esc(k.replace('Kachat', ''))} contract</dt><dd>${short(h)}</dd></div>`)
              .join('')}
        </dl>
      </article>

      <article class="card span2 rules">
        <h3>Names</h3>
        <ul class="plain">
          <li>A name is 1 to 32 characters: lowercase <code>a-z</code>, digits <code>0-9</code> and <code>-</code>, not starting or ending with <code>-</code>. It is used as <code>name.kachat</code>.</li>
          <li>Each name can have exactly one owner. This is enforced by the chain itself, not by any server.</li>
          <li>An owner is a K (Kaspa) address. Every action by an owner needs that address's signature.</li>
          <li>Each registered name holds a <strong>${kasOf(p.bond)}</strong> deposit, returned when it is released or reclaimed.</li>
        </ul>
      </article>
${migrationCard(r, p, short)}

      <article class="card span2 rules">
        <h3>Prices (per ${esc(period)})</h3>
        <table class="blocks">
          <thead><tr><th>Name length</th>${hasTables ? '<th>Register (first period)</th><th>Renew / extend (each period)</th>' : '<th colspan="2">Price per period</th>'}</tr></thead>
          <tbody>${priceRows}</tbody>
        </table>
        <ul class="plain">
          ${
              hasTables
                  ? `<li>Registering for several periods costs the register price for the first and the renew price for each one after it, so registering for two periods never costs more than registering for one and extending.</li>`
                  : `<li>Registry v${v} reads its prices from an on-chain price record that an authority key can change; these are the genesis prices.</li>`
          }
          <li>The price goes to the Kaspa miners as part of the network fee. Nobody collects it: there is no treasury and no admin key${v >= 4 ? ', and no one can change these prices' : ''}.</li>
          <li>The network fee for the transaction itself is paid on top.</li>
        </ul>
      </article>

      <article class="card span2 rules">
        <h3>Registering</h3>
        <ul class="plain">
          <li><strong>Two steps, so nobody can steal a name you are about to register.</strong> First a hidden commitment is sent, which reveals neither the name nor the owner. Then the registration spends it.</li>
          <li>The commitment must be at least ${esc(String(p.tCommit ?? '–'))} DAA old before it can be used${commitSecs ? ` (about ${commitSecs} seconds at 10 blocks per second)` : ''}. A commitment that is never used can be cancelled and its KAS taken back.</li>
          <li>A name can be prepaid for 1 to ${maxYears || '–'} period${maxYears === 1 ? '' : 's'} of ${esc(period)}.</li>
          <li>Each registration splits a free range of the registry in two, so the same name can never be registered twice.</li>
        </ul>
      </article>

      <article class="card span2 rules">
        <h3>Keeping a name</h3>
        <ul class="plain">
          <li><strong>Extend:</strong> add periods to the current one at any time, as long as the name is never paid more than ${maxYears || '–'} period${maxYears === 1 ? '' : 's'} past the start of its current period.</li>
          <li><strong>Renew:</strong> once renewal opens, ${esc(spanOf(p.renewWindowMs))} before the name expires, start a new period from the old expiry date, so no time is lost or gained. This also works during the grace period, and even after it, until someone reclaims the name.</li>
          <li>Anyone can extend or renew a name, so names can be gifted time. It stays with its owner.</li>
        </ul>
      </article>

      <article class="card span2 rules">
        <h3>Expiry</h3>
        <ul class="plain">
          <li><strong>Active:</strong> until the paid period ends.</li>
          <li><strong>Grace period, ${esc(spanOf(p.graceMs))}:</strong> the name has expired but still belongs to its owner and still resolves to them. The owner can still renew it.</li>
          <li><strong>Lapsed:</strong> after the grace period, <em>anyone</em> can reclaim the name. That frees it for anyone to register, and the ${kasOf(p.bond)} deposit goes back to the last owner.</li>
          <li>The owner can also release a name at any time and take the deposit back.</li>
        </ul>
      </article>

      <article class="card span2 rules">
        <h3>Selling and transferring</h3>
        <ul class="plain">
          <li><strong>Transfer:</strong> the owner can give the name to any address. Any listing is cleared.</li>
          <li><strong>List:</strong> the owner sets an asking price, or 0 to take it off sale.</li>
          <li><strong>Buy:</strong> anyone can buy a listed name for its asking price. The contract pays the seller in the same transaction, so a payment can never count for two purchases.</li>
          <li>A sale or transfer keeps the name's paid period and expiry date.</li>
        </ul>
      </article>

      <article class="card span2 rules">
        <h3>Offers</h3>
        <ul class="plain">
          <li>Anyone can lock KAS as an offer on any name, listed or not. The offer is tied to the name and to its owner at that moment.</li>
          <li><strong>Accept:</strong> only that owner can accept, and only while the name is still theirs. The name goes to the buyer and the owner receives the offer, less at most ${kasOf(p.offerMaxFee)} of network fee.</li>
          <li><strong>Decline:</strong> the owner can send an offer back to the buyer at any time. If the name changes owner, every earlier offer can no longer be accepted.</li>
          <li><strong>Withdraw:</strong> the buyer can take their KAS back at any time.</li>
          <li><strong>Refund:</strong> once an offer's refund time has passed, anyone can send the KAS back to the buyer.</li>
        </ul>
      </article>

      <article class="card span2 rules">
        <h3>Safety</h3>
        <ul class="plain">
          <li>Every owner signature covers the whole transaction (SIGHASH_ALL), so a signed action can't be redirected.</li>
          <li>No name can be seized, frozen or moved without its owner, except reclaiming a name after its grace period, which returns the deposit to the last owner.</li>
          <li>Registry v${v}${v >= 4 ? ' has no admin or authority key of any kind' : ' has one admin power: the price authority key'}.</li>
        </ul>
      </article>`;
}

// --- System > Experimental: apps still being tested, each on its own branch ---

/** The sidebar badge says when this panel runs an experimental branch, not main. */
function showPanelBranch(ref) {
    const badge = $('version-badge');
    if (!badge || !ref) return;
    const base = badge.textContent.split(' · ')[0];
    badge.textContent = ref === 'main' ? base : `${base} · ${ref}`;
    badge.classList.toggle('warn', ref !== 'main');
    badge.title = ref === 'main' ? '' : `This panel runs the experimental branch "${ref}" (System > Experimental).`;
}

$('global-ref')?.addEventListener('input', () => {
    $('global-ref').dataset.touched = '1';
});

let expState = null;

async function loadExperimental(force = false) {
    const list = $('exp-list');
    let r;
    try {
        r = await api(`/api/system/experimental${force ? '?force=1' : ''}`);
    } catch (e) {
        list.innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`;
        return;
    }
    expState = r;
    showPanelBranch(r.current);

    // This panel
    $('exp-current-text').innerHTML = r.experimental
        ? `This panel runs the experimental branch <code>${escapeHtml(r.current)}</code>${
              r.title ? ` (${escapeHtml(r.title)})` : ''
          }. Update panel (Global settings) keeps it on this branch.`
        : 'This panel runs <code>main</code>, the regular release everyone gets.';
    $('exp-leave').hidden = !r.experimental;
    const installed = r.apps.filter((a) => a.installed);
    $('exp-leave-apps').hidden = !installed.length;
    $('exp-leave-remove-row').hidden = !installed.length;
    $('exp-leave-keep-row').hidden = !installed.length;
    if (installed.length) {
        $('exp-leave-apps').innerHTML = `<p><strong>Only this branch can run ${installed
            .map((a) => escapeHtml(a.label))
            .join(', ')}.</strong> On main, ${installed.length === 1 ? 'it' : 'they'} would keep running with nothing in the panel to switch ${
            installed.length === 1 ? 'it' : 'them'
        } off or remove ${installed.length === 1 ? 'it' : 'them'}.</p>`;
    }

    // The branches
    if (r.error && !r.branches.length) {
        list.innerHTML = `<p class="error">${escapeHtml(r.error)}</p>`;
        return;
    }
    if (!r.branches.length) {
        list.innerHTML = '<p class="muted">Nothing is being tested right now.</p>';
        return;
    }
    list.innerHTML = r.branches
        .map((b) => {
            const here = b.branch === r.current;
            const fresh =
                b.behind == null
                    ? ''
                    : b.behind === 0
                      ? 'Up to date with main.'
                      : `${b.behind} change${b.behind === 1 ? '' : 's'} on main ${b.behind === 1 ? 'is' : 'are'} not in it yet.`;
            return `
          <div class="exp-item">
            <div class="node-head"><h4>${escapeHtml(b.title)}</h4>
              <span class="tag ${here ? 'ok' : ''}">${here ? 'running here' : escapeHtml(b.branch)}</span></div>
            <p class="muted">${escapeHtml(b.summary)}</p>
            <p class="hint">Branch <code>${escapeHtml(b.branch)}</code>${b.updatedAt ? `, updated ${escapeHtml(new Date(b.updatedAt).toLocaleString())}` : ''}. ${fresh}</p>
            ${here ? '' : `<div class="row"><button type="button" class="ghost" data-exp-try="${escapeHtml(b.branch)}">Try it</button></div>`}
          </div>`;
        })
        .join('');
}

$('exp-refresh')?.addEventListener('click', () => loadExperimental(true).catch(() => {}));

/** Rebuild the panel from a branch, with the same overlay as Update panel. */
async function switchPanelTo(ref) {
    const repo = 'KaspaSilver/Kaspa-Quick-Start';
    const baseAt = await api('/api/system').then((s) => s.lastUpdate?.at ?? null).catch(() => null);
    await api('/api/system/panel-update', { method: 'POST', body: { repo, ref } });
    showPanelUpdateOverlay(repo, ref, baseAt);
}

$('exp-list')?.addEventListener('click', async (ev) => {
    const ref = ev.target.closest('[data-exp-try]')?.dataset.expTry;
    if (!ref) return;
    const b = expState?.branches.find((x) => x.branch === ref);
    if (await panelUpdateBlockedByQueue()) return;
    const ok = await askConfirm(
        `Try "${b?.title ?? ref}"?\n\nThis rebuilds the panel from the branch ${ref}: the regular panel plus what is being tested. ` +
            'It is offline for a minute or two; the node and every app keep running. System > Experimental brings you back to main.',
    );
    if (!ok) return;
    try {
        await switchPanelTo(ref);
    } catch (e) {
        await askConfirm(`Could not start the update: ${e.message}`);
    }
});

$('exp-leave-btn')?.addEventListener('click', async () => {
    const r = expState;
    if (!r) return;
    const remove = !$('exp-leave-remove-row').hidden && $('exp-leave-remove').checked;
    const keepData = $('exp-leave-keep').checked;
    const apps = remove ? r.apps.filter((a) => a.installed) : [];
    const ok = await askConfirm(
        `Go back to main?${apps.length ? `\n\nFirst uninstall: ${apps.map((a) => a.label).join(', ')}${keepData ? ' (keeping their data)' : ''}.` : ''}\n\n` +
            'Then the panel rebuilds from main. It is offline for a minute or two; the node and every app keep running.',
    );
    if (!ok) return;
    if (await panelUpdateBlockedByQueue()) return;
    for (const a of apps) {
        // Before going back to main, whose panel cannot run it. If one did not happen (it
        // failed, or was taken out of the queue), stop here rather than leave main a panel
        // that cannot manage it (KQS-032).
        const job = await queueAction({
            title: `Uninstalling ${a.label}`,
            noCancel: true,
            request: (headers) => api(`/api/services/${a.key}/uninstall`, { method: 'POST', body: { keepData, confirm: a.key }, headers }),
        });
        if (!job?.ok) {
            await askConfirm(
                `Still on this branch\n\n${a.label} was not uninstalled (${job?.status === 'cancelled' ? 'it was taken out of the queue' : job?.error || 'it failed'}), and main's panel cannot manage it, so the panel was not switched. See System, Update Queue for its log, then try again.`,
            );
            return;
        }
    }
    try {
        await switchPanelTo('main');
    } catch (e) {
        await askConfirm(`Could not start the update: ${e.message}`);
    }
});

// ----------------------------------------------------------------- NFC Card ---

/**
 * Loads the KaChat-NFC applet onto a Java Card (github.com/KaspaSilver/KaChat-NFC, whose
 * docs/HELPER-API.md is the contract). The card work is done by the `kachat-nfc` helper:
 *
 *   'local'   the helper on the computer this browser is on, called directly at 127.0.0.1:18421.
 *             Tried first, every poll. Nothing passes through the panel's server.
 *   'server'  on a Linux server, the helper in a container there, through /api/kachat-nfc.
 *             Only once the user has chosen it (it needs the reader plugged into the server).
 *
 * Rules: a load or secure only ever starts from a click and is never retried by itself; an admin
 * key is shown once and never stored, logged or kept in this page longer than it is on screen.
 */
const NFC_LOCAL = 'http://127.0.0.1:18421';
const NFC_RELEASES = 'https://github.com/KaspaSilver/KaChat-NFC/releases/latest/download';
const NFC_SERVER_KEY = 'kqs.nfcServerReader';
const nfc = {
    timer: null,
    via: null, // 'local' | 'server' | null
    info: null, // GET /api/kachat-nfc
    status: null, // the helper's last /v1/status
    reader: '', // the reader picked when several hold a card
    busy: false, // a load or secure is running: the poll leaves the card alone
    starting: false,
    autoStarted: false, // the server helper is started by itself at most once per visit
    skippedSecure: false,
    lastHtml: '',
};

const nfcIsLoopback = () => ['localhost', '127.0.0.1', '[::1]', '::1'].includes(location.hostname);

function nfcOs() {
    const p = String(navigator.userAgentData?.platform || navigator.platform || '').toLowerCase();
    if (p.includes('win')) return 'windows';
    if (p.includes('mac')) return 'mac';
    return 'linux';
}

function nfcCommands() {
    const origin = nfcIsLoopback() ? '' : location.origin;
    return {
        mac: origin
            ? `curl -fsSL ${NFC_RELEASES}/install-helper.sh | KACHAT_NFC_ORIGIN="${origin}" sh`
            : `curl -fsSL ${NFC_RELEASES}/install-helper.sh | sh`,
        windows: origin
            ? `$env:KACHAT_NFC_ORIGIN = "${origin}"; irm ${NFC_RELEASES}/install-helper.ps1 | iex`
            : `irm ${NFC_RELEASES}/install-helper.ps1 | iex`,
        macRemove: `curl -fsSL ${NFC_RELEASES}/uninstall-helper.sh | sh`,
        windowsRemove: `irm ${NFC_RELEASES}/uninstall-helper.ps1 | iex`,
    };
}

let nfcServerChosen = false;
try {
    nfcServerChosen = localStorage.getItem(NFC_SERVER_KEY) === '1';
} catch {
    /* storage blocked: the choice lasts for this page only */
}
function nfcRememberServer(on) {
    nfcServerChosen = on;
    try {
        if (on) localStorage.setItem(NFC_SERVER_KEY, '1');
        else localStorage.removeItem(NFC_SERVER_KEY);
    } catch {
        /* nothing to remember it in */
    }
}

/** One helper call, on whichever path is in use. Never throws: a failure comes back as an error. */
async function nfcCall(method, path, body, via = nfc.via) {
    const url = via === 'local' ? `${NFC_LOCAL}${path}` : `/api/kachat-nfc${path}`;
    try {
        const res = await fetch(url, {
            method,
            headers: body ? { 'Content-Type': 'application/json' } : {},
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(method === 'GET' ? (via === 'local' ? 1500 : 8000) : 200_000),
            cache: 'no-store',
            ...(via === 'local' ? { credentials: 'omit' } : {}),
        });
        let data = {};
        try {
            data = await res.json();
        } catch {
            /* empty */
        }
        return { ok: res.ok, status: res.status, data };
    } catch {
        return { ok: false, status: 0, data: { error: { code: 'helper_down', message: 'The helper stopped answering.' } } };
    }
}

function setNfcPolling(active) {
    clearInterval(nfc.timer);
    nfc.timer = null;
    if (!active) return;
    nfc.autoStarted = false;
    loadNfcInfo().catch(() => {});
    nfcPoll();
    nfc.timer = setInterval(nfcPoll, 2000);
}
// A hidden page stops asking; coming back starts again if the tab is still NFC Card.
document.addEventListener('visibilitychange', () => {
    const onTab = $('tab-nfc')?.classList.contains('active');
    if (document.hidden) setNfcPolling(false);
    else if (onTab && !nfc.timer) setNfcPolling(true);
});

async function loadNfcInfo({ force = false } = {}) {
    nfc.info = await api(`/api/kachat-nfc${force ? '?force=1' : ''}`);
    $('nfc-server-remove-card').hidden = nfc.info.host !== 'linux' || !nfc.info.server.image;
    renderNfcUpdates();
}

let nfcPolling = false;
async function nfcPoll() {
    if (nfc.busy || nfcPolling) return;
    nfcPolling = true;
    try {
        // The helper on this computer wins whenever it answers.
        const local = await nfcCall('GET', '/v1/status', null, 'local');
        if (local.ok) {
            nfc.via = 'local';
            return renderNfc(local.data);
        }
        if (nfc.info?.host === 'linux' && nfcServerChosen) {
            const server = await nfcCall('GET', '/v1/status', null, 'server');
            if (server.ok) {
                nfc.via = 'server';
                return renderNfc(server.data);
            }
            nfc.via = null;
            if (nfc.starting) return renderNfcWaiting('Starting the helper on this server...');
            if (!nfc.autoStarted) {
                nfc.autoStarted = true;
                startNfcServer();
                return renderNfcWaiting('Starting the helper on this server...');
            }
            return renderNfcWaiting('The helper on this server isn\'t answering yet. If this lasts, press Restart the helper.');
        }
        nfc.via = null;
        renderNfcSetup();
    } finally {
        nfcPolling = false;
    }
}

async function startNfcServer() {
    nfc.starting = true;
    const job = await queueAction({
        title: 'Start the NFC helper',
        request: (headers) => api('/api/kachat-nfc/server/start', { method: 'POST', headers }),
    });
    nfc.starting = false;
    loadNfcInfo().catch(() => {});
    if (!job.ok) {
        // Not again by itself: the person chooses to try once more.
        nfcRememberServer(false);
        toast('The NFC helper did not start on this server. See the Update Queue for why.', 'bad');
    }
}

function nfcTag(text, cls) {
    const tag = $('nfc-state');
    tag.textContent = text;
    tag.className = `tag ${cls || ''}`.trim();
}

function setNfcNow(title, html) {
    $('nfc-now-title').textContent = title;
    // Redrawn every 2 seconds; only touched when something changed, so a button under the
    // pointer is not replaced mid-click.
    if (html !== nfc.lastHtml) {
        $('nfc-now').innerHTML = html;
        nfc.lastHtml = html;
    }
}

function renderNfcWaiting(text) {
    nfc.status = null;
    $('nfc-setup-step').hidden = true;
    $('nfc-server-step').hidden = nfc.info?.host !== 'linux';
    syncNfcServerButtons();
    $('nfc-via').hidden = true;
    nfcTag('starting', 'warn');
    setNfcNow('Getting ready', `<p class="muted">${escapeHtml(text)}</p>`);
    renderNfcUpdates();
}

function syncNfcServerButtons() {
    $('nfc-server-use').hidden = nfcServerChosen;
    $('nfc-server-restart').hidden = !nfcServerChosen;
    $('nfc-server-leave').hidden = !nfcServerChosen;
}

/** No helper answered: the setup step for this computer, and the server path where there is one. */
function renderNfcSetup() {
    const os = nfcOs();
    const cmd = nfcCommands();
    const linuxServer = nfc.info?.host === 'linux';
    nfc.status = null;
    $('nfc-via').hidden = true;
    nfcTag('no helper', 'off');
    setNfcNow('No helper found', '<p class="muted">This page needs the NFC helper to reach a card reader.</p>');

    $('nfc-setup-step').hidden = false;
    if (os === 'linux') {
        // The helper's installer is for macOS and Windows. A Linux computer uses the server path.
        $('nfc-setup-title').textContent = 'The helper is for Mac and Windows computers';
        $('nfc-setup-lead').hidden = true;
        $('nfc-install-cmd').textContent = cmd.mac;
        $('nfc-install-cmd').closest('.nfc-command').hidden = true;
        $('nfc-other-os').textContent = linuxServer
            ? 'The helper installs on macOS and Windows. On a Linux computer, plug the reader into the machine running Kaspa Quick Start and use it from there (below).'
            : 'The helper installs on macOS and Windows. Open this page on one of those, with the reader plugged into it.';
        $('nfc-origin-note').hidden = true;
        $('nfc-safari-note').hidden = true;
        $('nfc-moves-on').hidden = true;
    } else {
        $('nfc-setup-title').textContent = 'Install the NFC helper on this computer';
        $('nfc-setup-lead').hidden = false;
        $('nfc-install-cmd').closest('.nfc-command').hidden = false;
        $('nfc-moves-on').hidden = false;
        $('nfc-shell-name').textContent = os === 'windows' ? 'PowerShell' : 'Terminal';
        $('nfc-install-cmd').textContent = os === 'windows' ? cmd.windows : cmd.mac;
        $('nfc-other-os').innerHTML =
            os === 'windows'
                ? `On a Mac, run this in Terminal instead: <code>${escapeHtml(cmd.mac)}</code>`
                : `On Windows, run this in PowerShell instead: <code>${escapeHtml(cmd.windows)}</code>`;
        const origin = !nfcIsLoopback();
        $('nfc-origin-note').hidden = !origin;
        if (origin) {
            $('nfc-origin-note').textContent =
                `The command includes this panel's address (${location.origin}), because the helper only answers pages it was told about.`;
        }
        const safari = /safari/i.test(navigator.userAgent) && !/chrome|chromium|edg|crios|fxios/i.test(navigator.userAgent);
        $('nfc-safari-note').hidden = !(safari && location.protocol === 'https:');
    }

    $('nfc-server-step').hidden = !linuxServer;
    syncNfcServerButtons();
    renderNfcUpdates();
}

const nfcBytes = (n) => (Number(n) > 0 ? `${Math.round(Number(n) / 1024)} KB free` : '');

/** The helper answered: say what is in the reader, in plain words. */
function renderNfc(st) {
    nfc.status = st;
    $('nfc-setup-step').hidden = true;
    // The server choice stays visible while it is the path in use, for Restart and Stop.
    $('nfc-server-step').hidden = !(nfc.via === 'server');
    syncNfcServerButtons();
    $('nfc-via').hidden = false;
    $('nfc-via').textContent = nfc.via === 'server' ? 'reader on this server' : 'reader on this computer';
    renderNfcUpdates();

    const readers = Array.isArray(st.readers) ? st.readers : [];
    if (!readers.length) {
        nfcTag('no reader', 'off');
        return setNfcNow('Plug in your card reader', '<p class="muted">Plug in your card reader. The tested reader is listed under What you need, below.</p>');
    }
    const withCard = readers.filter((r) => r.card);
    if (!withCard.length) {
        nfcTag('no card', 'off');
        return setNfcNow('Insert your card', '<p class="muted">Insert your card, chip side up and chip first.</p>');
    }

    // Several cards in: the person picks one, and its name goes with every call.
    if (!withCard.some((r) => r.name === nfc.reader)) nfc.reader = withCard[0].name;
    const picker =
        withCard.length > 1
            ? `<label class="inline">Card in <select id="nfc-reader">${withCard
                  .map((r) => `<option${r.name === nfc.reader ? ' selected' : ''}>${escapeHtml(r.name)}</option>`)
                  .join('')}</select></label>`
            : '';
    const reader = withCard.find((r) => r.name === nfc.reader);
    const card = reader.card;
    const facts = [card.chip, nfcBytes(card.freeMemoryBytes)].filter(Boolean).map(escapeHtml).join(' · ');
    const factsLine = `<p class="hint">${escapeHtml(reader.name)}${facts ? ` · ${facts}` : ''}</p>`;

    if (card.state === 'unreadable') {
        nfcTag('unreadable', 'off');
        return setNfcNow('This card can\'t be read', `${picker}<p class="muted">This card can't be read. Check it's inserted the right way.</p>${factsLine}`);
    }
    if (!card.supported) {
        nfcTag('untested card', 'off');
        return setNfcNow(
            'This card can\'t be loaded',
            `${picker}<p class="muted">KaChat-NFC has only been tested on J3R180 cards, so this one can't be loaded.</p>${factsLine}`,
        );
    }
    if (card.state === 'blank') {
        nfcTag('blank card', 'warn');
        return setNfcNow(
            'Ready to load',
            `${picker}<p class="muted">This card doesn't have the KaChat-NFC software yet. Loading writes it and checks it answers.
             Anything else already on the card is left alone.</p>${factsLine}
             <div class="row"><button type="button" class="primary" data-nfc-load>Load</button></div>`,
        );
    }

    // Loaded.
    const applet = card.applet || {};
    const version = card.appletVersion || applet.version || '';
    const newer =
        st.appletVersion && version && st.appletVersion !== version
            ? `<p class="verdict">A newer version of the card software is available. Loading it erases this card's backup, so have your seed phrase ready first.</p>`
            : '';
    const loadedFacts = `<p class="hint">${escapeHtml(reader.name)} · KaChat-NFC ${escapeHtml(version || '?')}${
        applet.hasBackup ? ' · holds a backup' : ''
    }${facts ? ` · ${facts}` : ''}</p>`;

    if (applet.pinBlocked) {
        nfcTag('PIN blocked', 'off');
        return setNfcNow(
            'PIN blocked',
            `${picker}<p class="verdict bad">This card's PIN is blocked after too many wrong tries. Any backup on it can no longer be read.</p>
             <p class="muted">Loading the software again is the only way to use this card again. It erases the card.</p>${loadedFacts}
             <div class="row"><button type="button" class="ghost" data-nfc-load>Load again</button></div>`,
        );
    }
    if (!card.adminKeysChanged) {
        nfcTag('loaded', 'warn');
        const lead = nfc.skippedSecure
            ? '<p class="verdict bad">This card is still on its public admin keys, which anyone could use to replace its software.</p>'
            : `<p class="muted">Loaded. One step left: <strong>secure this card</strong>. Its admin keys are the public ones it
               shipped with, which anyone could use to replace the card's software. Securing replaces them with a new random
               key, shown to you once to save.</p>`;
        return setNfcNow(
            'Loaded, not secured yet',
            `${picker}${lead}${loadedFacts}${newer}
             <div class="row"><button type="button" class="primary" data-nfc-secure>Secure this card</button>${
                 nfc.skippedSecure ? '' : '<button type="button" class="ghost" data-nfc-skip>Skip for now</button>'
             }</div>`,
        );
    }
    nfcTag('ready', 'ok');
    setNfcNow(
        'Ready',
        `${picker}<p class="verdict ok">Ready. Open K and back up by tapping this card. The account you back up needs a BIP39 passphrase.</p>${loadedFacts}${newer}`,
    );
}

function nfcResult(text, bad = false) {
    const el = $('nfc-result');
    el.hidden = !text;
    el.textContent = text || '';
    el.className = `verdict${bad ? ' bad' : ''}`;
}

/**
 * Asks for the admin key saved when this card was secured, and runs `what` again with it. A yes
 * to erasing, given before the key was asked for, goes with it rather than being asked twice.
 */
function nfcAskKey(what, message, { confirmErase = false, reset = false } = {}) {
    const box = $('nfc-ask');
    box.hidden = false;
    box.innerHTML = `
      <p class="muted">${escapeHtml(message || 'This card\'s admin key was changed.')} Paste the admin key you saved when it was secured.</p>
      <div class="row">
        <input type="password" id="nfc-ask-key" size="36" maxlength="32" autocomplete="off" spellcheck="false" placeholder="32 hex characters">
        <button type="button" class="primary" id="nfc-ask-go">${what === 'load' ? (reset ? 'Reset' : 'Load') : 'Secure'} with this key</button>
        <button type="button" class="ghost" id="nfc-ask-cancel">Cancel</button>
      </div>`;
    $('nfc-ask-key').focus();
    $('nfc-ask-cancel').addEventListener('click', nfcClearAsk);
    $('nfc-ask-go').addEventListener('click', () => {
        const key = $('nfc-ask-key').value.trim();
        if (!/^[0-9a-fA-F]{32}$/.test(key)) return toast('The admin key is 32 hex characters.', 'bad');
        nfcClearAsk();
        if (what === 'load') nfcLoad({ adminKey: key, confirmErase, reset });
        else nfcSecure({ adminKey: key, asked: true });
    });
}
function nfcClearAsk() {
    $('nfc-ask').innerHTML = '';
    $('nfc-ask').hidden = true;
}

function nfcSetBusy(on, text) {
    nfc.busy = on;
    for (const b of document.querySelectorAll('#nfc-now button, #nfc-now select')) b.disabled = on;
    if (on) nfcResult(text);
    renderNfcUpdates();
}

async function nfcLoad({ confirmErase = false, adminKey = '', reset = false } = {}) {
    if (nfc.busy || !nfc.via) return;
    nfcClearAsk();
    nfcSetBusy(
        true,
        `${reset ? 'Resetting the card and loading' : 'Loading'} the KaChat-NFC software. This takes about 20 seconds. Don't remove the card.`,
    );
    const body = { reader: nfc.reader, confirmErase, ...(adminKey ? { adminKey } : {}) };
    const r = await nfcCall('POST', '/v1/card/load', body);
    nfcSetBusy(false);
    nfc.lastHtml = '';
    if (r.ok) {
        nfc.skippedSecure = false;
        nfcResult(
            reset
                ? `Reset. KaChat-NFC ${r.data.appletVersion || ''} is loaded fresh, with no backup and no PIN. KaChat sets a new PIN when you back up.`.replace('  ', ' ')
                : `Loaded KaChat-NFC ${r.data.appletVersion || ''} and confirmed it answers.`.replace('  ', ' '),
        );
        return nfcPoll();
    }
    const err = r.data?.error || {};
    nfcResult('');
    switch (err.code) {
        case 'would_erase':
            // Only ever sent with confirmErase after the person says yes here.
            if (
                await askConfirm(
                    reset
                        ? `Reset this card?\n\nIts backup and PIN are erased for good, and the card software is loaded fresh. Have your seed phrase and passphrase on paper first.\n\n${err.message || ''}`.trim()
                        : err.message || 'Loading again erases this card\'s PIN and backup.',
                )
            ) {
                return nfcLoad({ confirmErase: true, adminKey, reset });
            }
            return;
        case 'wrong_admin_key':
        case 'login_refused':
            return nfcAskKey('load', err.message, { confirmErase, reset });
        case 'card_removed':
            return nfcResult('The card was removed while it was loading. Put it back and press Load again.', true);
        default:
            return nfcResult(err.message || 'The card could not be loaded.', true);
    }
}

async function nfcSecure({ adminKey = '', asked = false } = {}) {
    if (nfc.busy || !nfc.via) return;
    nfcClearAsk();
    if (
        !asked &&
        !(await askConfirm(
            'Secure this card?\n\nIts admin keys are the public ones it shipped with, which anyone could use to replace the card\'s software. This replaces them with a new random key.\n\nYou\'ll be shown the new key once. Without it the card keeps working, but its software can never be updated or replaced.',
        ))
    ) {
        return;
    }
    nfcSetBusy(true, 'Securing the card. Don\'t remove it.');
    const r = await nfcCall('POST', '/v1/card/secure', { reader: nfc.reader, ...(adminKey ? { adminKey } : {}) });
    nfcSetBusy(false);
    nfc.lastHtml = '';
    nfcResult('');
    if (r.ok && r.data?.adminKey) return nfcShowKey(r.data.adminKey);
    const err = r.data?.error || {};
    if (err.code === 'secure_uncertain' && err.adminKey) return nfcShowKey(err.adminKey, err.message);
    if (err.code === 'wrong_admin_key' || err.code === 'login_refused') return nfcAskKey('secure', err.message);
    if (err.code === 'card_removed') return nfcResult('The card was removed. Put it back and check what it says before trying again.', true);
    nfcResult(err.message || 'The card could not be secured.', true);
}

/** The new admin key, on screen once. Done clears it from the page. */
function nfcShowKey(key, message) {
    $('nfc-key').textContent = key;
    $('nfc-key-message').hidden = !message;
    $('nfc-key-message').textContent = message || '';
    $('nfc-key-saved').checked = false;
    $('nfc-key-done').disabled = true;
    $('nfc-key-card').hidden = false;
    $('nfc-key-card').scrollIntoView({ block: 'center' });
    nfcPoll();
}

$('nfc-key-saved').addEventListener('change', (e) => ($('nfc-key-done').disabled = !e.target.checked));
$('nfc-key-done').addEventListener('click', () => {
    $('nfc-key').textContent = '';
    $('nfc-key-card').hidden = true;
});
$('nfc-key-copy').addEventListener('click', async () => {
    toast((await copyText($('nfc-key').textContent)) ? 'Copied. Store it somewhere safe.' : 'Copy failed. Select it and copy by hand.');
});

$('nfc-now').addEventListener('click', (event) => {
    if (event.target.closest('[data-nfc-load]')) nfcLoad();
    else if (event.target.closest('[data-nfc-secure]')) nfcSecure();
    else if (event.target.closest('[data-nfc-skip]')) {
        nfc.skippedSecure = true;
        nfc.lastHtml = '';
        if (nfc.status) renderNfc(nfc.status);
    }
});
$('nfc-now').addEventListener('change', (event) => {
    if (event.target.id !== 'nfc-reader') return;
    nfc.reader = event.target.value;
    nfc.lastHtml = '';
    nfcResult('');
    if (nfc.status) renderNfc(nfc.status);
});

for (const [button, source] of [
    ['nfc-install-copy', 'nfc-install-cmd'],
    ['nfc-update-copy', 'nfc-update-cmd'],
    ['nfc-uninstall-copy', 'nfc-uninstall-cmd'],
]) {
    $(button).addEventListener('click', async () => {
        toast((await copyText($(source).textContent)) ? 'Copied.' : 'Copy failed. Select it and copy by hand.');
    });
}

$('nfc-server-use').addEventListener('click', () => {
    nfcRememberServer(true);
    nfc.autoStarted = false;
    syncNfcServerButtons();
    nfcPoll();
});
$('nfc-server-restart').addEventListener('click', () => {
    if (nfc.busy || nfc.starting) return;
    nfc.via = null;
    startNfcServer();
});
$('nfc-server-leave').addEventListener('click', async () => {
    if (nfc.busy) return toast('A card is being written right now. Wait for it to finish.');
    nfcRememberServer(false);
    nfc.via = null;
    await api('/api/kachat-nfc/server/stop', { method: 'POST' }).catch(() => {});
    nfc.lastHtml = '';
    nfcPoll();
});
$('nfc-server-remove').addEventListener('click', async () => {
    if (nfc.busy) return toast('A card is being written right now. Wait for it to finish.');
    if (!(await askConfirm('Remove the NFC helper from this server?\n\nIts image is deleted and built again next time. No card is changed.'))) return;
    nfcRememberServer(false);
    await queueAction({
        title: 'Remove the NFC helper',
        request: (headers) => api('/api/kachat-nfc/server/remove', { method: 'POST', headers }),
    });
    loadNfcInfo().catch(() => {});
});

// --- updates, helper and uninstall ---

const nfcVer = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });

/** The card in the picked reader, or null. */
function nfcCard() {
    const readers = Array.isArray(nfc.status?.readers) ? nfc.status.readers : [];
    return readers.find((r) => r.card && r.name === nfc.reader)?.card || readers.find((r) => r.card)?.card || null;
}
const nfcCardVersion = (card) => (card?.state === 'loaded' ? card.appletVersion || card.applet?.version || '' : '');

function renderNfcUpdates() {
    renderNfcCardSoftware();
    renderNfcHelper();
    renderNfcReset();
    const os = nfcOs();
    const cmd = nfcCommands();
    $('nfc-uninstall-cmd').textContent = os === 'windows' ? cmd.windowsRemove : cmd.macRemove;
    $('nfc-uninstall-other').innerHTML =
        os === 'windows'
            ? `On a Mac: <code>${escapeHtml(cmd.macRemove)}</code>`
            : `On Windows (PowerShell): <code>${escapeHtml(cmd.windowsRemove)}</code>`;
}

/** Updates: the card software on the card against KaChat-NFC's main branch. */
function renderNfcCardSoftware() {
    const gh = nfc.info?.github;
    const main = gh?.main;
    const release = gh?.release;
    const card = nfcCard();
    const cardV = nfcCardVersion(card);
    const helperV = nfc.status?.appletVersion || '';
    $('nfc-card-has').textContent = cardV
        ? `KaChat-NFC ${cardV}`
        : !nfc.via
          ? 'unknown (the helper isn\'t answering)'
          : !card
            ? 'no card in the reader'
            : card.state === 'blank'
              ? 'no KaChat-NFC software yet'
              : 'unknown (the card can\'t be read)';
    $('nfc-helper-applet').textContent = helperV ? `KaChat-NFC ${helperV}` : '-';
    $('nfc-release-applet').textContent = release?.appletVersion ? `KaChat-NFC ${release.appletVersion} (${release.tag})` : release?.tag || '-';
    $('nfc-main-applet').textContent = main?.appletVersion ? `KaChat-NFC ${main.appletVersion} (${main.shortSha})` : '-';

    const status = $('nfc-card-update-status');
    if (!nfc.info) return setUpdateStatus(status, 'info', 'Checking GitHub...');
    if (gh?.error || !main?.appletVersion) return setUpdateStatus(status, 'error', `Could not check GitHub: ${gh?.error || 'no answer'}`);
    const mainV = main.appletVersion;
    if (!cardV) {
        return setUpdateStatus(
            status,
            'info',
            `Main has card software ${mainV}. ${nfc.via ? 'Insert a card with KaChat-NFC on it to compare.' : 'Start the helper on Setup and insert a card to compare.'}`,
        );
    }
    if (nfcVer(cardV, mainV) >= 0) return setUpdateStatus(status, 'current', `Up to date with main: this card has card software ${cardV}.`);
    if (helperV && nfcVer(helperV, mainV) >= 0) {
        return setUpdateStatus(
            status,
            'available',
            `Card software ${mainV} is out (this card has ${cardV}). Loading it erases this card's backup, so have your seed phrase ready first, then use Reset this card on Setup.`,
        );
    }
    if (release?.appletVersion && nfcVer(release.appletVersion, mainV) >= 0) {
        return setUpdateStatus(
            status,
            'available',
            `Card software ${mainV} is out in ${release.tag} (this card has ${cardV}). Update the helper first (Helper tab), then use Reset this card on Setup. Loading it erases this card's backup.`,
        );
    }
    setUpdateStatus(status, 'info', `Main has card software ${mainV}, newer than this card's ${cardV}, but it isn't in a release yet. It can be loaded once KaChat-NFC publishes one.`);
}

/** Helper: the helper answering now, and the one on this server, against the latest release. */
function renderNfcHelper() {
    const os = nfcOs();
    const cmd = nfcCommands();
    const gh = nfc.info?.github;
    const have = nfc.status?.helperVersion || '';
    const latest = nfc.info?.latest?.tag || '';
    const ahead = gh?.main?.aheadOfRelease;
    $('nfc-have').textContent = have
        ? `${have} (${nfc.via === 'server' ? 'on this server' : 'on this computer'})`
        : 'not found (the helper isn\'t answering)';
    $('nfc-latest').textContent = latest || (nfc.info?.latest?.error ? `unknown: ${nfc.info.latest.error}` : '-');
    $('nfc-main-line').textContent = gh?.main
        ? `${gh.main.shortSha}, ${gh.main.message}${
              ahead ? ` (${ahead} commit${ahead === 1 ? '' : 's'} not in a release yet)` : ahead === 0 ? ' (all released)' : ''
          }`
        : '-';

    const unreleased = ahead ? ` Main has ${ahead} newer commit${ahead === 1 ? '' : 's'} that aren't released yet; the helper gets them with KaChat-NFC's next release.` : '';
    const status = $('nfc-update-status');
    const how = $('nfc-update-how');
    how.hidden = true;
    if (!have || !latest) {
        setUpdateStatus(status, 'info', have ? 'Could not look up the latest release.' : 'Open Setup with the helper running to see its version.');
    } else if (nfcVer(have, latest) >= 0) {
        setUpdateStatus(status, 'current', `Up to date: ${have}.${unreleased}`);
    } else if (nfc.via === 'server') {
        setUpdateStatus(status, 'available', `${latest} is out (this server runs ${have}). Use Update the server helper, below.`);
    } else {
        setUpdateStatus(status, 'available', `${latest} is out (you have ${have}).`);
        how.hidden = os === 'linux';
        $('nfc-update-cmd').textContent = os === 'windows' ? cmd.windows : cmd.mac;
    }

    const server = nfc.info?.server;
    $('nfc-server-helper-card').hidden = nfc.info?.host !== 'linux';
    if (nfc.info?.host !== 'linux') return;
    $('nfc-server-built').textContent = server?.built || 'not built yet';
    $('nfc-server-running').textContent = server?.running ? server.runningTag || 'yes' : 'no';
    const serverStatus = $('nfc-server-update-status');
    const update = $('nfc-server-update');
    update.hidden = true;
    if (!server?.built) {
        serverStatus.hidden = true;
    } else if (!latest) {
        setUpdateStatus(serverStatus, 'info', 'Could not look up the latest release.');
    } else if (nfcVer(server.built, latest) >= 0) {
        setUpdateStatus(serverStatus, 'current', `Up to date: ${server.built}.`);
    } else {
        setUpdateStatus(serverStatus, 'available', `${latest} is out (built here: ${server.built}).`);
        update.hidden = false;
    }
    update.disabled = nfc.busy || nfc.starting;
}

/** Reset shows on Setup only while a card that holds KaChat-NFC is in, through a helper that answers. */
function renderNfcReset() {
    const card = nfcCard();
    $('nfc-reset-card').hidden = !nfc.via || !card?.supported || card.state !== 'loaded';
    const note = !nfc.via
        ? 'Start the helper on Setup first.'
        : !card
          ? 'Insert the card to reset.'
          : !card.supported
            ? 'KaChat-NFC has only been tested on J3R180 cards, so this one can\'t be reset here.'
            : card.state === 'blank'
              ? 'This card has no KaChat-NFC software, so there is nothing to reset. Load it on Setup.'
              : card.state !== 'loaded'
                ? 'This card can\'t be read. Check it\'s inserted the right way.'
                : `Resetting loads KaChat-NFC ${nfc.status?.appletVersion || ''} from your helper.`.replace('  ', ' ');
    $('nfc-reset-note').textContent = note;
    $('nfc-reset').disabled = nfc.busy || !nfc.via || !card?.supported || card.state !== 'loaded';
}

async function nfcCheckUpdates(button) {
    button.disabled = true;
    try {
        await loadNfcInfo({ force: true });
    } catch (e) {
        toast(e.message, 'bad');
    } finally {
        button.disabled = false;
    }
}
$('nfc-check').addEventListener('click', () => nfcCheckUpdates($('nfc-check')));
$('nfc-helper-check').addEventListener('click', () => nfcCheckUpdates($('nfc-helper-check')));

$('nfc-server-update').addEventListener('click', () => {
    if (nfc.busy || nfc.starting) return;
    $('nfc-server-update').disabled = true;
    if (nfc.via === 'server') nfc.via = null;
    startNfcServer();
});

$('nfc-reset').addEventListener('click', () => {
    if ($('nfc-reset').disabled) return;
    // The progress, any admin key prompt and the result show above, with the card.
    $('nfc-card-now').scrollIntoView({ block: 'center' });
    nfcLoad({ reset: true });
});
