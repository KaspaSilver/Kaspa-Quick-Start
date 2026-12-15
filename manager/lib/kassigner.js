import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { CONF_DIR, STACK_LOCAL, hostPath } from './paths.js';
import { docker } from './dockerctl.js';
import { github } from './github.js';
import { writeFileAtomic } from './store.js';
import { jobs } from './jobs.js';
import { jobContext } from './jobcontext.js';

/**
 * KasSigner: an air-gapped signing device, not a service.
 *
 * Everything else in this stack is a container that runs. This is a tool that
 * writes firmware to a board over USB and then gets out of the way, so there is
 * nothing here to keep running and nothing to expose. "Switched on" means the
 * firmware has been fetched and checked, so a device can be set up offline
 * afterwards.
 *
 * The device holds keys. That shapes two decisions:
 *
 *   - only signed production images are offered. The unsigned set exists so a
 *     build can be reproduced and compared, which is not what flashing is for.
 *   - a download is never written to a board until its SHA-256 matches the hash
 *     the release notes publish. No hash, no flash, with no way to skip it from
 *     the panel.
 */

export const REPO = 'InKasWeRust/KasSigner';
const API = `https://api.github.com/repos/${REPO}`;
const ghHeaders = { Accept: 'application/vnd.github+json', 'User-Agent': 'kaspa-one-click-panel' };

export const STATE_FILE = path.join(CONF_DIR, 'kassigner.json');
export const FIRMWARE_DIR = path.join(CONF_DIR, 'kassigner-firmware');

/**
 * The boards the firmware is built for. Waveshare ships with two camera modules
 * and the autofocus one is mounted flipped, so it needs its own image; it is a
 * variant of the same board rather than a third board.
 */
// Order matters: this is the order the cards appear in.
export const BOARDS = {
    m5stack: {
        // The full CoreS3, the one with the camera. The CoreS3 SE looks the same
        // but has no camera, so it cannot scan and is no use as a signer.
        label: 'M5Stack CoreS3',
        blurb: 'The camera is built in. Not the CoreS3 SE, which has no camera. Its reset button doubles as the BOOT button when reflashing.',
        asset: 'm5stack',
        hashKey: 'M5Stack',
        downloadMode: 'with it plugged in, hold the reset button for two to three seconds, until the small green light comes on, then let go',
        buy: {
            url: 'https://shop.m5stack.com/products/m5stack-cores3-esp32s3-iotdevelopment-kit',
            label: 'M5Stack store',
        },
    },
    // The same Waveshare board twice, because the camera module decides the
    // image. The autofocus one is mounted flipped and needs its own build, so
    // guessing between them would leave somebody with an upside-down scanner on
    // a device whose whole job is reading QR codes.
    waveshare: {
        label: 'Waveshare ESP32-S3-Touch-LCD-2',
        blurb: 'A 2 inch touch screen, with an OV5640 camera module on its connector.',
        asset: 'waveshare',
        hashKey: 'Waveshare',
        downloadMode: 'unplug it, hold its BOOT button, plug it back in and let go',
        buy: { url: 'https://www.waveshare.com/esp32-s3-touch-lcd-2.htm', label: 'Waveshare store' },
    },
    'waveshare-af': {
        label: 'Waveshare, autofocus camera',
        blurb: 'The same board with the autofocus module. It is mounted the other way up, so it gets its own firmware.',
        asset: 'waveshare-af',
        hashKey: 'Waveshare-AF',
        downloadMode: 'unplug it, hold its BOOT button, plug it back in and let go',
        buy: { url: 'https://www.waveshare.com/esp32-s3-touch-lcd-2.htm', label: 'Waveshare store' },
    },
    // From v1.1.0. A different chip, which the firmware only runs on at revision v1.x (flash()
    // checks it), and which upstream writes without esptool's stub loader.
    p4: {
        label: 'Waveshare ESP32-P4-WIFI6-Touch-LCD-3.5',
        blurb: 'A 3.5 inch touch screen with its camera built in. Chip revision v1.x only: on a board with a v3.x chip the firmware stops at boot.',
        asset: 'p4',
        chip: 'esp32p4',
        noStub: true,
        downloadMode: 'switch it off (unplugging alone does not, it has a battery), hold its BOOT button, plug it in and let go',
        buy: { url: 'https://www.waveshare.com/esp32-p4-wifi6-touch-lcd-3.5.htm', label: 'Waveshare store' },
    },
};

/** The board an asset name belongs to. */
const boardOf = (asset) => Object.values(BOARDS).find((b) => b.asset === asset);

/** Which image, and where it is written. Straight from the project's README. */
export const IMAGES = {
    // A blank or unknown board gets the lot: bootloader, partition table, app.
    full: { suffix: '-full', offset: '0x0', label: 'complete firmware' },
    // An already-set-up board only needs the application replaced.
    app: { suffix: '', offset: '0x10000', label: 'application only' },
};

const readState = () => {
    try {
        return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    } catch {
        return { enabled: false, release: null, verifiedAt: null, images: {} };
    }
};
const writeState = (s) => {
    fs.mkdirSync(CONF_DIR, { recursive: true });
    writeFileAtomic(STATE_FILE, `${JSON.stringify(s, null, 2)}\n`);
};

export const loadState = readState;

/** The boards the downloaded release has firmware for; every board before anything is downloaded. */
export function availableBoards(state = readState()) {
    const have = Object.keys(state.images ?? {});
    if (!have.length) return BOARDS;
    return Object.fromEntries(Object.entries(BOARDS).filter(([, b]) => have.includes(`${b.asset}:full`)));
}

// ------------------------------------------------------------- upstream ----

/**
 * Pulls the published SHA-256 table out of a release's notes, up to v1.0.7.
 *
 * The notes group the twelve hashes under Signed/Unsigned and then App-only/
 * Full-flash, with one board per line. Nothing machine readable is published
 * alongside them, so the table is read as it is written.
 */
export function parseHashes(body) {
    const out = {};
    let signed = null;
    let kind = null;

    for (const raw of String(body || '').split('\n')) {
        const line = raw.trim();
        if (/^\*\*Signed\*\*/i.test(line)) signed = true;
        else if (/^\*\*Unsigned\*\*/i.test(line)) signed = false;
        else if (/^App-only/i.test(line)) kind = 'app';
        else if (/^Full-flash/i.test(line)) kind = 'full';

        const m = /^([A-Za-z0-9-]+):\s+([0-9a-f]{64})$/.exec(line);
        if (m && signed !== null && kind) {
            out[`${signed ? 'signed' : 'unsigned'}:${kind}:${m[1]}`] = m[2];
        }
    }
    return out;
}

