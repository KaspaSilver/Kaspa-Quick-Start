import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { COMPOSE_FILE, CONF_DIR } from './paths.js';
import { readJson, writeJson, updateEnvFile, readEnvFile, NETWORKS, imageTagFor, writeFileAtomic } from './store.js';

export { imageTagFor };
import { docker } from './dockerctl.js';
import { ALLOWED_PATHS as NEXTCLOUD_ALLOWED_PATHS, BROWSER_CORS as NEXTCLOUD_BROWSER_CORS, upgrading as nextcloudUpgrading } from './nextcloud.js';
import { github } from './github.js';

/**
 * The optional applications that ride along with the node: the K-Digital-Freedom-Indexer,
 * the KaChat desktop client and K Nextcloud. All are upstream projects of ours,
 * all live behind a compose profile so they do not exist until switched on, and
 * all track a git ref the panel can move forward.
 */

export const APPS_STATE_FILE = path.join(CONF_DIR, 'apps.json');
export const APPS_PORTS_OVERRIDE = path.join(CONF_DIR, 'apps-ports.yml');

export const APPS = {
    kachat: {
        label: 'K-Digital-Freedom-Indexer',
        repo: 'KaspaSilver/K-Digital-Freedom-Indexer',
        profile: 'kachat',
        services: ['kachat-db', 'kachat-app'],
        // Reads live chain data, so it is pointless before the node has synced.
        needsSyncedNode: true,
        container: 'kaspa-node-kachat',
        // Where nginx sends a domain pointed at this app. The hostname is the
        // one compose gives the container on the internal network, so this
        // works whether or not the port is published to the host.
        //
        // The indexer is two APIs on two ports and a client expects both under
        // one name: the Posts content API answers on 3080 and takes the root,
        // and the chat side -- handshakes, group traffic, push registration --
        // is a separate process on 8600. Upstream's INSTALL.md says to add
        // those as custom locations on the same proxy host, so the panel does
        // it rather than leaving it as homework.
        publish: {
            hostname: 'kachat-app',
            port: 3080,
            websocket: true,
            routes: [
                { location: '/handshakes', port: 8600 },
                { location: '/contextual-messages', port: 8600 },
                { location: '/payments', port: 8600 },
                { location: '/self-stash', port: 8600 },
                { location: '/group-messages', port: 8600 },
                { location: '/group-control', port: 8600 },
                { location: '/v1/push', port: 8600 },
                // The apps' indexer health check (iOS ping, Desktop "test indexer")
                // decodes the chat indexer's JSON /metrics; left on 3080 it got the
                // content API's Prometheus text and failed.
                { location: '/metrics', port: 8600 },
            ],
            // Not decoration. `/self-stash-gc-orphans` is a top-level
            // maintenance route that lives under the `/self-stash` prefix, so
            // proxying the chat routes would publish it by accident; nginx
            // takes the longest matching prefix, which is why a 404 here wins.
            // `/internal/push` is the injection point upstream is emphatic
            // about never exposing, and it is one prefix away from a route that
            // is exposed on purpose.
            // `/contextual-messages/import` is an unauthenticated bulk insert
            // that sits under the public `/contextual-messages` prefix; public,
            // anyone could write forged 1:1 rows into the store.
            // `/v1/push/stats` is the device census: the panel reads it internally for the Push
            // Service card, and from outside it is only a way to make the push registry busy
            // (kachat-audits IDX-025).
            deny: ['/self-stash-gc-orphans', '/internal/push', '/contextual-messages/import', '/v1/push/stats'],
            // The indexer is read cross-origin by browser clients: the web app
            // at kachat.app (and anyone self-hosting it on their own domain) is
            // a different origin from this API, so without these headers the
            // browser throws every response away with "No 'Access-Control-Allow
            // -Origin' header is present" -- even the ones that answered 200.
            // Native iOS/Android are not browsers, so they never hit this.
            //
            // Reflecting the request Origin is deliberate and safe here: these
            // are public reads, carrying no cookies or credentials, so it grants
            // a browser nothing it could not already get with curl. nginx.js
            // turns this into per-location headers + a preflight short-circuit.
            cors: {
                methods: 'GET, POST, OPTIONS',
                headers: 'Content-Type, Accept',
                maxAge: 86400,
            },
        },
        // Ports the container listens on, and whether publishing them is useful.
        ports: {
            api: { port: 3080, label: 'Posts REST API' },
            chat: { port: 8600, label: 'Chat indexer API' },
        },
        // The admin dashboard is never published: the panel proxies it instead,
        // which is also why upstream binds it to loopback.
        adminPort: 3081,
    },
    desktop: {
        label: 'K-Desktop',
        repo: 'KaspaSilver/KaChat-Desktop',
        profile: 'kachat-desktop',
        services: ['kachat-desktop'],
        // A browser client rather than an indexer: it talks to whichever node
        // and indexer it is pointed at, so there is nothing local to wait for.
        needsSyncedNode: false,
        container: 'kaspa-node-kachat-desktop',
        publish: { hostname: 'kachat-desktop', port: 5173, websocket: true },
        ports: {
            web: { port: 5173, label: 'K-Desktop', hostPort: 5173 },
        },
        adminPort: null,
    },
    bot: {
        label: 'KaChat Bot',
        repo: 'KaspaSilver/KaChat-Bot',
        profile: 'bot',
        services: ['kachat-bot'],
        // It subscribes to the node's UTXO changes, so it wants a node that is
        // up -- but not a synced one. A node still catching up simply has not
        // found the block yet.
        needsSyncedNode: false,
        container: 'kaspa-node-kachat-bot',
        // Nothing to publish: it dials out to the node and to the network, and
        // listens on nothing at all.
        publish: null,
        ports: {},
        adminPort: null,
    },
    nextcloud: {
        label: 'K Nextcloud',
        // Not a repository of ours. It is the official image with ffmpeg added
        // for video thumbnails, so what it tracks is a docker tag, and "is
        // there an update" is a question for the registry rather than GitHub.
        repo: null,
        image: 'nextcloud:stable',
        profile: 'nextcloud',
        services: ['nextcloud-db', 'nextcloud-redis', 'nextcloud'],
        // A file server: nothing to do with the chain, so never gated on it.
        needsSyncedNode: false,
        container: 'kaspa-node-nextcloud',
        publish: {
            hostname: 'nextcloud',
            port: 80,
            websocket: false,
            // Nextcloud is a file server: an upload is one request that runs to
            // whatever size the person is storing, so the proxy imposes no limit
            // of its own. Nextcloud's own settings decide.
            maxBodySize: '0',
            // Only what K uses answers on its name; nginx gives
            // everything else a 404, so its web login is not on the internet.
            onlyPaths: NEXTCLOUD_ALLOWED_PATHS,
            // KaChat Desktop's live site, straight from the browser.
            browserCors: NEXTCLOUD_BROWSER_CORS,
        },
        // No port on the machine: the apps reach it on its published name.
        ports: {},
        adminPort: null,
    },
};

