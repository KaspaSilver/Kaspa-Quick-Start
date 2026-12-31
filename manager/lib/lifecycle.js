import fs from 'node:fs';
import { compose, docker, containerState } from './dockerctl.js';
import { FIRMWARE_DIR, uninstall as uninstallKassigner } from './kassigner.js';
import { pinnedNodeVersion, renderTestnetPortsOverride, writeTestnetArgsFile } from './kaspad-args.js';
import { loadTestnetNodeConfig, readEnvFile, updateEnvFile } from './store.js';
import { loadBridgeConfig, writeTestnetBridgeFiles } from './bridge.js';
import * as cpuminer from './cpuminer.js';
import * as cloudflare from './cloudflare.js';
import { TESTNET_DATA_VOLUME, allTestnets, testnetSpec } from './testnets.js';

/**
 * Install, start, stop, uninstall -- for everything in the stack that is a
 * container somebody switches on.
 *
 * The switch used to mean two different things at once. Turning an app off
 * removed its containers, so "off" and "never installed" were the same state
 * and the difference between pausing something and throwing it away came down
 * to which toggle you happened to flip. An hour of building was one careless
 * click from gone.
 *
 * Three states now, and they are separate on purpose:
 *
 *   not installed   nothing built, nothing to run. Install builds it.
 *   installed       the container exists. The switch starts and stops it, and
 *                   stopping keeps everything: the container, its data, the
 *                   image it took an hour to build.
 *   uninstalled     asked for explicitly, on its own tab, and it takes the data
 *                   with it. Nothing else in here removes a volume.
 */

/**
 * What each service is made of. Volumes are listed by their real docker names
 * rather than their compose keys, because that is what has to be removed and
 * getting it wrong deletes somebody else's data.
 */
/**
 * The tags the other nodes' twins are pinned to, while each is installed: mainnet, Testnet 10 and
 * Testnet 14 build the same kaspad and bridge repositories. A container that runs a tag already
 * keeps it (composeUninstall's ancestor check); this keeps the one it starts on next, which an
 * update builds before the container is recreated (a stopped node stays on the old one).
 */
const TWINS = [
    { chain: 'mainnet', kaspad: 'kaspa-node-kaspad', bridge: 'kaspa-node-bridge', pin: false },
    ...allTestnets().map((t) => ({ chain: t.chain, kaspad: t.container, bridge: t.bridge.container, pin: t.chain })),
];
async function twinTags(repo, self) {
    const env = readEnvFile();
    const out = [];
    for (const twin of TWINS) {
        if (twin.chain === self) continue;
        if (!(await containerState(twin[repo]).catch(() => null))?.exists) continue;
        out.push(`kaspa-one-click/${repo}:${String(pinnedNodeVersion(env, { testnet: twin.pin })).trim()}`);
    }
    return out;
}