/**
 * From v1.1.0 the notes carry one hash, of the release's SHA256SUMS file, on a line of its own
 * (`KasSigner v1.1.1 SHA256SUMS <hash>`), and that file lists every other one. The same line is
 * signed by the project's release address in KasSg<digits>.txt; that signature is not checked
 * here, which leaves this exactly as strong as the notes-table check before it.
 */
export function parseSumsHash(body) {
    return /^KasSigner v\S+ SHA256SUMS ([0-9a-f]{64})\s*$/m.exec(String(body || ''))?.[1] ?? null;
}

/** `<sha256>  <file>` lines, as sha256sum writes them. */
export function parseSums(text) {
    const out = {};
    for (const line of String(text).split('\n')) {
        const m = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line.trim());
        if (m) out[m[2]] = m[1];
    }
    return out;
}

let releaseCache = { at: 0, value: null };
const RELEASE_CACHE_MS = 10 * 60_000;

export async function listReleases({ force = false } = {}) {
    if (!force && releaseCache.value && Date.now() - releaseCache.at < RELEASE_CACHE_MS) return releaseCache.value;

    const res = await github(`${API}/releases?per_page=20`);
    if (!res.ok) {
        throw new Error(`GitHub returned ${res.status}${res.status === 403 ? ' (rate limit, try again shortly)' : ''}`);
    }
    const value = (await res.json())
        .filter((r) => !r.draft)
        .map((r) => ({
            tag: r.tag_name,
            prerelease: Boolean(r.prerelease),
            publishedAt: r.published_at,
            hashes: parseHashes(r.body),
            sumsHash: parseSumsHash(r.body),
            assets: Object.fromEntries(r.assets.map((a) => [a.name, a.browser_download_url])),
        }));

    releaseCache = { at: Date.now(), value };
    return value;
}

export async function findRelease(tag) {
    const releases = await listReleases();
    const wanted = tag ? releases.find((r) => r.tag === tag) : releases.find((r) => !r.prerelease) ?? releases[0];
    if (!wanted) throw new Error(`No KasSigner release found${tag ? ` for ${tag}` : ''}.`);
    return wanted;
}

// ------------------------------------------------------------- firmware ----

// v1.1.0 on puts the version in the name: kassigner-1.1.1-m5stack-full.bin.
const assetName = (release, board, image) =>
    release.sumsHash
        ? `kassigner-${release.tag.replace(/^v/, '')}-${board}${IMAGES[image].suffix}.bin`
        : `kassigner-${board}${IMAGES[image].suffix}.bin`;
const localPath = (release, board, image) => path.join(FIRMWARE_DIR, release.tag, assetName(release, board, image));

const sha256 = (file) =>
    new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        fs.createReadStream(file)
            .on('data', (d) => hash.update(d))
            .on('end', () => resolve(hash.digest('hex')))
            .on('error', reject);
    });

/**
 * Every published hash of a release, by file name, and the images that are to be fetched.
 *
 * Up to v1.0.7 both come from the notes, and both images of every board are fetched. From
 * v1.1.0 SHA256SUMS is downloaded and used only if its own hash is the one in the notes, and only
 * the full images are fetched: upstream updates a unit by writing the full image again, and its
 * app-only images are for a unit locked with its owner's key, which has to sign them first.
 */