/**
 * The testnet-10 indexer (lifecycle unit `kachat-testnet`) is not an app of its
 * own here -- it is the same image on the testnet profile -- but it gets its own
 * public hostname (KACHAT_NAMES_APP_CONTRACT.md §3): the same 3080/8600 route
 * split, private blocks and CORS as mainnet, aimed at the testnet container.
 */
export const KACHAT_TESTNET_PUBLISH = { ...APPS.kachat.publish, hostname: 'kachat-app-testnet' };

/**
 * The Usernames servers (names follower + names-only API, docs/KACHAT_NAMES_STANDALONE.md
 * in K-Digital-Freedom-Indexer). Published on a name of their own, or riding on the indexer's name: the
 * paths in NAMES_ROUTES are what the apps call for names, and the proxy sends them here
 * whenever this network has Usernames installed.
 */
export const KACHAT_NAMES_PUBLISH = { hostname: 'kachat-names', port: 3080, websocket: false };
export const KACHAT_NAMES_TESTNET_PUBLISH = { ...KACHAT_NAMES_PUBLISH, hostname: 'kachat-names-testnet' };
export const NAMES_ROUTES = ['/names', '/market', '/offers', '/profiles', '/identity'];

export const DEFAULT_APPS_CONFIG = {
    kachat: {
        enabled: false,
        // Push Service master switch, independent of `enabled` (the indexer itself). The indexer
        // runs either way; when this is off it accepts device registrations but sends no
        // notifications. Default off so operators who don't run the mobile apps are never bothered;
        // a one-time inference in validateAppsConfig flips it on for installs that already have push
        // credentials configured, so an existing push setup is not silently switched off.
        pushEnabled: false,
        ref: 'main',
        network: 'mainnet',
        // The raw chat port (8600) is never published (kachat-audits KQS-003): it
        // carries unauthenticated maintenance routes. Reach it via Proxy & domains.
        publish: { api: false },
        // Android push (Firebase). Only the non-secret project id lives here; the
        // service-account.json is written to conf/push/ by the Push Service panel.
        fcmProjectId: '',
        // Apple push (iOS). Non-secret identifiers only -- the .p8 key file lives
        // in conf/push/, written by the Push Service panel, never in this file.
        // Push is for K alone (com.kachat.app): the indexer decides which pushes each
        // device gets (K-Digital-Freedom-Indexer docs/K_ALL_IN_ONE_PUSH.md), so there is no list of
        // other apps to send to any more.
        apns: { enabled: false, teamId: '', keyId: '', topic: 'com.kachat.app', environment: 'production' },
        // Server-side translation of posts. Its engine is a container of its
        // own -- gigabytes of language models -- so this is only the setting;
        // whether the engine exists at all is the `translate` service.
        translate: {
            // Every language here is a model held in memory for as long as the
            // engine runs, so this list is a memory bill, not a preference.
            languages: 'en,es,pt,fr,de,ru,zh,ja,ko,ar,vi',
        },
    },
    desktop: {
        enabled: false,
        ref: 'main',
        // Useless unpublished: the whole point is opening it in a browser.
        publish: { web: true },
        hostPort: 5173,
    },
    bot: {
        enabled: false,
        ref: 'main',
        // Everything else it needs -- the addresses, the alias, the wallet key
        // -- is in conf/bot/bot.env, because one of them is a key and this file
        // is not the place for one.
        network: 'mainnet',
    },
    nextcloud: {
        enabled: false,
        ref: 'main',
    },
};

/**
 * Host ports the stack already publishes, so an app cannot be pointed at one
 * of them. Docker's own error for this arrives long after the button was
 * pressed and reads like an internal fault, which is no help at all when the
 * fix is simply to pick another number.
 */