export const UNITS = {
    // The node itself. Keyed 'node' because that is what its switch is called,
    // and its tab is named separately because that is not the same word.
    node: {
        label: 'Kaspad',
        tab: 'kaspad',
        // No profile: kaspad is in the compose file unconditionally, so that a
        // stack with nothing else installed is still a node.
        profile: null,
        services: ['kaspad'],
        containers: ['kaspa-node-kaspad'],
        primary: 'kaspa-node-kaspad',
        volumes: ['kaspa-node-data'],
        images: ['kaspa-one-click/kaspad'],
        keepTags: () => twinTags('kaspad', 'mainnet'),
        buildable: ['kaspad'],
        data: 'the entire synced blockchain, which is tens of gigabytes and days of syncing to replace',
    },
    kachat: {
        label: 'K-Digital-Freedom-Indexer',
        profile: 'kachat',
        services: ['kachat-db', 'kachat-app'],
        containers: ['kaspa-node-kachat', 'kaspa-node-kachat-db'],
        // The container that decides whether this is installed. A dependency
        // being absent is a broken install; this one being absent is no install.
        primary: 'kaspa-node-kachat',
        volumes: ['kaspa-node-kachat-db-data', 'kaspa-node-kachat-app-data'],
        images: ['kaspa-one-click/kachat'],
        buildable: ['kachat-app'],
        data: 'the indexed chat history and the Postgres database',
    },
    /**
     * The translation engine behind the indexer's POST /translate.
     *
     * A unit of its own rather than part of KaChat, because it is several
     * gigabytes of language models and asks for 4GB of RAM -- too much to hand
     * somebody who only wanted a chat index. It has no sidebar row either: it
     * belongs to the indexer, so its install, switch and uninstall all live on
     * the indexer's Translation tab.
     */
    translate: {
        label: 'Translation engine',
        // No tab of its own, so nothing renders an install overlay over one.
        tab: null,
        profile: 'translate',
        services: ['libretranslate'],
        containers: ['kaspa-node-libretranslate'],
        primary: 'kaspa-node-libretranslate',
        volumes: ['kaspa-node-libretranslate-models'],
        // Pulled, not built here.
        images: [],
        buildable: [],
        data: 'the downloaded language models, which are several gigabytes and have to be fetched again',
    },
    desktop: {
        label: 'K-Desktop',
        profile: 'kachat-desktop',
        services: ['kachat-desktop'],
        containers: ['kaspa-node-kachat-desktop'],
        primary: 'kaspa-node-kachat-desktop',
        volumes: [],
        images: ['kaspa-one-click/kachat-desktop'],
        buildable: ['kachat-desktop'],
        data: 'nothing: it keeps no state of its own',
    },
    bot: {
        label: 'KaChat Bot',
        profile: 'bot',
        services: ['kachat-bot'],
        containers: ['kaspa-node-kachat-bot'],
        primary: 'kaspa-node-kachat-bot',
        // It stores nothing. What it knows is in conf/bot/bot.env, which is
        // configuration rather than data and is not this function's to delete.
        volumes: [],
        images: ['kaspa-one-click/kachat-bot'],
        buildable: ['kachat-bot'],
        data: 'nothing it collected. Its settings, including the wallet key, stay in the stack directory',
    },
    mining: {
        label: 'Stratum bridge',
        profile: 'mining',
        services: ['bridge'],
        containers: ['kaspa-node-bridge'],
        primary: 'kaspa-node-bridge',
        volumes: ['kaspa-node-bridge-data'],
        images: ['kaspa-one-click/bridge'],
        keepTags: () => twinTags('bridge', 'mainnet'),
        buildable: ['bridge'],
        data: "the bridge's own share and block records",
    },
    // Tunnel & domains: nginx, which decides what each public name serves, and
    // cloudflared, which carries those names in from Cloudflare. One app, one
    // switch: neither does anything without the other.
    proxy: {
        label: 'Tunnel & domains',
        profile: 'proxy',
        // The connector only once it has a run token (connecting the Cloudflare
        // account writes one). Started without, it exits and restarts forever.
        get services() {
            return cloudflare.hasToken() ? ['proxy', 'cloudflared'] : ['proxy'];
        },
        containers: ['kaspa-node-proxy', cloudflare.CONTAINER],
        primary: 'kaspa-node-proxy',
        volumes: [],
        // nginx and cloudflared are pulled, not built here, and nginx is very
        // likely in use by something else on this machine. Never removed.
        images: [],
        buildable: [],
        data: 'nothing. Your names, the services on them and the Cloudflare connection live in the stack directory and are kept',
    },

    // ---- Testnet stack (runs alongside mainnet) -----------------------------
    //
    // The testnet-10 indexer, with its own image (kachat-testnet). The testnet nodes and
    // miners, one set per chain, are added below the table (allTestnets()).
    'kachat-testnet': {
        label: 'K-Digital-Freedom-Indexer (testnet-10)',
        tab: 'kachat',
        profile: 'testnet-kachat',
        services: ['kachat-db-testnet', 'kachat-app-testnet'],
        containers: ['kaspa-node-kachat-testnet', 'kaspa-node-kachat-db-testnet'],
        primary: 'kaspa-node-kachat-testnet',
        volumes: ['kaspa-node-kachat-db-testnet-data', 'kaspa-node-kachat-app-testnet-data'],
        // Its own image since KQS-008, so uninstalling testnet can remove it safely.
        images: ['kaspa-one-click/kachat-testnet'],
        buildable: ['kachat-app-testnet'],
        data: 'the testnet indexed chat history and its Postgres database',
    },
};