async function releaseFiles(release, onLine = () => {}) {
    const boards = Object.values(BOARDS).filter((b) => release.assets[assetName(release, b.asset, 'full')]);
    if (!release.sumsHash) {
        const hashes = {};
        for (const b of boards) {
            for (const image of Object.keys(IMAGES)) {
                const expected = release.hashes[`signed:${image}:${b.hashKey}`];
                if (expected) hashes[assetName(release, b.asset, image)] = expected;
            }
        }
        return { hashes, boards, images: Object.keys(IMAGES), source: 'the release notes' };
    }

    const url = release.assets.SHA256SUMS;
    if (!url) throw new Error(`${release.tag} names a SHA256SUMS hash in its notes but has no SHA256SUMS file.`);
    onLine('Downloading SHA256SUMS...');
    const res = await fetch(url, { headers: { 'User-Agent': ghHeaders['User-Agent'] }, signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`SHA256SUMS download failed with ${res.status}.`);
    const text = Buffer.from(await res.arrayBuffer());
    const actual = crypto.createHash('sha256').update(text).digest('hex');
    if (actual !== release.sumsHash) {
        throw new Error(
            `SHA256SUMS does not match the hash in the release notes. Expected ${release.sumsHash.slice(0, 16)}…, ` +
                `got ${actual.slice(0, 16)}…. Nothing was downloaded or written to any device.`,
        );
    }
    onLine('SHA256SUMS verified against the release notes.');
    return { hashes: parseSums(text.toString('utf8')), boards, images: ['full'], source: 'SHA256SUMS' };
}

/**
 * Fetches one image and checks it against the published hash.
 *
 * A file that does not match is deleted rather than kept: leaving it on disk
 * invites a later run from finding it, assuming it is fine because it is there,
 * and writing it to a device that holds keys.
 */
export async function fetchImage(release, files, boardAsset, image, onLine = () => {}) {
    const name = assetName(release, boardAsset, image);
    const expected = files.hashes[name];
    if (!expected) {
        throw new Error(`${release.tag} does not publish a hash for ${name}, so it will not be used.`);
    }

    const file = localPath(release, boardAsset, image);
    if (fs.existsSync(file) && (await sha256(file)) === expected) {
        onLine(`${path.basename(file)} already here and verified.`);
        return { file, sha256: expected, cached: true };
    }

    const url = release.assets[name];
    if (!url) throw new Error(`${release.tag} has no ${name}.`);

    onLine(`Downloading ${name}...`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const res = await fetch(url, { headers: { 'User-Agent': ghHeaders['User-Agent'] }, signal: AbortSignal.timeout(300_000) });
    if (!res.ok) throw new Error(`Download failed with ${res.status}.`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));

    const actual = await sha256(file);
    if (actual !== expected) {
        fs.unlinkSync(file);
        throw new Error(
            `${name} does not match the hash in ${files.source}. Expected ${expected.slice(0, 16)}…, ` +
                `got ${actual.slice(0, 16)}…. The file has been deleted and nothing was written to any device.`,
        );
    }
    onLine(`${path.basename(file)} verified against ${files.source}.`);
    return { file, sha256: actual, cached: false };
}

// When KasSigner was last switched off, in this run of the panel. See prepare().
let switchedOffAt = 0;

/** When the job running this was asked for: when it was queued, not when it started. */
function askedTime() {
    const id = jobContext.getStore()?.id;
    const queued = id && jobs.current?.id === id ? Date.parse(jobs.current.queuedAt) : NaN;
    return Number.isFinite(queued) ? queued : Date.now();
}

/** Fetches and verifies every image for every board, which is what "on" means. */
export async function prepare(tag, onLine = () => {}) {
    const askedAt = askedTime();
    const release = await findRelease(tag);
    onLine(`KasSigner ${release.tag}, published ${new Date(release.publishedAt).toLocaleDateString()}.`);

    const files = await releaseFiles(release, onLine);
    if (!files.boards.length) throw new Error(`${release.tag} has no firmware for any board this panel knows.`);

    const images = {};
    // What a unit shows as "Hash:" on its boot screen: the app image's, even after writing the full one.
    const bootHashes = {};
    for (const b of files.boards) {
        for (const image of files.images) {
            const r = await fetchImage(release, files, b.asset, image, onLine);
            images[`${b.asset}:${image}`] = { sha256: r.sha256, file: r.file };
        }
        const app = release.sumsHash && files.hashes[assetName(release, b.asset, 'app')];
        if (app) bootHashes[b.asset] = app;
    }

    // Switched off after this was asked for: the download is kept, but it must not switch
    // KasSigner back on behind the owner's back.
    const off = switchedOffAt >= askedAt;
    const state = { ...readState(), enabled: !off, release: release.tag, verifiedAt: new Date().toISOString(), images, bootHashes };
    writeState(state);
    onLine(`All ${Object.keys(images).length} images verified.${off ? '' : ' A device can be set up now.'}`);
    if (off) onLine('KasSigner was switched off after this was asked for, so it stays off. Switch it on to use these images.');
    return state;
}

/**
 * Re-checks every firmware file on disk against the hashes GitHub publishes.
 *
 * The hashes are fetched again rather than read back out of kassigner.json. A
 * file and a hash written at the same moment agree with each other by
 * construction, so comparing those two proves only that the disk has not
 * rotted. Asking GitHub again is what makes this a check: it catches a file
 * altered since it was fetched, and a release re-cut under the same tag.
 *
 * What it establishes is narrow and worth stating plainly: that the bytes here
 * are the bytes this project published. Not that the firmware is good. The
 * unsigned images exist for that -- they are what a build from source is
 * compared against -- and their hashes are printed here for anyone doing it.
 */
export async function verify(tag = null, onLine = () => {}) {
    const state = readState();
    const wanted = tag ?? state.release;
    if (!wanted) throw new Error('No firmware has been fetched yet, so there is nothing to check.');

    onLine(`Asking GitHub for the release notes of ${wanted}, rather than trusting the copy here.`);
    await listReleases({ force: true });
    const release = await findRelease(wanted);
    onLine(`${release.tag}, published ${new Date(release.publishedAt).toLocaleDateString()}.`);
    const files = await releaseFiles(release, onLine);
    onLine('');

    const results = [];
    for (const board of files.boards) {
        for (const image of files.images) {
            const name = assetName(release, board.asset, image);
            const file = localPath(release, board.asset, image);
            const expected = files.hashes[name] ?? null;

            if (!expected) {
                onLine(`- ${name}: ${files.source} publishes no hash for it. It would not be flashed.`);
                results.push({ name, status: 'no-hash' });
                continue;
            }
            if (!fs.existsSync(file)) {
                onLine(`- ${name}: not downloaded here.`);
                results.push({ name, status: 'missing', expected });
                continue;
            }

            const actual = await sha256(file);
            const ok = actual === expected;
            onLine(`${ok ? 'OK  ' : 'BAD '} ${name}`);
            onLine(`      published ${expected}`);
            onLine(`      on disk   ${actual}`);
            results.push({ name, status: ok ? 'ok' : 'mismatch', expected, actual });
        }
    }

    const checked = results.filter((r) => r.status === 'ok' || r.status === 'mismatch');
    const sumsLine = release.sumsHash ? 'SHA256SUMS, checked against the hash in the release notes' : 'the release notes';
    const bad = results.filter((r) => r.status === 'mismatch');

    onLine('');
    if (bad.length) {
        onLine(`${bad.length} of ${checked.length} files do NOT match what ${release.tag} publishes in ${sumsLine}.`);
        onLine('Do not flash a device from this machine until that is explained. Switching KasSigner');
        onLine('off and on again downloads them afresh.');
    } else if (checked.length) {
        onLine(`All ${checked.length} files match the hashes published for ${release.tag} in ${sumsLine}.`);
    } else {
        onLine('Nothing to check: no firmware has been downloaded yet.');
    }

    // The reference for anyone reproducing the build themselves, which is the
    // only check that says anything about the source rather than the bytes.
    const unsigned = Object.entries(release.hashes).filter(([key]) => key.startsWith('unsigned:'));
    if (unsigned.length) {
        onLine('');
        onLine('The same release publishes unsigned hashes. Build the firmware from source at');
        onLine(`${REPO}@${release.tag} and compare against these -- that is what checks the code,`);
        onLine('where everything above only checks the download:');
        for (const [key, value] of unsigned) onLine(`  ${key.replace('unsigned:', '')}  ${value}`);
    }
    if (release.sumsHash) {
        onLine('');
        onLine(`The line in the notes that carries SHA256SUMS's hash is signed by the project's release address, in`);
        onLine(`KasSg${release.tag.replace(/\D/g, '')}.txt. Checking that signature (on a KasSigner unit or kassigner.org) is what ties`);
        onLine('the list to the project rather than to this GitHub page. Every file of the release can also be');
        onLine(`rebuilt from ${REPO}@${release.tag} and compared byte for byte, which is what checks the code:`);
        onLine('Rebuild and compare, below, does that here.');
    }

    onLine('');
    onLine('This proves the bytes here are the bytes the project published. It does not');
    onLine('prove the firmware is good, and no hash can.');

    return { tag: release.tag, results, ok: bad.length === 0 && checked.length > 0 };
}

// ------------------------------------------------------------- rebuild ----

const GIT_URL = `https://github.com/${REPO}.git`;
// A buildx builder of its own, removed afterwards: the build unpacks the Rust and ESP-IDF
// toolchains (tens of GB), and removing the builder takes all of that cache with it instead of
// leaving it in Docker's own, where it would sit until someone pruned everything.
const BUILDER = 'kqs-kassigner-rebuild';
// From the project's REPRODUCIBLE.md: 15 GB free was not enough on GitHub's runner, 37 GB was.
const SPACE_WANTED = 40 * 1024 ** 3;
const BUILD_MS = 6 * 60 * 60_000;

/** The commit a release tag points at, followed through an annotated tag. */
async function tagCommit(tag) {
    const res = await github(`${API}/git/ref/tags/${encodeURIComponent(tag)}`);
    if (!res.ok) throw new Error(`GitHub has no tag ${tag} (${res.status}).`);
    let obj = (await res.json()).object;
    if (obj?.type === 'tag') {
        const t = await github(`${API}/git/tags/${obj.sha}`);
        if (!t.ok) throw new Error(`Could not read the tag ${tag} (${t.status}).`);
        obj = (await t.json()).object;
    }
    if (!/^[0-9a-f]{40}$/.test(obj?.sha ?? '')) throw new Error(`Could not tell which commit ${tag} is.`);
    return obj.sha;
}

/** Free space where the stack lives, which is usually the disk Docker builds on too. */
function freeSpace() {
    try {
        const st = fs.statfsSync(STACK_LOCAL);
        return st.bavail * st.bsize;
    } catch {
        return null;
    }
}

/**
 * Removes the build's own builder, and with it the build cache. Never refused, cancelled or not.
 * buildx keeps its list of builders in this container's home folder, which a panel update
 * replaces, so the builder's container and its cache volume are also removed by name: Docker's
 * docker-container driver calls them buildx_buildkit_<name>0 and buildx_buildkit_<name>0_state.
 */
async function removeBuilder() {
    const quiet = (args) => jobContext.exit(() => docker(args, { timeoutMs: 10 * 60_000 })).catch(() => {});
    await quiet(['buildx', 'rm', '--force', BUILDER]);
    await quiet(['rm', '-f', `buildx_buildkit_${BUILDER}0`]);
    await quiet(['volume', 'rm', '-f', `buildx_buildkit_${BUILDER}0_state`]);
}

/**
 * Rebuilds a release from its source and compares every file with the release's SHA256SUMS.
 *
 * verify() shows that the bytes here are the bytes the project published. This shows that what
 * it published is what its source builds: the check KasSigner's REPRODUCIBLE.md describes, the
 * same Docker build at the release's tag, done here instead of by hand. From v1.1.0 releases ship
 * unsigned images and SHA256SUMS covers every file, the images this panel flashes included, so a
 * full match means the firmware written to a device is the code at that tag.
 */
export async function rebuildCheck(tag = null, onLine = () => {}) {
    const state = readState();
    // The newest release unless one is named: asked of GitHub now, not read from what was
    // downloaded here, which may be an older one.
    await listReleases({ force: true });
    const release = await findRelease(tag);
    if (state.release && state.release !== release.tag) {
        onLine(`The firmware downloaded here is ${state.release}; this checks ${release.tag}, the newest. Fetch ${release.tag} under Updates to flash what this checks.`);
    }
    if (!release.sumsHash) {
        throw new Error(`${release.tag} came before reproducible releases. Rebuilding works from v1.1.0, whose SHA256SUMS lists every file the build makes.`);
    }
    onLine(`KasSigner ${release.tag}, published ${new Date(release.publishedAt).toLocaleDateString()}.`);
    const files = await releaseFiles(release, onLine);
    const commit = await tagCommit(release.tag);
    onLine(`${release.tag} is commit ${commit}.`);

    const free = freeSpace();
    if (free !== null && free < SPACE_WANTED) {
        onLine(`Only ${Math.floor(free / 1024 ** 3)} GB is free here, and the build needs about 40 GB while it runs. It may run out of space.`);
    }
    const arch = await docker(['info', '--format', '{{.Architecture}}'], { timeoutMs: 30_000 }).then((r) => r.stdout.trim(), () => '');
    if (arch && !/^(x86_64|amd64)$/.test(arch)) {
        onLine(`This machine is ${arch}. The build is for linux/amd64 on every machine, so here it runs emulated: much slower, and only if Docker can run amd64 programs (QEMU).`);
    }

    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'kassigner-rebuild-'));
    const t0 = Date.now();
    try {
        await removeBuilder();
        onLine('Making a build space of its own, so the toolchains it unpacks go when it is done.');
        await docker(['buildx', 'create', '--name', BUILDER, '--driver', 'docker-container'], { onLine, timeoutMs: 5 * 60_000 });
        onLine(`Building ${REPO} at ${release.tag} for linux/amd64, as the project's REPRODUCIBLE.md says. This takes a long time: often an hour or more.`);
        await docker(
            [
                'buildx', 'build', '--builder', BUILDER, '--platform', 'linux/amd64',
                '-f', 'release/Dockerfile', '--output', `type=local,dest=${out}`, `${GIT_URL}#${release.tag}`,
            ],
            { onLine, timeoutMs: BUILD_MS },
        );
    } finally {
        onLine('Removing the build space and its cache.');
        await removeBuilder();
    }
    const minutes = Math.round((Date.now() - t0) / 60_000);

    let built;
    let signLine = '';
    try {
        built = parseSums(fs.readFileSync(path.join(out, 'SHA256SUMS'), 'utf8'));
        signLine = fs.readFileSync(path.join(out, 'SIGN.TXT'), 'utf8').trim();
    } catch (err) {
        fs.rmSync(out, { recursive: true, force: true });
        throw new Error(`The build finished without the SHA256SUMS it should write (${err.message}).`);
    }
    fs.rmSync(out, { recursive: true, force: true });

    onLine('');
    onLine(`Built in ${minutes} min. Comparing with the SHA256SUMS ${release.tag} publishes:`);
    const names = [...new Set([...Object.keys(files.hashes), ...Object.keys(built)])].sort();
    const results = names.map((name) => {
        const published = files.hashes[name] ?? null;
        const rebuilt = built[name] ?? null;
        const status = !published ? 'extra' : !rebuilt ? 'missing' : published === rebuilt ? 'ok' : 'mismatch';
        onLine(`${{ ok: 'OK  ', mismatch: 'BAD ', missing: 'MISS', extra: 'NEW ' }[status]} ${name}`);
        if (status !== 'ok') {
            onLine(`      published ${published ?? '(not in the release)'}`);
            onLine(`      rebuilt   ${rebuilt ?? '(not made by the build)'}`);
        }
        return { name, status };
    });
    const expectedLine = `KasSigner ${release.tag} SHA256SUMS ${release.sumsHash}`;
    const signOk = signLine === expectedLine;
    const bad = results.filter((r) => r.status !== 'ok');
    const ok = !bad.length && signOk;

    onLine('');
    if (ok) {
        onLine(`All ${results.length} files are identical, byte for byte. The firmware ${release.tag} publishes is what its source at ${commit.slice(0, 12)} builds,`);
        onLine(`and the rebuilt SIGN.TXT is the line the release notes carry: ${expectedLine}`);
    } else {
        onLine(`${bad.length} of ${results.length} files differ${signOk ? '' : ', and the rebuilt SIGN.TXT is not the line in the release notes'}.`);
        onLine('Do not flash a device from this release until that is explained. A difference can also mean an input');
        onLine("of the build is not pinned: KasSigner's REPRODUCIBLE.md asks for any difference to be reported.");
    }

    const rebuild = { tag: release.tag, commit, at: new Date().toISOString(), ok, minutes, files: results.length, differ: bad.map((r) => r.name), signOk };
    writeState({ ...readState(), rebuild });
    // Failed, so the Update Queue's history says so too; the log above has the details.
    if (!ok) throw new Error(`The rebuild of ${release.tag} does not match what the release publishes.`);
    return rebuild;
}