export function reservedHostPorts() {
    const panel = Number(process.env.PORT || 8080);
    const ports = new Map([
        [panel, 'this control panel'],
        [5555, 'the stratum bridge'],
    ]);
    for (const [name, net] of Object.entries(NETWORKS)) {
        for (const key of ['p2p', 'grpc', 'borsh', 'json']) {
            ports.set(net[key], `the node on ${name}`);
        }
    }
    return ports;
}

/**
 * Every language set this panel has ever shipped as its default.
 *
 * A default that has been written to disk is indistinguishable from a choice,
 * and this file is saved whenever anything else on it changes -- so the first
 * unrelated save freezes the language list at whatever the default was that
 * day, and the indexer adding a language can never reach that install again.
 *
 * A saved list that is exactly one of these was nobody's decision, so it moves
 * forward with the default. Anything else is a real choice and is left alone,
 * including a list that merely resembles one.
 */
const SUPERSEDED_LANGUAGE_SETS = new Set([
    // Before the indexer added Vietnamese (K-Digital-Freedom-Indexer a3ef567).
    'en,es,pt,fr,de,ru,zh,ja,ko,ar',
]);

function upgradeLanguages(translate) {
    if (!SUPERSEDED_LANGUAGE_SETS.has(translate?.languages)) return translate;
    return { ...translate, languages: DEFAULT_APPS_CONFIG.kachat.translate.languages };
}

export function loadAppsConfig() {
    const stored = readJson(APPS_STATE_FILE, {});

    // Defaults are filled in per app, not just when the whole file is missing.
    // A file written before an app existed has no key for it, and returning
    // that as-is hands the panel a config with a hole in it: the page that
    // reads config.<app>.ref throws, stops before it populates the rest of the
    // form, and the next save posts those empty fields back as if they were
    // real. Adding an app has to be survivable by an install that predates it.
    const cfg = structuredClone(DEFAULT_APPS_CONFIG);
    for (const [name, defaults] of Object.entries(DEFAULT_APPS_CONFIG)) {
        const saved = stored[name] ?? {};
        cfg[name] = { ...defaults, ...saved };
        // publish is a nested object, so a shallow merge would drop any key the
        // saved copy happens not to carry.
        if (defaults.publish) cfg[name].publish = { ...defaults.publish, ...(saved.publish ?? {}) };
        // Same for translate, added later than the file most people have.
        if (defaults.translate) cfg[name].translate = { ...defaults.translate, ...(saved.translate ?? {}) };
        if (defaults.translate) cfg[name].translate = upgradeLanguages(cfg[name].translate);
        // apns is nested too, and newer than most saved files, so a shallow
        // merge would drop keys an older apps.json never wrote.
        if (defaults.apns) cfg[name].apns = { ...defaults.apns, ...(saved.apns ?? {}) };
    }

    // The Push Service switch (KQS-027): never set on this install means push stays as it was,
    // on wherever push was already configured (an FCM project or an Apple team), off otherwise.
    // The merge above would otherwise hand every caller the default `false`, and writeAppsEnv
    // then puts KACHAT_PUSH_ENABLED=false in .env, so the next indexer update turned push off.
    // A stored `false` with no `pushChoiceAt` was not chosen either (KQS-027, reopened): panels from
    // 2026-10-13 14:26 to 2026-10-14 15:37 ET persisted that default on any save. Only the switch
    // writes pushChoiceAt, so a choice made with it is kept.
    const sk = stored.kachat ?? {};
    if (sk.pushEnabled === undefined || (sk.pushEnabled === false && !sk.pushChoiceAt)) {
        cfg.kachat.pushEnabled = Boolean(cfg.kachat.fcmProjectId || cfg.kachat.apns?.teamId);
    }
    return cfg;
}

export const saveAppsConfig = (cfg) => writeJson(APPS_STATE_FILE, cfg);

// ------------------------------------------------------------- validation --

// Git ref names: no "..", which is also what the panel's "something else"
// placeholder contains, so a placeholder can never be saved as a branch.
const REF_RE = /^(?!.*\.\.)[A-Za-z0-9._\/-]{1,100}$/;