/**
 * KasSigner is not a container, which is why it was missed when everything else
 * got an install and uninstall. It still puts tens of megabytes of firmware on
 * the machine, a record of what was verified, and an image built for flashing,
 * so it belongs here -- just without a container's states. `runnable: false`
 * says so: there is nothing to start or stop, and the sidebar leaves its own
 * switch alone.
 */
UNITS.kassigner = {
    label: 'KasSigner',
    runnable: false,
    data: 'the downloaded firmware and the record of what was verified',
    uninstall: uninstallKassigner,
};

/**
 * Each testnet chain's node, CPU miner and stratum bridge (lib/testnets.js): Testnet 10's keep
 * the names they always had (node-testnet, cpuminer-testnet, mining-testnet), Testnet 14's are
 * node-testnet14, cpuminer-testnet14 and mining-testnet14. Testnet is mined on CPUs:
 * kaspanet/cpuminer straight to its node's gRPC; the Testnet view's Mining switch drives the CPU
 * miner, not the ASIC stratum bridge. The node and bridge share mainnet's built images (kaspad,
 * bridge, keyed by version), so a tag another node still uses is kept on uninstall. Each has a
 * `prepare` that writes its chain's config before create/start.
 */
for (const spec of allTestnets()) {
    const tag = spec.chain; // in every label: the job queue tells jobs apart by name
    UNITS[spec.nodeUnit] = {
        label: `Kaspad (${tag})`,
        // Shares the mainnet twin's tab/health-dot; the testnet view renders it there.
        tab: 'kaspad',
        chain: spec.chain,
        profile: spec.profile,
        services: [spec.service],
        containers: [spec.container],
        primary: spec.container,
        // Shared with the other testnet node: each chain is a folder of its own in it (removeData).
        volumes: [TESTNET_DATA_VOLUME],
        images: ['kaspa-one-click/kaspad'],
        keepTags: () => twinTags('kaspad', spec.chain),
        buildable: [spec.service],
        prepare: (onLine) => {
            const cfg = loadTestnetNodeConfig(spec.chain);
            onLine?.(`Writing the ${spec.label} node args and its published ports.`);
            writeTestnetArgsFile(cfg);
            renderTestnetPortsOverride(cfg);
        },
        removeData: (ctx) => removeTestnetChainData(spec, ctx),
        data: `the synced ${spec.label} chain`,
    };
    UNITS[spec.cpu.unit] = {
        label: `CPU miner (${tag})`,
        tab: 'mining',
        chain: spec.chain,
        profile: spec.cpu.profile,
        services: [spec.cpu.service],
        containers: [spec.cpu.container],
        primary: spec.cpu.container,
        volumes: [],
        images: ['kaspanet/cpuminer'],
        buildable: [],
        prepare: async (onLine, { starting = false } = {}) => {
            const cfg = cpuminer.loadConfig(spec.chain);
            cpuminer.writeEnv(cfg, spec.chain);
            // Installing only creates the container; the address is needed to mine, and is
            // set on the Mining tab, which opens once it is installed.
            if (!starting) return;
            const { errors } = cpuminer.validate(cfg);
            if (errors.length) throw new Error(`Set the ${spec.label} reward address and threads under Mining first. ${errors.join(' ')}`);
            await refreshTestnetNodeForMining(spec.chain, onLine);
            onLine?.(`Mining ${spec.label} to ${cfg.address} with ${cfg.threads} thread${cfg.threads === 1 ? '' : 's'}.`);
        },
        data: 'nothing: the rewards are on the testnet chain, at your address',
    };
    UNITS[spec.bridge.unit] = {
        label: `Stratum bridge (${tag})`,
        tab: 'mining',
        chain: spec.chain,
        profile: spec.bridge.profile,
        services: [spec.bridge.service],
        containers: [spec.bridge.container],
        primary: spec.bridge.container,
        volumes: [spec.bridge.volume],
        // Mainnet's bridge builds this repository too; a tag another bridge uses is kept.
        images: ['kaspa-one-click/bridge'],
        keepTags: () => twinTags('bridge', spec.chain),
        buildable: [spec.bridge.service],
        prepare: async (onLine, { starting = false } = {}) => {
            onLine?.(`Writing the ${spec.label} mining config (pointed at the ${spec.label} node).`);
            writeTestnetBridgeFiles(loadBridgeConfig(), spec.chain);
            if (starting) await refreshTestnetNodeForMining(spec.chain, onLine);
        },
        data: `the ${spec.label} bridge's own share and block records`,
    };
}