/** A rebuild cut off by a panel restart leaves its builder behind: removed at the next start. */
export async function removeLeftoverBuilder() {
    await removeBuilder();
}

/**
 * Removes everything KasSigner has put on this machine.
 *
 * It is not a container, which is why it was missed when the other services got
 * an uninstall -- but "not a container" is not "nothing to remove". It leaves
 * tens of megabytes of firmware, a state file recording what was verified and
 * when, and an image built once for flashing over USB.
 */
export async function uninstall(onLine = () => {}) {
    const removed = { firmware: 0, bytes: 0, image: false };

    if (fs.existsSync(FIRMWARE_DIR)) {
        // Counted before deleting, so the log can say what went rather than
        // that something did.
        for (const release of fs.readdirSync(FIRMWARE_DIR)) {
            const dir = path.join(FIRMWARE_DIR, release);
            for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.bin'))) {
                removed.bytes += fs.statSync(path.join(dir, file)).size;
                removed.firmware += 1;
            }
        }
        fs.rmSync(FIRMWARE_DIR, { recursive: true, force: true });
        onLine(`Deleted ${removed.firmware} firmware file(s), ${(removed.bytes / 1e6).toFixed(0)} MB.`);
    } else {
        onLine('No firmware was downloaded.');
    }
    if (fs.existsSync(FACTORY_DIR)) {
        fs.rmSync(FACTORY_DIR, { recursive: true, force: true });
        onLine('Deleted the factory firmware kept for restoring a board.');
    }

    try {
        await docker(['image', 'rm', '-f', ESPTOOL_IMAGE], { timeoutMs: 60_000 });
        removed.image = true;
        onLine('Removed the flashing tool image.');
    } catch {
        onLine('The flashing tool image was not here.');
    }

    try {
        fs.rmSync(STATE_FILE, { force: true });
    } catch {
        /* nothing recorded */
    }
    onLine('KasSigner is back to how it was before it was set up.');

    // A device already flashed keeps working. Nothing here reaches it, and
    // somebody uninstalling the panel's copy of the firmware should not be left
    // wondering about the board in their hand.
    onLine('Any device you have already flashed is unaffected.');
    return removed;
}