export function validateAppsConfig(input) {
    const errors = [];
    const cfg = structuredClone(DEFAULT_APPS_CONFIG);

    // --- KaChat ---
    const k = input.kachat ?? {};
    cfg.kachat.enabled = Boolean(k.enabled);
    // Push master switch. When the field has never been set (upgrading from before it existed),
    // infer it from whether push identifiers are already configured, so an existing push setup
    // stays on while a fresh install stays off.
    cfg.kachat.pushEnabled =
        k.pushEnabled !== undefined ? Boolean(k.pushEnabled) : Boolean(k.fcmProjectId || k.apns?.teamId);
    // When the Push Service switch itself last set pushEnabled (KQS-027): kept as is.
    if (Number(k.pushChoiceAt) > 0) cfg.kachat.pushChoiceAt = Number(k.pushChoiceAt);
    // The ref is interpolated into a compose build context (`repo.git#ref`), so
    // it has to stay inside the characters git refs are allowed to use.
    const kref = String(k.ref ?? 'main').trim();
    if (!REF_RE.test(kref)) errors.push('KaChat branch or tag contains invalid characters.');
    else cfg.kachat.ref = kref;

    cfg.kachat.network = ['mainnet', 'testnet-10'].includes(k.network) ? k.network : 'mainnet';
    cfg.kachat.publish = { api: Boolean(k.publish?.api) };

    const fcm = String(k.fcmProjectId ?? '').trim();
    if (fcm && !/^[a-z0-9-]{1,64}$/.test(fcm)) errors.push('FCM project id may only contain lowercase letters, digits and dashes.');
    cfg.kachat.fcmProjectId = fcm;

    // Apple push identifiers (non-secret). The .p8 key itself is uploaded to
    // conf/push/ separately and never travels through this config.
    const a = k.apns ?? {};
    const apns = { ...DEFAULT_APPS_CONFIG.kachat.apns };
    apns.enabled = Boolean(a.enabled);
    const teamId = String(a.teamId ?? '').trim().toUpperCase();
    if (teamId && !/^[A-Z0-9]{10}$/.test(teamId)) errors.push('APNs Team ID must be 10 letters or digits.');
    apns.teamId = teamId;
    const keyId = String(a.keyId ?? '').trim().toUpperCase();
    if (keyId && !/^[A-Z0-9]{10}$/.test(keyId)) errors.push('APNs Key ID must be 10 letters or digits.');
    apns.keyId = keyId;
    const topic = String(a.topic ?? 'com.kachat.app').trim();
    if (topic && !/^[A-Za-z0-9.-]{1,155}$/.test(topic)) errors.push('APNs topic (iOS bundle id) contains invalid characters.');
    apns.topic = topic || 'com.kachat.app';
    apns.environment = ['production', 'sandbox'].includes(a.environment) ? a.environment : 'production';
    cfg.kachat.apns = apns;

    // Translation languages are edited on their own screen; a save from any other screen
    // carries them through rather than resetting them to the defaults (KQS-006).
    const langs = String(k.translate?.languages ?? DEFAULT_APPS_CONFIG.kachat.translate.languages).trim();
    if (!/^[a-z]{2,3}(-[A-Za-z]{2,4})?(,[a-z]{2,3}(-[A-Za-z]{2,4})?)*$/.test(langs)) {
        errors.push('Translation languages must be a comma-separated list of language codes.');
    } else {
        cfg.kachat.translate = { ...DEFAULT_APPS_CONFIG.kachat.translate, ...(k.translate ?? {}), languages: langs };
    }

    // --- KaChat Bot --- (its own screen; carried through, validated, never reset)
    const b = input.bot ?? {};
    cfg.bot.enabled = Boolean(b.enabled);
    const bref = String(b.ref ?? 'main').trim();
    if (!REF_RE.test(bref)) errors.push('KaChat Bot branch or tag contains invalid characters.');
    else cfg.bot.ref = bref;
    cfg.bot.network = ['mainnet', 'testnet-10'].includes(b.network) ? b.network : 'mainnet';

    // --- KaChat Desktop ---
    const d = input.desktop ?? {};
    cfg.desktop.enabled = Boolean(d.enabled);
    const dref = String(d.ref ?? 'main').trim();
    if (!REF_RE.test(dref)) errors.push('K-Desktop branch or tag contains invalid characters.');
    else cfg.desktop.ref = dref;

    cfg.desktop.publish = { web: d.publish?.web !== false };

    const dport = Number(d.hostPort ?? DEFAULT_APPS_CONFIG.desktop.hostPort);
    const dtaken = reservedHostPorts().get(dport);
    if (!Number.isInteger(dport) || dport < 1 || dport > 65535) {
        errors.push('K-Desktop port must be a number between 1 and 65535.');
    } else if (dtaken) {
        errors.push(`Port ${dport} is already used by ${dtaken}. Pick another for K-Desktop.`);
    } else {
        cfg.desktop.hostPort = dport;
    }

    // --- Nextcloud ---
    const n = input.nextcloud ?? {};
    cfg.nextcloud.enabled = Boolean(n.enabled);
    const nref = String(n.ref ?? 'main').trim();
    if (!REF_RE.test(nref)) errors.push('K Nextcloud branch or tag contains invalid characters.');
    else cfg.nextcloud.ref = nref;

    // Older saved files carry a host port, an admin user and trusted domains.
    // None of them is a setting any more: there is no port, and the panel keeps
    // the trusted name in step with the one it is published on.
    for (const key of ['publish', 'hostPort', 'adminUser', 'trustedDomains']) delete cfg.nextcloud[key];

    return { cfg, errors };
}

/**
 * Reasons an app cannot be switched on right now. The node listeners each app
 * speaks to (wRPC Borsh for the indexer; gRPC and wRPC Borsh for the bot) used
 * to be listed here -- the user had to switch them on first -- but they now come
 * on automatically when the app is enabled, since the listener follows what
 * needs it. What remains is the network mismatch, which no amount of listening
 * fixes.
 */
export function appBlockers(name, cfg, nodeCfg, { testnetNode = true } = {}) {
    const blockers = [];
    if (name === 'kachat' && cfg.kachat.enabled) {
        if (nodeCfg.network !== cfg.kachat.network) {
            blockers.push(
                `The indexer is set to ${cfg.kachat.network} but your node is running ${nodeCfg.network}. ` +
                    'These need to match, otherwise the indexer looks for a chain that is not there.',
            );
        }
    }

    if (name === 'bot' && cfg.bot?.enabled) {
        // A testnet-10 bot runs on the Testnet view's node; a mainnet one on this node.
        if (cfg.bot.network === 'testnet-10') {
            if (!testnetNode) {
                blockers.push('The bot is set to testnet-10, which uses the testnet node. Install that node on the Testnet view first.');
            }
        } else if (nodeCfg.network !== cfg.bot.network) {
            blockers.push(
                `The bot is set to ${cfg.bot.network} but your node is running ${nodeCfg.network}. ` +
                    'These have to match, or it watches an address on a chain the node is not following.',
            );
        }
    }

    return blockers;
}