export const unitFor = (key) => UNITS[key] ?? null;

/**
 * Both testnet nodes keep their chains in the one volume, each in a folder of its own (kaspad's
 * <appdir>/kaspa-testnet-N). Deleting one chain's data removes only its folder; the volume goes
 * too once nothing is left in it and the other testnet node is not installed.
 */
async function removeTestnetChainData(spec, { onLine, removed, left }) {
    if (!(await present('volume', TESTNET_DATA_VOLUME))) return;
    const twin = allTestnets().find((t) => t.chain !== spec.chain);
    onLine(`Deleting the ${spec.label} chain (${spec.dataDir}) from ${TESTNET_DATA_VOLUME}. This is not recoverable.`);
    let empty = false;
    try {
        const { stdout } = await docker(
            [
                'run', '--rm', '-v', `${TESTNET_DATA_VOLUME}:/data`, 'alpine:3.21',
                'sh', '-c', 'rm -rf "/data/$0" && if [ -z "$(ls -A /data)" ]; then echo empty; fi', spec.dataDir,
            ],
            { timeoutMs: 30 * 60_000 },
        );
        empty = /empty/.test(stdout);
        removed.volumes.push(`${TESTNET_DATA_VOLUME} (${spec.dataDir})`);
    } catch (err) {
        onLine(`  ${spec.dataDir} was not removed: ${err.message}`);
        left.volumes.push(`${TESTNET_DATA_VOLUME} (${spec.dataDir})`);
        return;
    }
    if (!empty) {
        onLine(
            (await present('container', twin.container))
                ? `Keeping ${TESTNET_DATA_VOLUME}: it still holds the ${twin.label} chain, for the ${twin.label} node.`
                : `Keeping ${TESTNET_DATA_VOLUME}: it still holds a ${twin.label} chain from before, though no ${twin.label} node is installed. ` +
                      `Installing that node picks it up again; uninstalling it then (without keeping data) deletes it.`,
        );
        return;
    }
    if (await present('container', twin.container)) return;
    await docker(['volume', 'rm', TESTNET_DATA_VOLUME], { timeoutMs: 60_000 }).catch((err) =>
        onLine(`  The empty ${TESTNET_DATA_VOLUME} was not removed: ${err.message}`),
    );
}

/**
 * Before a testnet miner starts: its node's args written afresh, and the node recreated if
 * they changed. Mining needs its gRPC listener, and on Testnet 14 --enable-unsynced-mining
 * (kaspad-args.js), which a node set up before that was added does not have yet.
 */