export function disable() {
    switchedOffAt = Date.now();
    writeState({ ...readState(), enabled: false });
}

// --------------------------------------------------------------- device ----

/**
 * Serial ports the host can see.
 *
 * The manager is in a container, so it cannot look at the host's devices
 * directly. Bind-mounting /dev into a throwaway container is how everything
 * else in here reaches the host, and it works for this too. /dev/serial/by-id
 * is what identifies a board: the symlink names carry the USB manufacturer and
 * product, so an ESP32-S3 announces itself without needing to parse sysfs,
 * which Docker overlays with its own anyway.
 */
export async function detectDevices() {
    try {
        const { stdout } = await docker(
            [
                'run',
                '--rm',
                '-v',
                '/dev:/dev:ro',
                'alpine:3.21',
                'sh',
                '-c',
                // `exit 0` at the end on purpose: with nothing plugged in both
                // globs fail and the shell would exit non-zero, turning "no
                // device yet" into an error when it is the expected state.
                'ls -l /dev/serial/by-id/ 2>/dev/null; echo "---"; ls /dev/ttyACM* /dev/ttyUSB* 2>/dev/null; exit 0',
            ],
            { timeoutMs: 30_000 },
        );

        const [byIdBlock, plainBlock] = stdout.split('---');
        const devices = new Map();

        for (const line of (byIdBlock || '').split('\n')) {
            // "usb-Espressif_USB_JTAG_serial_debug_unit_XX-if00 -> ../../ttyACM0"
            const m = /(\S+)\s+->\s+.*\/(tty\w+)/.exec(line);
            if (!m) continue;
            const id = m[1];
            devices.set(`/dev/${m[2]}`, {
                port: `/dev/${m[2]}`,
                id,
                // The board is inferred from what the USB descriptor says, which
                // is a hint for the UI, not something the flash depends on.
                looksLikeEsp32: /espressif|usb.?jtag|cp210|ch34|ch910|silicon.?labs/i.test(id),
            });
        }
        for (const line of (plainBlock || '').split('\n')) {
            const port = line.trim();
            if (port && !devices.has(port)) devices.set(port, { port, id: null, looksLikeEsp32: null });
        }

        return [...devices.values()];
    } catch (err) {
        throw new Error(`Could not look at the host's USB ports: ${err.message}`);
    }
}

// ---------------------------------------------------------------- flash ----