// ---------------------------------------------------------------- secrets --

const randomSecret = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');

/**
 * Database passwords and shared secrets are generated once and then left alone
 * -- regenerating them would lock the apps out of their own existing volumes.
 *
 * Which secrets a data volume was initialised with (kachat-audits KQS-004). Postgres and
 * MariaDB read their password only when they create the database, so a password generated
 * after the volume exists can never match it: if the secret is missing but the volume is
 * there, nothing is generated and the panel says what to restore instead.
 */
const SECRET_VOLUMES = {
    KACHAT_DB_PASSWORD: ['kaspa-node-kachat-db-data', 'kaspa-node-kachat-db-testnet-data'],
    KACHAT_NAMES_DB_PASSWORD: ['kaspa-node-kachat-names-db-data'],
    KACHAT_NAMES_DB_PASSWORD_TESTNET: ['kaspa-node-kachat-names-db-testnet-data'],
    NEXTCLOUD_DB_PASSWORD: ['kaspa-node-nextcloud-db-data'],
    NEXTCLOUD_DB_ROOT_PASSWORD: ['kaspa-node-nextcloud-db-data'],
    NEXTCLOUD_ADMIN_PASSWORD: ['kaspa-node-nextcloud-data'],
};

async function volumeExists(name) {
    try {
        await docker(['volume', 'inspect', name], { timeoutMs: 15_000 });
        return true;
    } catch {
        return false;
    }
}

export async function ensureSecrets(log = () => {}) {
    const env = readEnvFile();
    const updates = {};
    const need = {
        KACHAT_DB_PASSWORD: () => randomSecret(24),
        KACHAT_PUSH_SECRET: () => randomSecret(32),
        // kachat-admin's shared token: the panel's KaChat proxy sends it on every call.
        KACHAT_ADMIN_TOKEN: () => randomSecret(32),
        KACHAT_NAMES_DB_PASSWORD: () => randomSecret(24),
        KACHAT_NAMES_DB_PASSWORD_TESTNET: () => randomSecret(24),
        NEXTCLOUD_DB_PASSWORD: () => randomSecret(24),
        NEXTCLOUD_DB_ROOT_PASSWORD: () => randomSecret(24),
        NEXTCLOUD_ADMIN_PASSWORD: () => randomSecret(18),
    };
    for (const [key, make] of Object.entries(need)) {
        if (env[key]) continue;
        const existing = [];
        for (const volume of SECRET_VOLUMES[key] ?? []) if (await volumeExists(volume)) existing.push(volume);
        if (existing.length) {
            log(
                `secrets: ${key} is missing from .env but ${existing.join(', ')} already exists and was created with ` +
                    'the old value. Not generating a new one (it could never match). Restore the old line in .env ' +
                    '(an .env backup, or the stack directory you reinstalled from), or remove the volume to start fresh.',
            );
            continue;
        }
        updates[key] = make();
    }
    if (Object.keys(updates).length) updateEnvFile(updates);
    return { ...env, ...updates };
}

/**
 * The bot branch this panel builds. KaChat Bot v2 is on the bot repo's main now; a ref left
 * at its old experimental `bots` branch builds main too, so that branch can go.
 */
export const botRef = (cfg) => (!cfg.bot?.ref || cfg.bot.ref === 'bots' ? 'main' : cfg.bot.ref);

/** Writes the non-secret settings the compose file reads for these services. */
export function writeAppsEnv(cfg) {
    updateEnvFile({
        KACHAT_REF: cfg.kachat.ref,
        KACHAT_TAG: imageTagFor(cfg.kachat.ref),
        KACHAT_NETWORK: cfg.kachat.network,
        KACHAT_NODE_PORT: cfg.kachat.network === 'testnet-10' ? 17210 : 17110,
        KACHAT_FCM_PROJECT_ID: cfg.kachat.fcmProjectId,
        // K is the one Android app the push service sends to.
        KACHAT_FCM_ALLOWED_PACKAGES: 'com.kachat.app',
        // Push Service master switch read by the indexer at startup (KACHAT_PUSH_ENABLED).
        KACHAT_PUSH_ENABLED: cfg.kachat.pushEnabled ? 'true' : 'false',
        // Apple push identifiers (iOS). The .p8 key file is not here -- it is
        // bind-mounted from conf/push/ (see docker-compose.yml APNS_KEY_PATH).
        KACHAT_APNS_TEAM_ID: cfg.kachat.apns?.teamId || '',
        KACHAT_APNS_KEY_ID: cfg.kachat.apns?.keyId || '',
        KACHAT_APNS_TOPIC: cfg.kachat.apns?.topic || '',
        KACHAT_APNS_ENVIRONMENT: cfg.kachat.apns?.environment || 'production',
        // K's own topic only: the indexer already knows the retired apps' topics by itself.
        KACHAT_APNS_ALLOWED_TOPICS: cfg.kachat.apns?.topic || 'com.kachat.app',
        // Read by the translation engine at startup and by nothing else. It
        // only loads what is listed here, so changing it means recreating it.
        LT_LOAD_ONLY: cfg.kachat.translate?.languages || 'en,es,pt,fr,de,ru,zh,ja,ko,ar,vi',
        // Both the image tag and the build arg, so switching refs actually
        // rebuilds rather than re-tagging the layers already cached.
        KACHAT_DESKTOP_REF: cfg.desktop?.ref || 'main',
        KACHAT_DESKTOP_TAG: imageTagFor(cfg.desktop?.ref),
        BOT_REF: botRef(cfg),
        BOT_TAG: imageTagFor(botRef(cfg)),
        BOT_NETWORK: cfg.bot?.network || 'mainnet',
        // Optional gap-filling for incoming messages after downtime: the chat API of the KaChat
        // indexer on the same network, when there is one (the bot copes without it).
        BOT_INDEXER_URL: cfg.bot?.network === 'testnet-10' ? 'http://kachat-app-testnet:8600' : 'http://kachat-app:8600',
        // A testnet-10 bot uses the Testnet view's own node and bridge. The node's ports
        // move with its network, and the bot dials both.
        BOT_NODE_HOST: cfg.bot?.network === 'testnet-10' ? 'kaspad-testnet' : 'kaspad',
        BOT_BRIDGE_HOST: cfg.bot?.network === 'testnet-10' ? 'bridge-testnet' : 'bridge',
        BOT_NODE_GRPC_PORT: cfg.bot?.network === 'testnet-10' ? 16210 : 16110,
        BOT_NODE_BORSH_PORT: cfg.bot?.network === 'testnet-10' ? 17210 : 17110,
    });
}

