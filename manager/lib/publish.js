import { APPS, loadAppsConfig } from './apps.js';
import { loadNodeConfig, loadProxies } from './store.js';
import { TARGET_KINDS } from './nginx.js';

/**
 * What can be given a public web address, in the order someone would think of
 * them: the node first, then the things that ride along with it, then the panel
 * that runs all of it.
 *
 * The old proxy screen asked the question the other way round -- add a domain,
 * then pick an upstream from a list of ports -- which meant knowing that the
 * K-Digital-Freedom-Indexer answers on 3080 before you could publish it. A service is the
 * thing a person actually wants to put on a domain, so a service is what this
 * lists, and the port behind it is nobody's business but this file's.
 *
 * `kind` is the existing proxy target kind, so an assignment made here produces
 * exactly the proxy host the advanced screen has always produced.
 *
 * The stratum bridge's own dashboard is deliberately not here. This panel shows
 * the same numbers from the same endpoint, so the way to read them from
 * elsewhere is to publish the panel, which has a password. The dashboard has
 * none, and lists every miner's wallet address. nginx still knows how to serve
 * it, so an install that published it before keeps working.
 */
export const SERVICES = [
    {
        key: 'kaspad',
        kind: 'borsh',
        sharedPath: '/borsh',
        label: 'Kaspa node',
        detail: 'wRPC Borsh, the endpoint wallets and KDX connect to.',
        afterNote: 'Wallets and KDX connect to wss://{domain}. Cloudflare serves the HTTPS, which is what makes that a wss and not a ws.',
    },
    {
        // K for iPhone speaks gRPC to a node, not wRPC. Cloudflare does not support gRPC on a
        // tunnel's public names, so this is an experiment: its name goes to a TLS HTTP/2
        // listener of its own (nginx.js GRPC_PORT, cloudflare.js syncGrpc).
        key: 'kaspad-grpc',
        kind: 'grpc',
        rootOnly: true,
        ownName: true,
        label: 'Kaspa node gRPC (experimental)',
        detail: 'gRPC, for apps that only speak it, like K for iPhone. Cloudflare does not support gRPC through a tunnel, so it may not work, or may stop working. Needs a name of its own.',
        afterNote:
            'Apps connect to grpcs://{domain}, port 443. In Cloudflare, switch gRPC on for the domain (Network, gRPC), or the connection is refused. If it never connects, take this name off: nothing else depends on it. While it is published, the tunnel connector talks to Cloudflare over HTTP/2 instead of QUIC.',
    },
    {
        key: 'kachat',
        kind: 'kachat',
        // Its clients call absolute paths (/get-posts, /v1/push), so it can
        // only ever be the thing at the root of a name.
        rootOnly: true,
        label: 'K-Digital-Freedom-Indexer',
        detail: 'The Posts REST API, plus the chat and push endpoints, on one name.',
        afterNote:
            'Point KaChat clients at https://{domain}. Content, chat and push registration all answer there: the panel routes /handshakes, /contextual-messages, /payments, /self-stash, /group-messages, /group-control and /v1/push to the chat indexer, and everything else to the content API. The admin dashboard and the internal push injection point are never published.',
    },
    {
        // The testnet-10 indexer (KACHAT_NAMES_APP_CONTRACT.md §3): its own name, the
        // same routes as mainnet. This is the URL the app owner sets as the apps'
        // testnet default; .kachat switches over once /names/status reports synced.
        key: 'kachat-testnet',
        kind: 'kachat-testnet',
        rootOnly: true,
        testnet: true,
        label: 'K-Digital-Freedom-Indexer (testnet-10)',
        detail: 'The testnet indexer: Posts, chat and push, plus .kachat names when Usernames is installed, on a name of its own.',
        afterNote:
            'Send https://{domain} to the KaChat app owner: it becomes the apps\' testnet indexer. Install and start the testnet Kaspad and Indexer from the Testnet view if they are not running. Names answer here once Usernames is installed and on (the proxy routes the names paths to it).',
    },
    {
        // The Usernames server on a name of its own: for a machine that runs it without
        // a K-Digital-Freedom-Indexer. On an indexer's name its paths are routed there automatically.
        key: 'kachat-names',
        kind: 'kachat-names',
        rootOnly: true,
        label: 'Usernames',
        detail: 'The .kachat names, profiles and identity API, for a server without the K-Digital-Freedom-Indexer.',
        afterNote:
            'https://{domain} now answers /names, /market, /offers, /profiles and /identity. If this machine also publishes the K-Digital-Freedom-Indexer, you do not need this: the indexer name already routes those paths to Usernames.',
    },
    {
        key: 'kachat-names-testnet',
        kind: 'kachat-names-testnet',
        rootOnly: true,
        testnet: true,
        label: 'Usernames (testnet-10)',
        detail: 'The testnet .kachat names, profiles and identity API, for a server without the testnet indexer.',
        afterNote:
            'https://{domain} now answers the testnet /names, /market, /offers, /profiles and /identity. If the testnet indexer is published too, its name already routes those paths here.',
    },
    {
        key: 'desktop',
        kind: 'desktop',
        sharedPath: '/app',
        label: 'K-Desktop',
        detail: 'The browser client, served from this machine.',
        afterNote: 'Open https://{domain} in a browser. Point it at your own indexer domain if you published one.',
    },
    {
        key: 'nextcloud',
        kind: 'nextcloud',
        // The apps are given the name itself as their server, and Nextcloud
        // builds every link from the root, so it never shares a name on a path.
        rootOnly: true,
        label: 'K Nextcloud',
        detail: 'For K: photo, video and voice links, and the contacts and portfolio backups.',
        afterNote:
            'Put https://{domain} in K as the Nextcloud server, with the username and an app password from its page. Only what K uses is reachable on this name; Nextcloud\'s web login and pages are not on the internet.',
    },
    {
        key: 'panel',
        kind: 'manager',
        // The panel is a single-page app whose HTML pulls /app.js, /style.css
        // and every /api call from the root of the name it is served on. Put it
        // under a prefix like /panel and the page loads but its script and API
        // resolve to whatever owns the root instead -- which is how a shared
        // name ends up serving the panel's shell wrapped around another
        // service's guts. So, like the indexer, it can only be the thing at the
        // root of a name: give it one of its own, a prefix in front of an
        // existing name included.
        rootOnly: true,
        // And nothing may join it there: whatever shares its name shares its
        // origin, cookie and all, and could call /api as the owner.
        ownName: true,
        label: 'This control panel',
        detail: 'Everything on this page, from anywhere. Needs a name of its own.',
        afterNote: 'This panel is at https://{domain}. It drives the Docker daemon, so keep the admin password somewhere safe.',
    },
    {
        // Anything else with a web page that this machine can reach: another
        // machine on the network, a router page, a service this list does not
        // know. Unlike the rows above it is not one thing, so it never "has" a
        // name: each Set up adds another, and they are listed under Your names.
        key: 'custom',
        kind: 'custom',
        multiple: true,
        // A page served under a prefix it does not know about loads its assets
        // from the root, which is somebody else's. Each one gets a name of its own.
        rootOnly: true,
        label: 'Something else on your network',
        detail: 'Any web page this machine can reach, by its address and port. Each one gets a name of its own.',
        afterNote: 'https://{domain} now shows it. It is listed under Your names, where it can be changed or taken off.',
    },
];