async function refreshTestnetNodeForMining(chain, onLine) {
    const spec = testnetSpec(chain);
    const args = writeTestnetArgsFile(loadTestnetNodeConfig(spec.chain));
    if (args.changed && (await containerState(spec.container)).running) {
        onLine?.(`Updating the ${spec.label} node's settings for mining (recreating it).`);
        renderTestnetPortsOverride(loadTestnetNodeConfig(spec.chain));
        await compose(['up', '-d', '--no-deps', '--force-recreate', spec.service], {
            onLine,
            profile: spec.profile,
            timeoutMs: 10 * 60_000,
        });
    }
}

/**
 * A unit that is not a compose service but still installs, switches and uninstalls like one
 * (Usernames: a tool image plus "is the indexer following its manifest"). It brings its
 * own `hooks` -- status(), install(onLine), setRunning(running, onLine), uninstall({keepData,
 * onLine}) -- and every lifecycle call below defers to them, so the panel's install overlay,
 * sidebar switch and uninstall card treat it exactly like any other app.
 */
export function registerUnit(key, unit) {
    UNITS[key] = unit;
}

/**
 * Every `up` here names every container the service owns, so compose has
 * nothing left to work out -- and is told not to.
 *
 * Belt and braces over having removed the depends_on that caused this:
 * installing the stratum bridge compiled kaspad from source and started it,
 * because compose treats "the bridge needs the node" as "start the node". A
 * service in this panel is started by somebody clicking its switch, and by
 * nothing else.
 */
const NO_DEPS = ['--no-deps'];

/** Installed means the container exists, whether or not it is running. */
export async function status(key) {
    const unit = unitFor(key);
    if (!unit) return null;

    if (unit.hooks) {
        const st = await unit.hooks.status();
        return { key, label: unit.label, tab: unit.tab ?? key, runnable: true, status: st.running ? 'running' : st.installed ? 'stopped' : 'absent', ...st };
    }

    // Something with no container is installed when its files are here.
    if (unit.runnable === false) {
        const installed = fs.existsSync(FIRMWARE_DIR) && fs.readdirSync(FIRMWARE_DIR).length > 0;
        return {
            key,
            label: unit.label,
            tab: unit.tab ?? key,
            runnable: false,
            installed,
            running: false,
            status: installed ? 'ready' : 'absent',
        };
    }

    const state = await containerState(unit.primary);
    return {
        key,
        label: unit.label,
        tab: unit.tab ?? key,
        runnable: true,
        installed: state.exists,
        running: state.running,
        status: state.status,
        health: state.health,
        // When it came up, so callers can show an uptime.
        startedAt: state.startedAt,
    };
}

export async function statusAll() {
    return Object.fromEntries(await Promise.all(Object.keys(UNITS).map(async (key) => [key, await status(key)])));
}

/**
 * Builds the images and creates the containers, and leaves them stopped.
 *
 * Installing is not starting. It used to end in `up -d`, so choosing to have
 * something on the machine also chose to run it -- which for the node means
 * hours of syncing and a disk filling up, decided by a button that said
 * Install. The switch is what starts things, and it is now the only thing that
 * does.
 */
export async function install(key, onLine = () => {}) {
    const unit = unitFor(key);
    if (!unit) throw new Error(`No such service: ${key}`);
    if (unit.hooks) return unit.hooks.install(onLine);
    return composeInstall(unit, onLine);
}

/** The compose half of install(), for a unit whose hooks also own compose services. */
export async function composeInstall(unit, onLine = () => {}) {
    // Some units generate config before their container is created (e.g. the
    // testnet node writes its --testnet args file).
    await unit.prepare?.(onLine);

    if (unit.buildable.length) {
        onLine(`Building ${unit.label}. The first time can take a while.`);
        await compose(['build', ...unit.buildable], { onLine, profile: unit.profile, timeoutMs: 120 * 60_000 });
    }
    onLine(`Creating the ${unit.label} container.`);
    await compose(['create', ...unit.services], { onLine, profile: unit.profile, timeoutMs: 20 * 60_000 });
    onLine(`${unit.label} is installed and switched off. Its switch in the sidebar starts it.`);
}