export const ESPTOOL_IMAGE = 'kaspa-one-click/esptool:1';

/** Builds the little esptool image, once. */
export async function ensureEsptool(onLine = () => {}) {
    try {
        await docker(['image', 'inspect', ESPTOOL_IMAGE], { timeoutMs: 30_000 });
        return;
    } catch {
        /* not built yet */
    }
    onLine('Building the flashing tool (once)...');
    // The build context is read by the docker CLI, which is in this container,
    // so it takes the local path. The volume mount below is resolved by the
    // daemon instead and has to be the host's. Mixing them up is the easiest
    // way to break this stack, which is why paths.js keeps them apart.
    await docker(['build', '-t', ESPTOOL_IMAGE, path.join(STACK_LOCAL, 'kassigner')], {
        onLine,
        timeoutMs: 15 * 60_000,
    });
}

const PORT_RE = /^\/dev\/tty(ACM|USB)\d+$/;

/**
 * Writes an image to a board.
 *
 * The port is checked against a strict pattern before it reaches a command
 * line: it arrives from a browser, and everything else here treats it as
 * untrusted. The image is re-hashed immediately beforehand, so a file that
 * changed after it was verified cannot be written.
 */
export async function flash({ port, board, image = 'full', onLine = () => {} }) {
    if (!PORT_RE.test(port)) throw new Error(`"${port}" is not a serial port this can write to.`);

    const state = readState();
    const entry = state.images?.[`${board}:${image}`];
    if (!entry) throw new Error('That firmware has not been downloaded yet. Switch KasSigner on first.');

    const actual = await sha256(entry.file);
    if (actual !== entry.sha256) {
        throw new Error('The firmware on disk no longer matches the hash it was verified against. Nothing was written.');
    }

    const { offset, label } = IMAGES[image];
    const target = boardOf(board);
    const notReady = (what) =>
        new Error(
            `${what} Put it in download mode: ${target?.downloadMode ?? 'hold its BOOT button while plugging it in'}. ` +
                'Then Scan and Write firmware again. Nothing was written.',
        );

    // Which board this is, by name: a reset can bring it back as another port.
    const id = (await detectDevices()).find((d) => d.port === port)?.id ?? null;
    if (!id && !(await findBoard(null, port))) throw notReady(`${port} is not there any more.`);

    await ensureEsptool(onLine);

    const esptool = (at, args) => [
        'run',
        '--rm',
        '--device',
        `${at}:${at}`,
        '-v',
        `${hostPath('conf/kassigner-firmware')}:/fw:ro`,
        ESPTOOL_IMAGE,
        // `python -m esptool`, which is how the project's own README
        // invokes it. The package installs `esptool.py`, not `esptool`.
        'python',
        '-m',
        'esptool',
        '--chip',
        target?.chip ?? 'esp32s3',
        ...(target?.noStub ? ['--no-stub'] : []),
        '--port',
        at,
        ...args,
    ];

    // Reaching the chip first, with nothing written, the way restoreFactory does. A board running
    // KasSigner has closed its USB port, and resetting it from here can fail outright ("Protocol
    // error") or bring it back on another port; a board already in download mode answers as it is.
    onLine('Connecting to the board. This changes nothing on it.');
    const reached = await reachBoard({ id, port, esptool, command: 'read_mac', onLine });
    if (!reached) throw notReady('The board did not answer: it is not in download mode, and a running KasSigner keeps its USB port closed.');
    port = reached.port;

    // The P4 image begins with 0x2000 bytes of 0xFF, so esptool finds no header there to check
    // the chip revision against and writes it to any P4. The firmware runs on v1.x only (its
    // header says min v1.0, max v1.99); the connect above printed which one this is.
    if (target?.chip === 'esp32p4') {
        const rev = /ESP32-P4[^\n]*?revision v(\d+)\.(\d+)/i.exec(reached.stdout);
        if (!rev) throw new Error('Could not read which ESP32-P4 revision this board is, so nothing was written.');
        if (rev[1] !== '1') {
            throw new Error(
                `This board is an ESP32-P4 revision v${rev[1]}.${rev[2]}. KasSigner's P4 firmware runs on revision v1.x only, ` +
                    'so it would not start on this one. Nothing was written.',
            );
        }
    }

    onLine('');
    onLine(`Writing the ${label} for ${target?.label ?? board} to ${port} at ${offset}.`);
    onLine(`SHA-256 ${actual}`);
    try {
        // no_reset: the check above left it in download mode, and a reset here could drop the port.
        await docker(
            esptool(port, ['--before', 'no_reset', '--baud', '460800', 'write_flash', offset, `/fw/${path.relative(FIRMWARE_DIR, entry.file)}`]),
            { onLine: withoutTraceback(onLine), timeoutMs: 20 * 60_000 },
        );
    } catch (err) {
        // esptool checks the board's eFuses before it writes anything. A unit locked with the
        // KasSigner eFuse runbook refuses here, and writing again would only refuse again.
        if (LOCKED_RE.test(esptoolOutput(err))) {
            throw new Error(
                'This board has Secure Boot burned into its eFuses (the KasSigner eFuse runbook), so esptool will not ' +
                    'write over its bootloader. A locked unit only takes firmware signed with its owner\'s key, which ' +
                    'this panel cannot write. Nothing was written.',
            );
        }
        throw new Error(
            `The write stopped: ${lastLine(err.message)}. The board may be half written, which is harmless: put it in ` +
                `download mode (${target?.downloadMode ?? 'hold its BOOT button while plugging it in'}), Scan, and write again.`,
        );
    }

    onLine('Done. The board reboots into the firmware on its own.');
    onLine('A released build closes its USB port a second or two after booting. That is the firmware working, not a failed write.');
    const boot = state.bootHashes?.[board];
    if (boot) {
        onLine('');
        onLine(`At every boot the unit shows the hash of its own firmware for three seconds. It should read`);
        onLine(`  Hash: ${boot.slice(0, 8)}...${boot.slice(-8)}`);
        onLine('If it does not, do not use the unit.');
    }
    return { ok: true, port, board, image, sha256: actual };
}

// -------------------------------------------------------------- factory ----