export const serviceFor = (key) => SERVICES.find((s) => s.key === key) ?? null;

/**
 * Where a service should sit on a name, given what is already there.
 *
 * A node and an indexer on one name is the pairing this stack was built for, so
 * sharing has to be the easy case rather than the clever one. The first service
 * on a name takes the root;
 * anything joining it moves to its own prefix, which nginx strips before the
 * request arrives.
 */
export function pathFor(service, domain, proxies) {
    // Its own earlier host on the name is the one being moved, unless it is one
    // of many: then every host already there is somebody else.
    const others = proxies.filter((p) => p.domain === domain && (service.multiple || p.target?.kind !== service.kind));
    // Nothing else there: take the root, whoever you are.
    if (!others.length) return { path: '/', sharedWith: [] };

    // gRPC's name has its own tunnel route and listener, and the panel's origin is the
    // keys to the machine, so either one shares with nothing.
    const loner = service.ownName ? service : SERVICES.find((sv) => sv.ownName && others.some((p) => p.target?.kind === sv.kind));
    if (loner) {
        const err = new Error(`${loner.label} needs a name of its own, and ${domain} ${service.ownName ? 'already serves something else' : 'carries it'}.`);
        err.details = [`Give ${service.label} another name.`];
        throw err;
    }

    const rootTaken = others.some((p) => (p.path ?? '/') === '/');
    if (!rootTaken) return { path: '/', sharedWith: others };

    if (service.rootOnly) {
        const holder = others.find((p) => (p.path ?? '/') === '/');
        const err = new Error(
            `${service.label} has to answer at the root of a name, and ${domain} already serves ${
                SERVICES.find((sv) => sv.kind === holder.target?.kind)?.label ?? 'something else'
            } there.`,
        );
        err.details = [`Give ${service.label} a name of its own, or move the other service off the root first.`];
        throw err;
    }

    return { path: service.sharedPath ?? `/${service.key}`, sharedWith: others };
}