// -------------------------------------------------------------- port file --

/**
 * Whether the base compose file actually defines a service.
 *
 * This override is merged into every compose command, so a block naming a
 * service the base file has never heard of does not break one app: it makes the
 * whole project invalid ("neither an image nor a build context specified"), and
 * every compose call the panel makes stops working, including starting the
 * node.
 *
 * That state is reachable whenever the manager is newer than the stack files on
 * disk, which is exactly what an update looks like from the inside. Skipping the
 * block is the graceful version: the app cannot publish a port until its service
 * exists, and nothing else is affected.
 */
function composeDefines(service) {
    try {
        return new RegExp(`^\\s{2}${service}:\\s*$`, 'm').test(fs.readFileSync(COMPOSE_FILE, 'utf8'));
    } catch {
        // Unreadable compose file: write nothing rather than risk poisoning it.
        return false;
    }
}

export function renderAppsPortsOverride(cfg) {
    const lines = [
        '# Generated by the Kaspa Node Control panel - edits here are overwritten.',
        '# Published ports for the optional applications.',
        'services:',
    ];
    const published = { kachat: [], desktop: [] };

    const kachatPorts = [];
    if (cfg.kachat.publish.api) kachatPorts.push(APPS.kachat.ports.api.port);
    if (composeDefines('kachat-app')) {
        lines.push('  kachat-app:');
        lines.push('    ports:');
        if (!kachatPorts.length) lines.push('      []');
        for (const port of kachatPorts) lines.push(`      - "0.0.0.0:${port}:${port}/tcp"`);
    }
    published.kachat = kachatPorts;

    if (composeDefines('kachat-desktop')) {
        lines.push('  kachat-desktop:');
        lines.push('    ports:');
        if (cfg.desktop?.publish?.web) {
            const hostPort = cfg.desktop.hostPort || 5173;
            lines.push(`      - "0.0.0.0:${hostPort}:5173/tcp"`);
            published.desktop = [hostPort];
        } else {
            lines.push('      []');
        }
    }

    fs.mkdirSync(CONF_DIR, { recursive: true });
    writeFileAtomic(APPS_PORTS_OVERRIDE, `${lines.join('\n')}\n`);
    return published;
}

// --------------------------------------------------------------- upstream --

/**
 * How far the tracked branch has moved since the running image was built. These
 * projects publish no releases, so the honest unit is "commits behind", not a
 * version number.
 */
/**
 * The branches and tags a repository actually has, so the branch to track can
 * be picked from a list rather than typed from memory.
 *
 * GitHub allows sixty unauthenticated calls an hour per address, and this costs
 * two of them, so the answer is held for a while. Refreshing is an explicit
 * action in the panel rather than something that happens on every page load.
 */
const refsCache = new Map();
const REFS_CACHE_MS = 10 * 60_000;

async function ghList(url, take) {
    const res = await github(url);
    if (!res.ok) {
        const hint = res.status === 403 ? ' (GitHub rate limit, try again shortly)' : '';
        throw new Error(`GitHub returned ${res.status}${hint}`);
    }
    return (await res.json()).map(take);
}

export async function listRefs(name, { force = false } = {}) {
    const app = APPS[name];
    if (!app) throw new Error(`Unknown app "${name}".`);

    const hit = refsCache.get(name);
    if (!force && hit && Date.now() - hit.at < REFS_CACHE_MS) return hit.value;

    const base = `https://api.github.com/repos/${app.repo}`;
    // Tags are a nice-to-have; a repository with none is normal, and a failure
    // to list them should not cost the branches too.
    const [branches, tags] = await Promise.all([
        ghList(`${base}/branches?per_page=100`, (b) => b.name),
        ghList(`${base}/tags?per_page=100`, (t) => t.name).catch(() => []),
    ]);

    const value = { repo: app.repo, branches, tags };
    refsCache.set(name, { at: Date.now(), value });
    return value;
}

const NEXTCLOUD_VOLUME = 'kaspa-node-nextcloud-data';
// The panel's own image: always here, and it has a shell and cat.
const READER_IMAGE = 'kaspa-one-click/manager:1';