/**
 * The software a board came with, for putting it back the way it was bought.
 *
 * M5Stack publishes its factory demo through M5Burner, whose catalogue gives a
 * download and no hash. So the file is pinned here with the SHA-256 it had when
 * this was added, and the same rule as the KasSigner images applies: no match,
 * nothing written. If M5Stack replaces the file, restoring stops until someone
 * has looked at the new one, which is the right failure for a tool that erases
 * a board.
 *
 * Only the M5Stack board so far. Waveshare does not publish its factory image
 * anywhere a hash could be pinned against.
 */
export const FACTORY = {
    m5stack: {
        label: 'M5Stack CoreS3',
        name: 'CoreS3 UserDemo v0.12',
        publisher: 'M5Stack, through M5Burner',
        publishedAt: '2026-06-04',
        url: 'https://m5burner-cdn.m5stack.com/firmware/814dba58deaf2918cc19b8088e3f602f.bin',
        file: 'm5stack-cores3-userdemo-v0.12.bin',
        sha256: 'b85af8bd116897ee71e00b5111b8b5643754f18990fcf322bd15638f98a6c5ea',
    },
};

// Beside the KasSigner firmware rather than in it: a firmware folder with
// anything in it is what counts as KasSigner being installed (lifecycle.js), and
// fetching this to get rid of KasSigner should not install it.
const FACTORY_DIR = path.join(CONF_DIR, 'kassigner-factory');

async function fetchFactory(image, onLine) {
    const file = path.join(FACTORY_DIR, image.file);
    if (fs.existsSync(file) && (await sha256(file)) === image.sha256) {
        onLine(`${image.file} already here and verified.`);
        return file;
    }

    onLine(`Downloading ${image.name} from ${image.publisher}...`);
    fs.mkdirSync(FACTORY_DIR, { recursive: true });
    const res = await fetch(image.url, { headers: { 'User-Agent': ghHeaders['User-Agent'] }, signal: AbortSignal.timeout(300_000) });
    if (!res.ok) throw new Error(`Download failed with ${res.status}.`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));

    const actual = await sha256(file);
    if (actual !== image.sha256) {
        fs.unlinkSync(file);
        throw new Error(
            `${image.name} does not match the hash pinned for it. Expected ${image.sha256.slice(0, 16)}…, got ${actual.slice(0, 16)}…. ` +
                'The file has been deleted and nothing was written to any device.',
        );
    }
    onLine(`${image.file} verified.`);
    return file;
}

/**
 * Erases the whole board and writes the factory image back.
 *
 * Erasing everything rather than writing over the top, so nothing of KasSigner
 * is left behind in a partition the factory layout does not use.
 *
 * A board someone has run the KasSigner eFuse runbook on cannot go back: Secure
 * Boot is burned in for good and the factory image is not signed with their
 * key, so it would never start. So the board's security state is read first,
 * which changes nothing, and the erase only happens if it is clear. esptool's
 * own refusal (no --force is ever passed) stays behind that as a second guard,
 * but it is skipped in Secure Download Mode, which is why it is not the only one.
 */
/**
 * esptool's way of reaching the chip, in the order they are tried. A board
 * already in download mode (reset held until the green light) answers without
 * being touched, so that goes first. Resetting it from here is the fallback:
 * on the ESP32-S3's own USB that drops the port and brings it back, often as a
 * different ttyACM, which is why each attempt finds the board again first.
 */
const CONNECT_STRATEGIES = [
    { before: 'no_reset', attempts: '3', note: 'Connecting to the board as it is.' },
    { before: 'default_reset', attempts: '7', note: 'Resetting it into download mode.' },
    { before: 'no_reset', attempts: '7', note: 'Connecting again after the reset.' },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// What esptool says when it refuses a locked board (Secure Boot, flash encryption, Secure
// Download Mode), rather than failing to reach it.
const LOCKED_RE = /Secure Boot detected|Active security features detected|not supported in Secure Download Mode/i;
const LOCKED_BOARD =
    'This board is locked: esptool reports Secure Download Mode or Secure Boot, burned into its eFuses ' +
    '(the KasSigner eFuse runbook). eFuses cannot be undone, and a locked board only takes firmware signed ' +
    "with its owner's key, which this panel cannot write. Nothing was changed on it.";
/** Everything esptool printed, from a failed docker run. */
const esptoolOutput = (err) => `${err?.stdout ?? ''}\n${err?.stderr ?? ''}\n${err?.message ?? ''}`;

/**
 * esptool reached a chip, but not the one the chosen card is for ("This chip is ESP32-S3, not
 * ESP32-P4. Wrong --chip argument?"). Trying again cannot change that, and "not in download
 * mode" would send the owner after the wrong problem. Returns the message, or null.
 */
function wrongChip(output) {
    if (!/Wrong --chip argument/i.test(output)) return null;
    const m = /This chip is (ESP32[\w-]*),? not (ESP32[\w-]*)/i.exec(output);
    const what = m ? `This board is an ${m[1]}, not the ${m[2]} the chosen card is for.` : 'This board is not the chip the chosen card is for.';
    return `${what} Pick the card that matches the board and try again. Nothing was changed on it.`;
}

/**
 * Reaches a board with a command that changes nothing, trying each of CONNECT_STRATEGIES in
 * turn. --after no_reset leaves it in download mode for the write: reset, a released KasSigner
 * would boot and close its USB port again. A reset drops an S3 off USB for a few seconds, so a
 * board that is not there is waited for, up to a deadline, and then given the same try: moving
 * on to the next strategy instead used to skip the last one, "Connecting again after the
 * reset", whenever the board took longer than one short wait to come back.
 * Only a board that was there last time is waited for. One that has stayed off USB (a running
 * KasSigner keeps its port closed) is not coming back, and waiting for it before every strategy
 * made "not in download mode" take most of a minute.
 * Returns { port, stdout }, or null when nothing answered. Throws when it reached the wrong chip.
 */
async function reachBoard({ id, port, esptool, command, onLine }) {
    // The caller has just seen it on USB.
    let wasThere = true;
    for (const strategy of CONNECT_STRATEGIES) {
        let at = await findBoard(id, port);
        if (!at && !wasThere) {
            onLine('The board is still not on USB.');
            continue;
        }
        if (!at) {
            onLine('The board is not on USB right now. Waiting for it to come back...');
            for (const until = Date.now() + 15_000; !at && Date.now() < until; ) {
                await sleep(1000);
                at = await findBoard(id, port);
            }
            if (!at) {
                onLine('  it did not come back within 15 seconds.');
                wasThere = false;
                continue;
            }
        }
        wasThere = true;
        if (at !== port) onLine(`The board is on ${at} now.`);
        port = at;
        onLine(strategy.note);
        try {
            const { stdout } = await docker(
                esptool(port, ['--before', strategy.before, '--after', 'no_reset', '--connect-attempts', strategy.attempts, command]),
                { onLine: withoutTraceback(onLine), timeoutMs: 2 * 60_000 },
            );
            return { port, stdout: String(stdout ?? '') };
        } catch (err) {
            const output = esptoolOutput(err);
            const wrong = wrongChip(output);
            if (wrong) throw new Error(wrong);
            // A board in Secure Download Mode answers, but refuses read_mac and most other
            // commands. That is a locked board, not one out of download mode, and trying
            // again with a reset cannot change it (audit M1).
            if (LOCKED_RE.test(output)) throw new Error(LOCKED_BOARD);
            onLine(`  did not answer (${lastLine(err.message)})`);
            // A reset drops the USB port; give it a moment to come back.
            await sleep(2000);
        }
    }
    return null;
}

/** Where a board is now. Its by-id name carries its MAC, so it survives coming back as another port. */
async function findBoard(id, port) {
    const devices = await detectDevices();
    return (id && devices.find((d) => d.id === id)?.port) || devices.find((d) => d.port === port)?.port || null;
}

/**
 * esptool's own output, minus a Python traceback when it gives up: the last line of one says all
 * there is to say, and it is reported with the error.
 */
function withoutTraceback(onLine) {
    let inTrace = false;
    return (line) => {
        if (inTrace) return;
        // esptool prints it straight after "Connecting...", on the same line.
        const at = line.indexOf('Traceback (most recent call last)');
        if (at === -1) return onLine(line);
        inTrace = true;
        if (at > 0) onLine(line.slice(0, at));
    };
}

/** The line of esptool's output that says what went wrong, not the link it prints after it. */
const lastLine = (text) => {
    const lines = String(text || '')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !/^For troubleshooting steps/.test(l));
    return (lines.findLast((l) => /error|fatal/i.test(l)) ?? lines.at(-1) ?? '').replace(/^A fatal error occurred: /, '');
};