/**
 * Starts or stops. Never removes anything: a stopped service keeps its
 * container, its volumes and its image, and starting it again is immediate.
 */
export async function setRunning(key, running, onLine = () => {}) {
    const unit = unitFor(key);
    if (!unit) throw new Error(`No such service: ${key}`);
    if (unit.hooks) return unit.hooks.setRunning(running, onLine);
    return composeSetRunning(unit, running, onLine);
}

/** The compose half of setRunning(). */
export async function composeSetRunning(unit, running, onLine = () => {}) {
    if (running) {
        // Re-generate config on start too, so a settings change made while the
        // service was stopped takes effect (same reason `up -d` is used below).
        await unit.prepare?.(onLine, { starting: true });
        onLine(`Starting ${unit.label}.`);
        // `up -d` rather than `start`, so a container whose configuration
        // changed while it was stopped comes back with the new one.
        await compose(['up', '-d', ...NO_DEPS, ...unit.services], {
            onLine,
            profile: unit.profile,
            timeoutMs: 10 * 60_000,
        });
    } else {
        onLine(`Stopping ${unit.label}. Nothing is removed.`);
        await compose(['stop', ...unit.services], { onLine, profile: unit.profile, timeoutMs: 5 * 60_000 });
    }
}

/**
 * Removes everything this service owns, and says what it removed.
 *
 * `keepData` exists because "uninstall" means two things to two people: get rid
 * of the software, or get rid of all of it. The panel asks which, and the
 * volumes are the difference.
 */
export async function uninstall(key, { keepData = false, onLine = () => {} } = {}) {
    const unit = unitFor(key);
    if (!unit) throw new Error(`No such service: ${key}`);
    if (unit.hooks) return unit.hooks.uninstall({ keepData, onLine });
    // Something that owns files rather than containers removes its own.
    if (unit.uninstall) return unit.uninstall(onLine);
    return composeUninstall(unit, { keepData, onLine });
}

/**
 * Whether a container or volume is still on the machine. Only Docker saying
 * "no such" means gone: any other failure (the daemon not answering) is not
 * proof of anything, so it counts as still there.
 */
async function present(kind, name) {
    try {
        await docker([kind, 'inspect', name], { timeoutMs: 30_000 });
        return true;
    } catch (err) {
        return !/no such/i.test(`${err.stderr || ''} ${err.message || ''}`);
    }
}