/**
 * Whether publishing a service would reach anything today, and if not, why.
 *
 * A domain can be assigned before its service is switched on -- nginx renders
 * the vhost either way and the upstream simply answers once it exists -- so
 * this never blocks. It is the difference between "this will work" and "this is
 * ready, but nothing is listening yet", which is worth saying out loud rather
 * than leaving someone to discover through a 502.
 */
// The node's wRPC-Borsh listener is not a stored switch any more: it is on when
// the port is published (local or public) or when a sibling that speaks it -- the
// K-Digital-Freedom-Indexer or bot -- is enabled. Same rule the args writer uses.
const borshReachable = (nodeCfg, appsCfg) =>
    nodeCfg?.expose?.borsh !== 'off' || Boolean(appsCfg?.kachat?.enabled) || Boolean(appsCfg?.bot?.enabled);

export function readiness({ nodeCfg = loadNodeConfig(), appsCfg = loadAppsConfig(), panelHasPassword = true } = {}) {
    const state = {};

    state.kaspad = borshReachable(nodeCfg, appsCfg)
        ? { ready: true }
        : {
              ready: false,
              reason: 'The wRPC Borsh listener is off. Set wRPC Borsh to Local under Kaspad, Ports, or enable the K-Digital-Freedom-Indexer.',
          };

    for (const key of ['kachat', 'desktop', 'nextcloud']) {
        state[key] = appsCfg[key]?.enabled
            ? { ready: true }
            : { ready: false, reason: `${APPS[key].label} is switched off under Apps.` };
    }

    // Lives in the testnet view; whether its containers run is shown there, so
    // here it only says what has to be true for the name to answer.
    state['kachat-testnet'] = {
        ready: true,
        reason: 'Answers once the testnet Kaspad and Indexer are installed and running (Testnet view).',
    };

    for (const [key, where] of [
        ['kachat-names', 'Mainnet'],
        ['kachat-names-testnet', 'Testnet'],
    ]) {
        state[key] = {
            ready: true,
            reason: `Answers once Usernames is installed and switched on (${where} view, Usernames).`,
        };
    }

    // The node's gRPC listener comes on by itself once this is published (kaspad-args.js).
    state['kaspad-grpc'] = { ready: true, reason: 'Experimental: Cloudflare does not support gRPC through a tunnel.' };

    // Whether the other machine answers is not something this one can know.
    state.custom = { ready: true };

    // The panel is the one service where publishing is refused rather than
    // merely unready: without a password, a domain would hand the Docker daemon
    // to anyone who found it. nginx.validateProxy enforces this too; saying it
    // here is what stops the dropdown from looking available in the first place.
    state.panel = panelHasPassword
        ? { ready: true }
        : {
              ready: false,
              blocked: true,
              reason: 'This panel has no admin password, so it cannot go on a domain. Set one under Global settings, then come back.',
          };

    return state;
}