/** The Nextcloud major a version string starts with, or null. */
const ncMajor = (text, re) => {
    const m = re.exec(String(text ?? ''));
    return m ? Number(m[1]) : null;
};

/**
 * The major version Nextcloud's data is on, read from its volume, so it is the same whether
 * Nextcloud runs, is stopped or crash-loops. null with no data yet.
 *
 * config.php's 'version' first: it is what `occ upgrade` moves forward once it has finished,
 * and what Nextcloud compares the new code against. version.php is the code's own version, and
 * the entrypoint copies the new one in before the upgrade runs, so after a failed upgrade it
 * claimed a major the data never reached and the next step skipped one (audit M2). version.php
 * only when config.php has no version (an install that never finished setting up).
 */
async function nextcloudDataMajor() {
    const exists = await docker(['volume', 'inspect', NEXTCLOUD_VOLUME], { timeoutMs: 30_000 }).then(() => true, () => false);
    if (!exists) return null;
    const r = await docker(
        [
            'run', '--rm', '--network', 'none', '-v', `${NEXTCLOUD_VOLUME}:/d:ro`, '--entrypoint', 'sh', READER_IMAGE, '-c',
            'cat /d/config/config.php 2>/dev/null; echo; echo ==KQS-VERSION-PHP==; cat /d/version.php 2>/dev/null; true',
        ],
        { timeoutMs: 60_000 },
    ).catch((e) => {
        throw new Error(`Could not read which Nextcloud version its data is on, so nothing was built: ${e.message}`);
    });
    const [config = '', code = ''] = String(r.stdout ?? '').split('==KQS-VERSION-PHP==');
    return ncMajor(config, /['"]version['"]\s*=>\s*['"](\d+)\./) ?? ncMajor(code, /\$OC_VersionString\s*=\s*'(\d+)\./);
}

/**
 * The nextcloud:<major> images a build here stepped through (nextcloudBuildTag), kept in .env so
 * that uninstalling removes those and nextcloud:stable, and not every nextcloud image on the
 * machine (audit S4): another project may use one. The tag the data is on now is included, for
 * an install that stepped before this list was kept.
 */
const NC_STEP_TAGS_KEY = 'NEXTCLOUD_STEP_TAGS';
const NC_STEP_RE = /^\d{1,3}$/;
function nextcloudStepTags() {
    const env = readEnvFile();
    const tags = String(env[NC_STEP_TAGS_KEY] ?? '').split(',').map((t) => t.trim());
    tags.push(String(env.NEXTCLOUD_TAG ?? '').trim());
    return [...new Set(tags.filter((t) => NC_STEP_RE.test(t)))];
}

/** The base images this stack's Nextcloud was built on: what uninstall may remove. */
export const nextcloudBaseImages = () => ['nextcloud:stable', ...nextcloudStepTags().map((t) => `nextcloud:${t}`)];

/** Forgets the step tags whose images were removed (lifecycle's uninstall, by image name). */
export function forgetNextcloudBaseImages(removed) {
    const gone = new Set(removed.filter((i) => i.startsWith('nextcloud:')).map((i) => i.slice('nextcloud:'.length)));
    if (!gone.size) return;
    const keep = String(readEnvFile()[NC_STEP_TAGS_KEY] ?? '').split(',').map((t) => t.trim()).filter((t) => NC_STEP_RE.test(t) && !gone.has(t));
    updateEnvFile({ [NC_STEP_TAGS_KEY]: keep.join(',') });
}

/**
 * Which nextcloud tag a build uses, written to .env as NEXTCLOUD_TAG. Every build of
 * Nextcloud asks: Update, Install and switching it on.
 *
 * The official image upgrades one major version at a time: started on data two majors
 * behind, it refuses, and Nextcloud crash-loops with K's media inside it. A machine whose
 * Update was not pressed for a year is that far behind stable. So the build goes to the next
 * major instead, and each Update after it takes one more, until stable is one step away.
 * The version is read from the data, which is what the upgrade checks: the image last built
 * says nothing about data it was never started on. Returns 'stable' or the major stepped to.
 */
export async function nextcloudBuildTag(onLine = () => {}) {
    if (await nextcloudUpgrading()) {
        throw new Error('Nextcloud is still upgrading to the version built last. Wait until its page says it is running, then press Update again.');
    }
    const installed = await nextcloudDataMajor();
    let tag = 'stable';
    if (installed !== null) {
        await docker(['pull', 'nextcloud:stable'], { onLine, timeoutMs: 30 * 60_000 });
        const stable = await docker(['image', 'inspect', '--format', '{{range .Config.Env}}{{println .}}{{end}}', 'nextcloud:stable'], { timeoutMs: 30_000 })
            .then((r) => ncMajor(r.stdout, /^NEXTCLOUD_VERSION=(\d+)\./m))
            .catch(() => null);
        if (stable !== null && stable > installed + 1) {
            tag = String(installed + 1);
            onLine(`Nextcloud ${installed} cannot go straight to ${stable}: it upgrades one major version at a time. This update takes it to ${tag}; press Update again afterwards for the next one.`);
        }
    }
    const steps = tag === 'stable' ? {} : { [NC_STEP_TAGS_KEY]: [...new Set([...nextcloudStepTags(), tag])].join(',') };
    updateEnvFile({ NEXTCLOUD_TAG: tag === 'stable' ? '' : tag, ...steps });
    return tag;
}

/**
 * Whether the tag an app is built on has moved, for an app built on somebody
 * else's image rather than on a repository of ours.
 *
 * A tag is not a version: `nextcloud:stable` means something different every
 * few weeks and the same name refers to a new image each time. The only honest
 * answer is what the registry currently calls that tag, compared with the
 * digest the local image was pulled at.
 *
 * Anonymous, because the image is public: the registry hands out a pull token
 * to anyone who asks.
 */
async function checkImageUpstream(app) {
    const [repository, tag] = app.image.split(':');
    const path = repository.includes('/') ? repository : `library/${repository}`;

    const auth = await fetch(
        `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${path}:pull`,
        { signal: AbortSignal.timeout(15_000) },
    );
    if (!auth.ok) throw new Error(`Docker Hub would not issue a token (${auth.status}).`);
    const { token } = await auth.json();

    // HEAD, because the digest is in the header and the body is a manifest
    // nobody here reads. Both media types are accepted: an image published as
    // a multi-architecture list answers with one, a single image with the other.
    const manifest = await fetch(`https://registry-1.docker.io/v2/${path}/manifests/${tag}`, {
        method: 'HEAD',
        headers: {
            Authorization: `Bearer ${token}`,
            Accept: [
                'application/vnd.oci.image.index.v1+json',
                'application/vnd.docker.distribution.manifest.list.v2+json',
                'application/vnd.oci.image.manifest.v1+json',
                'application/vnd.docker.distribution.manifest.v2+json',
            ].join(', '),
        },
        signal: AbortSignal.timeout(15_000),
    });
    if (!manifest.ok) throw new Error(`Docker Hub returned ${manifest.status} for ${app.image}.`);

    const latestSha = manifest.headers.get('docker-content-digest') || '';
    return {
        repo: app.image,
        ref: tag,
        image: app.image,
        latestSha,
        shortSha: latestSha.replace(/^sha256:/, '').slice(0, 12),
        message: `the current ${app.image} on Docker Hub`,
        author: null,
        date: manifest.headers.get('last-modified') || null,
        url: `https://hub.docker.com/_/${repository.replace(/^library\//, '')}`,
    };
}

export async function checkUpstream(name, cfg) {
    const app = APPS[name];
    if (!app) throw new Error(`Unknown app "${name}".`);
    if (app.image) return checkImageUpstream(app);
    const ref = name === 'bot' ? botRef(cfg) : cfg[name].ref;

    const res = await github(`https://api.github.com/repos/${app.repo}/commits/${encodeURIComponent(ref)}`);
    if (!res.ok) {
        const hint = res.status === 403 ? ' (GitHub API rate limit - try again shortly)' : '';
        throw new Error(`GitHub returned ${res.status} for ${app.repo}@${ref}${hint}`);
    }
    const commit = await res.json();

    return {
        repo: app.repo,
        ref,
        latestSha: commit.sha,
        shortSha: String(commit.sha).slice(0, 7),
        message: (commit.commit?.message || '').split('\n')[0].slice(0, 200),
        author: commit.commit?.author?.name || null,
        date: commit.commit?.author?.date || null,
        url: commit.html_url,
    };
}

/** The commit an image was actually built from, if the build recorded one. */
export function buildRecordFile(name) {
    return path.join(CONF_DIR, `${name}-build.json`);
}

export function readBuildRecord(name) {
    return readJson(buildRecordFile(name), { sha: null, ref: null, builtAt: null });
}

export function writeBuildRecord(name, record) {
    writeJson(buildRecordFile(name), record);
}

/**
 * How the last attempt to start or stop an app turned out.
 *
 * Without this, an app whose build failed looks exactly like one that is still
 * building: switched on, no container, and a panel that says "starting up"
 * forever. The job that failed is in memory only, so it is gone the moment the
 * manager restarts, and the reason for the failure goes with it.
 */
const lastRunFile = (name) => path.join(CONF_DIR, `${name}-lastrun.json`);

export function readLastRun(name) {
    return readJson(lastRunFile(name), { ok: null, error: null, at: null, enabled: null });
}

export function writeLastRun(name, record) {
    writeJson(lastRunFile(name), { ...record, error: summarizeError(record.error), at: new Date().toISOString() });
}

/**
 * Picks the one line worth showing out of a failed build.
 *
 * A broken `docker compose build` reports itself with a page of context: the
 * Dockerfile excerpt, the layer graph, the numbered step. The sentence that
 * says what actually went wrong is somewhere in the middle, so it gets found
 * and the rest is left to the log.
 */
export function summarizeError(error) {
    if (!error) return null;
    const lines = String(error)
        .split('\n')
        // BuildKit stamps every line with its step number and a timestamp
        // ("#25 6.607 error: ..."), which hides the start of the real message.
        .map((l) => l.trim().replace(/^#\d+\s+[\d.]+\s+/, ''))
        .filter(Boolean);

    const pick =
        // A compiler or tool saying why, which is the most useful thing there is.
        lines.find((l) => /^error(\[[^\]]+\])?:/i.test(l)) ??
        // BuildKit's summary of which step died.
        lines.find((l) => l.startsWith('failed to solve:')) ??
        lines[0];

    const trimmed = pick.length > 240 ? `${pick.slice(0, 237)}...` : pick;
    return trimmed.endsWith('.') ? trimmed : `${trimmed}.`;
}

// K Nextcloud's own runtime (accounts, app passwords, shares) is lib/nextcloud.js.