export async function restoreFactory({ port, board, onLine = () => {} }) {
    if (!PORT_RE.test(port)) throw new Error(`"${port}" is not a serial port this can write to.`);
    // Own keys only: `constructor` and the like are on every object.
    const image = Object.hasOwn(FACTORY, String(board)) ? FACTORY[board] : null;
    if (!image) throw new Error('There is no factory firmware for that board here.');

    const unplugged = (what, { ready = true } = {}) =>
        new Error(
            `${what} Start it in download mode: with it plugged in, hold the reset button for two to three ` +
                'seconds, until the small green light comes on, then let go. Then Scan and try again. Nothing was erased.' +
                (ready ? ' The firmware and the flashing tool are ready now, so the next try starts on the board straight away.' : ''),
        );

    // Which board this is, by name, before anything slow: it can drop off USB
    // and come back as another port while the firmware downloads.
    const id = (await detectDevices()).find((d) => d.port === port)?.id ?? null;
    if (!id && !(await findBoard(null, port))) throw unplugged(`${port} is not there any more.`, { ready: false });

    const file = await fetchFactory(image, onLine);
    // Again, right before writing, as flash() does.
    if ((await sha256(file)) !== image.sha256) {
        throw new Error('The factory firmware on disk no longer matches its hash. Nothing was written.');
    }

    await ensureEsptool(onLine);

    const esptool = (at, args) => [
        'run',
        '--rm',
        '--device',
        `${at}:${at}`,
        '-v',
        `${hostPath('conf/kassigner-factory')}:/fw:ro`,
        ESPTOOL_IMAGE,
        'python',
        '-m',
        'esptool',
        '--chip',
        'esp32s3',
        '--port',
        at,
        ...args,
    ];

    onLine('');
    onLine('Reading the security settings on the board. This changes nothing.');
    const reached = await reachBoard({ id, port, esptool, command: 'get_security_info', onLine });
    if (reached) port = reached.port;
    const stdout = reached?.stdout ?? null;
    if (stdout === null) throw unplugged('The board did not answer: it is not in download mode, and KasSigner keeps its USB port switched off.');

    const locked = [
        [/Secure Download Mode/i, 'Secure Download Mode'],
        [/Secure Boot: Enabled/i, 'Secure Boot'],
        [/Flash Encryption: Enabled/i, 'flash encryption'],
    ].filter(([re]) => re.test(stdout)).map(([, name]) => name);
    if (locked.length) {
        throw new Error(
            `This board has ${locked.join(' and ')} burned into its eFuses, from the KasSigner eFuse runbook. eFuses ` +
                'cannot be undone and the factory firmware is not signed with your key, so it would never start. ' +
                'Nothing was erased. This board can only run firmware signed with that key from now on.',
        );
    }
    if (!/Secure Boot: Disabled/i.test(stdout)) {
        throw new Error('Could not read the security settings on this board, so it was left alone. Nothing was erased.');
    }
    onLine('No Secure Boot or flash encryption. Safe to restore.');
    onLine('');

    onLine(`Erasing the board on ${port} and writing ${image.name} for the ${image.label} at 0x0.`);
    onLine(`SHA-256 ${image.sha256}`);

    let securityRefused = false;
    const print = withoutTraceback(onLine);
    try {
        // no_reset: the security check left it in download mode, and a reset
        // here could drop the port again.
        await docker(
            esptool(port, ['--before', 'no_reset', '--baud', '460800', 'write_flash', '--erase-all', '0x0', `/fw/${image.file}`]),
            {
                onLine: (line) => {
                    if (LOCKED_RE.test(line)) securityRefused = true;
                    print(line);
                },
                timeoutMs: 20 * 60_000,
            },
        );
    } catch (err) {
        if (securityRefused) {
            throw new Error('esptool found security features on this board and refused to erase it. Nothing was erased.');
        }
        throw new Error(
            `The write stopped: ${lastLine(err.message)}. The board may be half erased, which is harmless: hold ` +
                'the reset button until the green light comes on, Scan, and run Erase and restore again.',
        );
    }

    onLine(`Done. The board restarts into its factory software, as it came from ${image.label.split(' ')[0]}.`);
    onLine('Nothing of KasSigner is left on it.');
    return { ok: true, port, board, sha256: image.sha256 };
}