/** The service view: every publishable thing, with the domain it answers on. */
export function overview({ proxies = loadProxies(), panelHasPassword = true } = {}) {
    const ready = readiness({ panelHasPassword });

    return SERVICES.map((service) => {
        // The proxy host this service owns, if one has been assigned. Matching
        // on the target kind is what makes the two screens the same data: a
        // host added by hand on the advanced screen shows up here too.
        // One that can be published many times owns no single name; its hosts
        // are counted here and listed under Your names.
        const proxy = service.multiple ? null : (proxies.find((p) => p.target?.kind === service.kind) ?? null);
        return {
            count: service.multiple ? proxies.filter((p) => p.target?.kind === service.kind).length : undefined,
            ...service,
            upstreamLabel: TARGET_KINDS[service.kind]?.label ?? service.kind,
            domain: proxy?.domain ?? null,
            proxyId: proxy?.id ?? null,
            path: proxy?.path ?? null,
            // Always https: Cloudflare serves it at the edge, for every name on the tunnel. gRPC
            // too, but apps take it as grpcs://, and a browser opens neither.
            url: !proxy
                ? null
                : service.kind === 'grpc'
                  ? `grpcs://${proxy.domain}`
                  : `https://${proxy.domain}${(proxy.path ?? '/') === '/' ? '' : proxy.path}`,
            ...ready[service.key],
        };
    });
}

/**
 * Everything that has to become true before a service answers on a domain, in
 * the order the wizard will do it.
 *
 * This is deliberately a plan rather than a checklist: someone setting up a
 * public address should not have to know that the K-Digital-Freedom-Indexer needs its
 * containers running, that a Borsh listener has to be bound, or that the name
 * needs a DNS record into the tunnel. They should say "publish
 * this on that name" once, see what that entails, and agree to it.
 *
 * Steps already satisfied are returned with `done: true` rather than dropped,
 * so the wizard can show the whole shape of the job and tick off the parts that
 * are already in place.
 */
export function setupPlan(
    key,
    { nodeCfg = loadNodeConfig(), appsCfg = loadAppsConfig(), panelHasPassword = true, proxyOn = false, tunnelOn = false } = {},
) {
    const service = serviceFor(key);
    if (!service) return null;

    const steps = [
        {
            key: 'proxy',
            label: 'Start the reverse proxy and the tunnel connector',
            detail: 'Both run on this machine and open no port on it: the connector dials out to Cloudflare, and the proxy answers what comes back.',
            done: proxyOn && tunnelOn,
        },
    ];

    if (key === 'kaspad') {
        steps.push({
            key: 'borsh',
            label: "Make the node's wRPC Borsh reachable",
            detail: 'That is the endpoint being published. Set wRPC Borsh to Local under Kaspad, Ports, or enable the K-Digital-Freedom-Indexer. Either turns the listener on. The node restarts to pick it up.',
            done: borshReachable(nodeCfg, appsCfg),
        });
    }

    if (['kachat', 'desktop', 'nextcloud'].includes(key)) {
        steps.push({
            key: 'app',
            label: `Switch ${APPS[key].label} on`,
            detail:
                key === 'kachat'
                    ? 'Builds the indexer from Rust source the first time, which takes a long while, then starts it and its database.'
                    : 'Builds its images if they are missing, then starts its containers.',
            done: Boolean(appsCfg[key]?.enabled),
        });
    }

    steps.push({
        key: 'dns',
        label: 'Point the name into the tunnel',
        detail: 'Adds a proxied DNS record for it in your Cloudflare account and a route on the tunnel. A record already there that something else made is never replaced.',
        done: false,
    });
    steps.push({
        key: 'publish',
        label: `Publish ${service.label} on the name`,
        detail:
            key === 'kachat'
                ? 'Writes the vhost, including the chat and push routes on their own port and a 404 for the endpoints that must stay private.'
                : 'Writes the nginx vhost for the domain.',
        done: false,
    });

    // The one thing the wizard cannot do for you. Publishing the panel without
    // a password hands the Docker daemon to whoever finds the address.
    const blocked =
        key === 'panel' && !panelHasPassword
            ? 'This panel has no admin password. Set one under Global settings before putting it on a domain: it holds the Docker socket, so an address without a password is the whole machine.'
            : null;

    return { service, steps, blocked };
}