/** The compose half of uninstall(). */
export async function composeUninstall(unit, { keepData = false, onLine = () => {} } = {}) {
    const removed = { containers: [], volumes: [], images: [] };

    // Which of its containers are here now: compose removes them first, so the by-name pass
    // below finds nothing, and the summary said 0 containers for every ordinary uninstall.
    const before = [];
    for (const name of unit.containers) if (await present('container', name)) before.push(name);

    onLine(`Removing the ${unit.label} containers.`);
    await compose(['rm', '-sf', ...unit.services], { onLine, profile: unit.profile, timeoutMs: 10 * 60_000 }).catch(
        (err) => onLine(`compose could not remove them cleanly: ${err.message}`),
    );
    // Anything compose missed, by name. A container created by an older version
    // of this stack is not in today's compose file but is still on the machine.
    // It only counts as removed when `docker rm` says so: one that is still
    // there means this uninstall did not happen, whatever the summary says.
    const left = { containers: [], volumes: [] };
    for (const name of unit.containers) {
        if (!(await present('container', name))) {
            if (before.includes(name)) removed.containers.push(name);
            continue;
        }
        await docker(['rm', '-f', name], { timeoutMs: 60_000 })
            .then(() => removed.containers.push(name))
            .catch((err) => {
                onLine(`  ${name} was not removed: ${err.message}`);
                left.containers.push(name);
            });
    }

    if (keepData) {
        onLine(`Keeping ${unit.volumes.length} volume${unit.volumes.length === 1 ? '' : 's'}: ${unit.data}.`);
    } else if (unit.removeData) {
        // Its data is part of a volume it shares (a testnet chain's folder): only that part goes.
        // Never under a container that is still there: the volume itself could not be removed
        // while in use, but a folder in it can, and kaspad's database would go from under it.
        if (left.containers.length) {
            onLine(`Keeping ${unit.data}: ${left.containers.join(', ')} could not be removed, and may still be using it. Uninstall again to finish.`);
            left.volumes.push(...unit.volumes);
        } else {
            await unit.removeData({ onLine, removed, left });
        }
    } else {
        for (const volume of unit.volumes) {
            // Never created (installed, never started) is already gone, not a failure.
            if (!(await present('volume', volume))) continue;
            onLine(`Deleting volume ${volume}. This is not recoverable.`);
            await docker(['volume', 'rm', volume], { timeoutMs: 60_000 })
                .then(() => removed.volumes.push(volume))
                .catch((err) => {
                    onLine(`  ${volume} was not removed: ${err.message}`);
                    left.volumes.push(volume);
                });
        }
    }

    // Stops here, before the images and before the caller puts the settings
    // back to their defaults: a service whose containers or data are still on
    // the machine is not uninstalled, and saying it was hid that until the
    // next install tripped over them.
    if (left.containers.length || left.volumes.length) {
        const what = [
            left.containers.length ? `container${left.containers.length === 1 ? '' : 's'} ${left.containers.join(', ')}` : null,
            left.volumes.length ? `volume${left.volumes.length === 1 ? '' : 's'} ${left.volumes.join(', ')}` : null,
        ]
            .filter(Boolean)
            .join(' and ');
        throw new Error(`${unit.label} was not fully removed: ${what} could not be deleted. Nothing else was changed; try Uninstall again.`);
    }

    const keep = new Set((await unit.keepTags?.().catch(() => [])) ?? []);
    for (const image of unit.images) {
        // Tagged by ref or version, so every tag of ours goes, and nothing that
        // is not ours is touched. A base image is named with its tag, so only
        // that one is listed; it may be shared with
        // something else on the machine: the check below and Docker's own
        // refusal keep it then.
        const { stdout } = await docker(['images', '--format', '{{.Repository}}:{{.Tag}}', image], {
            timeoutMs: 30_000,
        }).catch(() => ({ stdout: '' }));
        // `<none>`: an old pull the tag has moved off, which has no name to remove it by.
        for (const tag of stdout.split('\n').map((t) => t.trim()).filter((t) => t && !t.endsWith(':<none>'))) {
            // Mainnet and testnet build the same images (kaspad, kachat, bridge),
            // so a tag may still be what the other network's container runs.
            // Keep it then: removing it would leave that container unable to be
            // recreated until it is rebuilt.
            const users = await docker(['ps', '-aq', '--filter', `ancestor=${tag}`], { timeoutMs: 30_000 })
                .then((r) => r.stdout.trim())
                .catch(() => '');
            if (users) {
                onLine(`Keeping image ${tag}: another container (e.g. the testnet twin) still uses it.`);
                continue;
            }
            if (keep.has(tag)) {
                onLine(`Keeping image ${tag}: the other network's twin starts on it next.`);
                continue;
            }
            await docker(['image', 'rm', tag], { timeoutMs: 60_000 })
                .then(() => removed.images.push(tag))
                .catch((err) => onLine(`  ${tag} was not removed: ${err.message}`));
        }
    }

    unit.imagesRemoved?.(removed.images);
    if (!keepData && unit.dataEnv) updateEnvFile(unit.dataEnv);

    onLine(
        `${unit.label} removed: ${removed.containers.length} container(s), ${removed.volumes.length} volume(s), ` +
            `${removed.images.length} image(s). It can be installed again from its tab.`,
    );
    return removed;
}
