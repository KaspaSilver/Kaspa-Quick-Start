import fs from 'node:fs';
import path from 'node:path';

import { docker } from './dockerctl.js';
import { COMPOSE_FILE, CONF_DIR, PORTS_OVERRIDE, STACK_HOST, STACK_LOCAL } from './paths.js';
import { github } from './github.js';
import { nextcloudBaseImages } from './nextcloud-cleanup.js';

/*
 * Two jobs that cannot run where every other job runs.
 *
 * Updating the panel replaces the container executing the update. Removing the
 * stack deletes it outright. Either way this process is gone half way through
 * and the remaining steps never happen.
 *
 * So both hand off to a detached container that outlives this one. It is the
 * usual shape for this: the thing being replaced starts its replacement and
 * then stops mattering.
 *
 * Both mount the stack at its *host* path rather than at /stack. The docker CLI
 * resolves build contexts and volume sources itself, so a path that only exists
 * inside this container yields a build quietly made from the wrong files.
 * Mounting host-path onto the same host-path makes the CLI and the daemon agree.
 */

// Status is written as key=value lines rather than JSON. Emitting valid JSON
// from shell means escaping quotes and backslashes in error text, which is
// exactly the kind of thing that works until the day an error message contains
// a quote. One key per line cannot be malformed.
const STATUS_LOCAL = path.join(STACK_LOCAL, 'conf', 'last-update.txt');

/** Reads back what the detached updater recorded, once the panel is up again. */
/**
 * The branch this panel was last updated from (System > Experimental). Written by a panel
 * update once it has built; an install that never updated runs main.
 */
export function panelRef() {
    try {
        return fs.readFileSync(path.join(STACK_LOCAL, 'conf', 'panel-ref'), 'utf8').trim() || 'main';
    } catch {
        return 'main';
    }
}

/** The running branch's own description (EXPERIMENTAL.json at the stack root), or null on main. */
export function localExperiment() {
    try {
        return JSON.parse(fs.readFileSync(path.join(STACK_LOCAL, 'EXPERIMENTAL.json'), 'utf8'));
    } catch {
        return null;
    }
}

/**
 * The experimental branches on GitHub: every branch that carries an EXPERIMENTAL.json
 * ({title, summary, apps: [unit keys]}), with how far it is ahead of and behind main.
 * A branch without that file is not offered. Cached for 5 minutes (GitHub's API limit).
 */
let experimentsCache = { at: 0, repo: null, value: null };
export async function listExperiments({ repo = 'KaspaSilver/Kaspa-Quick-Start', force = false } = {}) {
    if (!REPO_RE.test(repo)) throw new Error(`"${repo}" is not a valid owner/repo.`);
    if (!force && experimentsCache.repo === repo && experimentsCache.value && Date.now() - experimentsCache.at < 5 * 60_000) {
        return experimentsCache.value;
    }
    const res = await ghFetch(`https://api.github.com/repos/${repo}/branches?per_page=100`);
    if (!res.ok) throw new Error(`GitHub returned ${res.status} for ${repo} branches${res.status === 403 ? ' (rate limit - try again shortly)' : ''}.`);
    const names = (await res.json()).map((b) => b.name).filter((n) => n !== 'main' && n !== 'master' && REF_RE.test(n));
    const out = [];
    for (const name of names.slice(0, 20)) {
        const meta = await fetch(`https://raw.githubusercontent.com/${repo}/${encodeURIComponent(name)}/EXPERIMENTAL.json`, {
            signal: AbortSignal.timeout(10_000),
        })
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null);
        if (!meta || typeof meta !== 'object') continue;
        const cmp = await ghFetch(`https://api.github.com/repos/${repo}/compare/main...${encodeURIComponent(name)}`)
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null);
        out.push({
            branch: name,
            title: String(meta.title || name).slice(0, 80),
            summary: String(meta.summary || '').slice(0, 600),
            apps: Array.isArray(meta.apps) ? meta.apps.filter((a) => /^[a-z][a-z0-9-]{0,40}$/.test(a)) : [],
            ahead: cmp?.ahead_by ?? null,
            behind: cmp?.behind_by ?? null,
            updatedAt: cmp?.commits?.at(-1)?.commit?.committer?.date ?? null,
        });
    }
    experimentsCache = { at: Date.now(), repo, value: out };
    return out;
}

/**
 * The commit the panel is running: conf/panel-installed, written by the installers and by a
 * panel update once it has built (repo=, ref=, sha= lines). An install from before that file
 * existed falls back to its last successful update. A failed update's sha is never used: the
 * old panel is still the one running.
 */
const INSTALLED_LOCAL = path.join(STACK_LOCAL, 'conf', 'panel-installed');
export function installedCommit() {
    try {
        const out = {};
        for (const line of fs.readFileSync(INSTALLED_LOCAL, 'utf8').split('\n')) {
            const at = line.indexOf('=');
            if (at > 0) out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
        }
        if (/^[0-9a-f]{40}$/.test(out.sha || '')) return { repo: out.repo || null, ref: out.ref || null, sha: out.sha };
    } catch {
        /* not written yet */
    }
    const last = lastUpdate();
    return last?.ok && /^[0-9a-f]{40}$/.test(last.sha || '') ? { repo: last.repo, ref: last.ref, sha: last.sha } : null;
}

export function lastUpdate() {
    let raw;
    try {
        raw = fs.readFileSync(STATUS_LOCAL, 'utf8');
    } catch {
        return null;
    }
    const out = { steps: [] };
    for (const line of raw.split('\n')) {
        const at = line.indexOf('=');
        if (at < 1) continue;
        const key = line.slice(0, at);
        const value = line.slice(at + 1);
        if (key === 'step') out.steps.push(value);
        else out[key] = value;
    }
    if (!out.result) return null;
    return { ...out, ok: out.result === 'ok' };
}

/**
 * Launches a detached container that survives this one being replaced.
 * `--rm` so a finished run leaves nothing behind to clean up.
 *
 * The stack is mounted at the fixed Linux path /stack -- the same place the
 * running panel mounts it -- rather than at its host path. Two reasons, both
 * about working on every OS: `--mount` (not `-v`) with an explicit source keeps
 * a Windows host path (C:\Users\...) from being split on its drive colon, and a
 * Linux target (/stack) is valid inside this Linux sidecar where a Windows path
 * is not. Compose reads the files and streams the (relative) build context from
 * /stack, while the manager's own volume stays the absolute ${STACK_DIR} from
 * .env, which the daemon resolves -- so the result is identical on Linux, Mac
 * and Windows.
 */
async function detach({ name, image, script, bind }) {
    // One at a time, and never on top of a run still going. The `rm -f` below is for a
    // run that died and left its name behind; on a live one it killed a panel update
    // mid-copy, and that update's rollback then restored half-new files (audit #9).
    const running = await runningSidecar();
    if (running) throw sidecarBusy(running);
    // A run that died mid-way would still hold the name.
    await docker(['rm', '-f', name], { timeoutMs: 30_000 }).catch(() => {});

    const args = ['run', '--detach', '--rm', '--name', name, '-v', '/var/run/docker.sock:/var/run/docker.sock'];
    if (bind) {
        // --mount, not -v: an explicit source= keeps a Windows host path
        // (C:\Users\...) from being split on its drive colon the way -v does,
        // and hands it to the daemon whole. The target is always a Linux path.
        args.push('--mount', `type=bind,source=${bind.source},target=${bind.target}`);
    }
    args.push(image, 'sh', '-c', script);

    const { stdout } = await docker(args, { timeoutMs: 60_000 });
    return stdout.trim().slice(0, 12);
}

// The sidecars that replace or remove this panel. Exported so the server can tell, after it
// has itself been replaced, that the run which replaced it is still finishing.
export const SIDECARS = {
    'kaspa-node-panel-update': 'A panel update',
    'kaspa-node-panel-restart': 'A panel restart',
    'kaspa-node-teardown': 'Remove everything',
};

/** The name of the sidecar that is running now, or null. */
export async function runningSidecar() {
    for (const name of Object.keys(SIDECARS)) {
        const { stdout } = await docker(['inspect', '--format', '{{.State.Running}}', name], { timeoutMs: 30_000 }).catch(() => ({ stdout: '' }));
        if (stdout.trim() === 'true') return name;
    }
    return null;
}

const sidecarBusy = (name) =>
    Object.assign(new Error(`${SIDECARS[name] ?? name} is still running (${name}). Wait for it to finish; the panel comes back on its own when it does.`), {
        status: 409,
    });

// --------------------------------------------------------- panel restart ---

/**
 * Recreates the panel's own container.
 *
 * Used when a setting only takes effect at container creation -- the panel's
 * own port (GUI_PORT), which is a compose port mapping fixed when the container
 * is made. The panel cannot recreate the container serving the request itself
 * -- the command would die with the process running it -- so a detached sidecar
 * does it a moment later, from this same image, which already has compose in
 * it. (The admin password no longer needs this: auth reads it live from .env.)
 */
export async function restartManager() {
    const compose = `docker compose ${composeFileArgs()} --project-directory "${STACK_LOCAL}"`;
    const script = `
set -u
# Long enough for the response to this request to have been written.
sleep 2
${compose} up -d --force-recreate manager
`;
    const container = await detach({
        name: 'kaspa-node-panel-restart',
        image: 'kaspa-one-click/manager:1',
        script,
        bind: { source: STACK_HOST, target: STACK_LOCAL },
    });
    return { started: true, container };
}

// ------------------------------------------------------------- panel update ---

const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
// No "..", so a ref cannot climb out of the URL path it is pasted into.
const REF_RE = /^(?!.*\.\.)[A-Za-z0-9._/-]{1,120}$/;

// Exactly the set install.sh replaces on a re-install. conf/ holds generated
// state and proxy/ the nginx configuration made from it, so neither is listed:
// wiping either would cost real work to get back.
const CODE_ITEMS = [
    'docker-compose.yml',
    'kaspad',
    'manager',
    'bridge',
    'kachat',
    'kassigner',
    'uninstall.sh',
    'EXPERIMENTAL.json',
    'uninstall.ps1',
    'README.md',
];

/**
 * GitHub, with the first lookup allowed to miss.
 *
 * These calls run in a container whose DNS resolver can be a moment from warm,
 * so the very first request sometimes fails with "could not resolve host" where
 * a retry a second later succeeds -- which is why an update used to need two
 * clicks. Only a rejected fetch (a network/DNS/timeout error) is retried; an
 * HTTP response, even a 404 or a rate-limit, is a real answer and is returned
 * as-is for the caller to read.
 */
async function ghFetch(url) {
    let lastErr;
    for (let attempt = 1; attempt <= 4; attempt++) {
        try {
            return await github(url);
        } catch (err) {
            lastErr = err;
            if (attempt < 4) await new Promise((r) => setTimeout(r, 1500 * attempt));
        }
    }
    throw new Error(
        `Could not reach GitHub (${lastErr?.message || 'network error'}). This is usually a brief DNS or connection hiccup; try again in a moment.`,
    );
}

/** The commit a branch or tag currently points at. */
/**
 * The files changed between two commits (GitHub's compare API, one request), or null when the
 * answer cannot be trusted: the base commit gone (a force push), more files than the API lists
 * (it caps at 300), or any error. Callers treat null as "assume everything changed".
 */
export async function changedFiles({ repo, base, head }) {
    if (!REPO_RE.test(repo) || !/^[0-9a-f]{7,40}$/i.test(base) || !/^[0-9a-f]{7,40}$/i.test(head)) return null;
    try {
        const res = await ghFetch(`https://api.github.com/repos/${repo}/compare/${base}...${head}`);
        if (!res.ok) return null;
        const c = await res.json();
        const files = (c.files ?? []).map((f) => f.filename);
        // 300 listed files means there may be more, unlisted; the caller must not conclude
        // "nothing relevant changed" from a list that is not the whole story.
        return files.length >= 300 ? null : files;
    } catch {
        return null;
    }
}

/** One text file from a repo at a commit, or null when it is not there or cannot be read. */
export async function fileAt({ repo, path, ref }) {
    if (!REPO_RE.test(repo) || !REF_RE.test(ref) || !/^[A-Za-z0-9._/-]{1,200}$/.test(path) || path.includes('..')) return null;
    try {
        const res = await ghFetch(`https://api.github.com/repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`);
        if (!res.ok) return null;
        const f = await res.json();
        return f.encoding === 'base64' ? Buffer.from(f.content ?? '', 'base64').toString('utf8') : null;
    } catch {
        return null;
    }
}

export async function latestCommit({ repo = 'KaspaSilver/Kaspa-Quick-Start', ref = 'main' } = {}) {
    if (!REPO_RE.test(repo)) throw new Error(`"${repo}" is not a valid owner/repo.`);
    if (!REF_RE.test(ref)) throw new Error(`"${ref}" is not a valid branch, tag or commit.`);

    const res = await ghFetch(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(ref)}`);
    if (res.status === 404) throw new Error(`${repo}@${ref} does not exist.`);
    // Unauthenticated GitHub allows 60 requests an hour per address, which a
    // manual check will never reach, but the message should say so if it does.
    if (res.status === 403 || res.status === 429) throw new Error('GitHub is rate limiting this address. Try again in a few minutes.');
    if (!res.ok) throw new Error(`GitHub returned ${res.status}.`);

    const c = await res.json();
    return {
        sha: c.sha,
        shortSha: String(c.sha || '').slice(0, 7),
        date: c.commit?.committer?.date ?? c.commit?.author?.date ?? null,
        message: String(c.commit?.message || '').split('\n')[0].slice(0, 140),
        url: c.html_url ?? null,
    };
}

/**
 * How far behind the installed commit is. Skipped when nothing recorded an
 * installed sha, which is every install that has never used this button.
 */
export async function compareToInstalled({ repo, base, head }) {
    if (!base || !head || base === head) return null;
    try {
        const res = await ghFetch(`https://api.github.com/repos/${repo}/compare/${base}...${head}`);
        if (!res.ok) return null;
        const c = await res.json();
        return { behind: Number(c.ahead_by) || 0, status: c.status ?? null };
    } catch {
        return null;
    }
}

/**
 * The `-f` list for the detached container, as paths under /stack.
 *
 * It is the same set the panel uses for every other compose command, built the
 * same way. Rebuilding with only docker-compose.yml looks fine and is not: the
 * published port overrides live in conf/*.yml, so a manager recreated without
 * them comes back with no host port mapping, and the panel that started the
 * update never reappears. These are /stack paths (STACK_LOCAL), not host paths,
 * because the sidecar mounts the stack there -- which is what makes this work
 * on Docker Desktop, where a Windows host path is not a usable path inside a
 * Linux container.
 */
function composeFileArgs() {
    const files = [COMPOSE_FILE];
    if (fs.existsSync(PORTS_OVERRIDE)) files.push(PORTS_OVERRIDE);
    for (const name of ['bridge-ports.yml', 'apps-ports.yml']) {
        const override = path.join(CONF_DIR, name);
        if (fs.existsSync(override)) files.push(override);
    }
    return files.map((f) => `-f "${f}"`).join(' ');
}

export async function updatePanel({ repo = 'KaspaSilver/Kaspa-Quick-Start', ref = 'main' } = {}) {
    if (!REPO_RE.test(repo)) throw new Error(`"${repo}" is not a valid owner/repo.`);
    if (!REF_RE.test(ref)) throw new Error(`"${ref}" is not a valid branch, tag or commit.`);

    // Pinned to a resolved commit rather than the branch name, so what gets
    // recorded as installed is exactly what was downloaded. A branch moves.
    const head = await latestCommit({ repo, ref }).catch(() => null);
    const download = head?.sha || ref;

    const compose = `docker compose ${composeFileArgs()} --project-directory "${STACK_LOCAL}"`;

    const script = `
set -u
S=${STATUS_LOCAL}
: > "$S"
echo "kind=panel-update" >> "$S"
echo "repo=${repo}" >> "$S"
echo "ref=${ref}" >> "$S"
echo "sha=${head?.sha || ''}" >> "$S"
echo "at=$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$S"
step() { echo "step=$1" >> "$S"; echo "$1"; }
fail() { echo "error=$1" >> "$S"; echo "result=fail" >> "$S"; exit 1; }

step "Downloading ${repo}@${ref}"
tmp=$(mktemp -d) || fail "Could not create a temporary directory."
arc="$tmp/stack.tar.gz"
# Download to a file (not straight into a pipe) so curl's own exit status is
# what we test, then retry it. This sidecar is freshly started, so its DNS
# resolver can miss the first lookup -- "could not resolve host" -- and succeed
# a second later. Retrying here is what removes the need for a second click.
n=1
while :; do
  if curl -fsSL "https://codeload.github.com/${repo}/tar.gz/${download}" -o "$arc"; then
    break
  fi
  if [ "$n" -ge 5 ]; then
    fail "Could not download ${repo}@${ref} after 5 tries. This is usually a brief DNS or network hiccup; check your connection and the branch or tag name."
  fi
  echo "download attempt $n failed (often a transient DNS timeout); retrying in $((n*3))s..." >> "$S"
  sleep $((n*3))
  n=$((n+1))
done
tar -xzf "$arc" -C "$tmp" --strip-components=1 || fail "The downloaded archive could not be unpacked."
[ -f "$tmp/docker-compose.yml" ] || fail "That archive does not look like the stack."

step "Replacing the panel files"
# The indexer's run-*.sh as they were, to tell after the update whether it changed them.
kachat_before="$({ cat "${STACK_LOCAL}"/kachat/run-*.sh 2>/dev/null || true; } | cksum)"
# The files being replaced are copied aside first. Any step below that fails puts them
# back, so a half-written stack (no compose file, say) is never what is left.
old="$tmp/.previous"
mkdir -p "$old" || fail "Could not create a temporary directory."
for item in ${CODE_ITEMS.join(' ')}; do
  [ -e "${STACK_LOCAL}/$item" ] || continue
  cp -a "${STACK_LOCAL}/$item" "$old/" || fail "Could not keep a copy of $item, so nothing was changed."
done
put_back() {
  for item in ${CODE_ITEMS.join(' ')}; do
    rm -rf "${STACK_LOCAL}/$item"
    [ -e "$old/$item" ] && cp -a "$old/$item" "${STACK_LOCAL}/"
  done
}
# The files back, and the image too once it has been rebuilt, then the panel from them.
roll_back() {
  put_back
  if docker image inspect kaspa-one-click/manager:prev >/dev/null 2>&1; then
    docker image tag kaspa-one-click/manager:prev kaspa-one-click/manager:1
    [ "\${restarted:-0}" = 1 ] && { ${compose} up -d --force-recreate manager || true; }
  fi
  rm -rf "$tmp"
}
undo() { roll_back; fail "$1 The previous panel was put back."; }
# An experimental branch describes itself here; main has none, so leaving one removes it.
rm -f "${STACK_LOCAL}/EXPERIMENTAL.json"
for item in ${CODE_ITEMS.join(' ')}; do
  [ -e "$tmp/$item" ] || continue
  rm -rf "${STACK_LOCAL}/$item"
  cp -a "$tmp/$item" "${STACK_LOCAL}/" || undo "Could not write $item."
done
# An experimental branch can bring folders this panel's list does not know yet (a new app's
# build context): EXPERIMENTAL.json "items". Plain top-level names only, never state.
if [ -f "$tmp/EXPERIMENTAL.json" ]; then
  for item in $(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));for(const i of m.items||[])if(/^[a-z0-9][a-z0-9._-]{0,60}$/.test(i)&&!["conf","proxy","data",".env"].includes(i))console.log(i)' "$tmp/EXPERIMENTAL.json"); do
    [ -e "$tmp/$item" ] || continue
    rm -rf "${STACK_LOCAL}/$item"
    cp -a "$tmp/$item" "${STACK_LOCAL}/" || undo "Could not write $item."
  done
fi

step "Rebuilding the panel image"
# The running image is kept as :prev, the way back if the new panel never comes up.
docker image tag kaspa-one-click/manager:1 kaspa-one-click/manager:prev 2>/dev/null || true
${compose} build manager || undo "The panel image did not build. The old panel is still running."

step "Restarting the panel"
restarted=1
${compose} up -d --force-recreate manager || undo "The image built, but the panel container did not come back."
# Built is not the same as working: wait for the new panel to answer before calling it done.
up=0
for i in $(seq 1 45); do
  sleep 2
  if docker exec kaspa-node-manager curl -fsS -o /dev/null http://127.0.0.1:8080/healthz 2>/dev/null; then up=1; break; fi
done
[ "$up" = 1 ] || undo "The new panel built but never started answering."
rm -rf "$tmp"
# The indexers mount each kachat/run-*.sh as a single file, and a single-file bind mount holds
# on to the file it was started with: the copy above made new files, so a running indexer kept
# the old scripts until it next started (audit I4). A restart remounts them. Only when they
# changed, and only the two indexers that mount them, as install.sh does; a stopped one picks
# them up whenever it is next started.
if [ "$({ cat "${STACK_LOCAL}"/kachat/run-*.sh 2>/dev/null || true; } | cksum)" != "$kachat_before" ]; then
  for c in $(docker ps --format '{{.Names}}' 2>/dev/null | grep -xE 'kaspa-node-kachat(-testnet)?' || true); do
    echo "Restarting $c so it runs the updated indexer scripts"
    docker restart "$c" >/dev/null 2>&1 || echo "Could not restart $c. Restart it from the panel so it picks up the new scripts."
  done
fi
# A running Tunnel & domains is brought in line with the new compose file (its own network,
# docker-compose.yml): compose only recreates what changed, so this is nothing most times. A
# failure leaves the old containers running and is only reported: the panel is already up.
if [ "$(docker inspect --format '{{.State.Running}}' kaspa-node-proxy 2>/dev/null)" = true ]; then
  svc=proxy
  docker inspect kaspa-node-cloudflared >/dev/null 2>&1 && svc="proxy cloudflared"
  ${compose} --profile proxy up -d --no-deps $svc || echo "Tunnel & domains was not brought up to date; switching it off and on again retries."
fi
docker image rm kaspa-one-click/manager:prev >/dev/null 2>&1 || true
# The branch the panel now runs (System > Experimental), recorded only once it is up.
mkdir -p "${STACK_LOCAL}/conf" && printf '%s\n' "${ref}" > "${STACK_LOCAL}/conf/panel-ref"
# And the exact commit, which the panel's own update check compares against.
${head?.sha ? `printf 'repo=%s\\nref=%s\\nsha=%s\\n' "${repo}" "${ref}" "${head.sha}" > "${STACK_LOCAL}/conf/panel-installed"` : `rm -f "${STACK_LOCAL}/conf/panel-installed"`}
echo "result=ok" >> "$S"
`;

    // Runs from the panel's own image, which already carries docker, compose,
    // buildx and curl, so nothing extra is pulled to do this.
    const container = await detach({
        name: 'kaspa-node-panel-update',
        image: 'kaspa-one-click/manager:1',
        script,
        bind: { source: STACK_HOST, target: STACK_LOCAL },
    });
    return { started: true, container, repo, ref };
}

// ----------------------------------------------------------------- teardown ---

// Swept by name prefix rather than listed (KQS-009): a hardcoded list missed every testnet-10
// and Usernames container and volume, and would miss the next service too. Everything
// this stack creates is named kaspa-node-*, like uninstall.sh assumes.
const PREFIX = 'kaspa-node-';
const TEARDOWN_CONTAINER = 'kaspa-node-teardown';

/**
 * The panel, removed on its own at the very end.
 *
 * It used to go with the rest, in the first step, which meant the screen that
 * asked for this vanished before the removal had done anything and the person
 * who pressed the button never saw a word of it. Everything it can narrate
 * happens first; it is taken away last, and its disappearing is the finish.
 */
const PANEL_CONTAINER = 'kaspa-node-manager';


// Pulled by the stack but not built by it, so they may well be shared with
// something else on the machine. Docker refuses when they are, which is the
// behaviour we want: nothing unrelated gets broken.
const BASE_IMAGES = [
    'nginx:1.27-alpine',
    'cloudflare/cloudflared:2026.10.2',
    // Left by versions that issued Let's Encrypt certificates.
    'certbot/certbot:latest',
    'node:22-alpine',
    'alpine:3.21',
    'postgres:17-alpine',
    // Left by versions that had K Nextcloud.
    'mariadb:10.11',
    'redis:7-alpine',
    'nextcloud/aio-imaginary:latest',
    'nextcloud:stable',
];

/**
 * Removes everything this stack put on the machine and leaves Docker itself
 * installed, which is the whole point of doing it this way rather than telling
 * people to uninstall Docker.
 */
export async function teardown() {
    const parent = path.posix.dirname(STACK_HOST.replace(/\\/g, '/'));
    const base = path.posix.basename(STACK_HOST.replace(/\\/g, '/'));
    // Refuse the cases where deleting "the parent's child" would mean deleting
    // something enormous by accident.
    if (!base || base === '.' || base === '/' || parent === base) {
        throw new Error(`Refusing to remove ${STACK_HOST}: it has no parent directory to work from.`);
    }

    // Ordered so the panel can report on it. Everything up to the last block
    // leaves the manager running, so the overlay showing this is fed by the
    // same docker logs the sidecar is writing; the last block takes the panel
    // away and the log ends there because there is nothing left to carry it.
    const script = `
set -u
echo "Removing containers"
docker ps -a --filter "name=^${PREFIX}" --format '{{.Names}}' 2>/dev/null \
  | grep -v -x -e ${PANEL_CONTAINER} -e ${TEARDOWN_CONTAINER} \
  | while read -r c; do docker rm -f "$c" >/dev/null 2>&1 && echo "  removed $c" || true; done

echo "Removing images the stack built"
docker images --format '{{.Repository}}:{{.Tag}}' 2>/dev/null \\
  | grep '^kaspa-one-click/' \\
  | grep -v '^kaspa-one-click/manager' \\
  | while read -r i; do docker rmi -f "$i" >/dev/null 2>&1 && echo "  removed $i" || true; done

echo "Removing base images (skipped where something else still uses them)"
# With each nextcloud:<major> an older version's K Nextcloud update stepped through. Those by
# name, not every nextcloud image on the machine: another project may use one (audit S4).
for i in ${[...new Set([...BASE_IMAGES, ...nextcloudBaseImages()])].join(' ')}; do
  docker rmi "$i" >/dev/null 2>&1 && echo "  removed $i" || echo "  kept $i, something else uses it"
done

echo "Removing volumes. This is the chain data and every app's files."
docker volume ls -q --filter "name=^${PREFIX}" 2>/dev/null \
  | while read -r v; do docker volume rm -f "$v" >/dev/null 2>&1 && echo "  removed $v" || true; done

echo "Removing the control panel itself. This is where the log stops."
sleep 2
docker rm -f ${PANEL_CONTAINER} >/dev/null 2>&1 || true
docker images --format '{{.Repository}}:{{.Tag}}' 2>/dev/null \\
  | grep '^kaspa-one-click/manager' \\
  | while read -r i; do docker rmi -f "$i" >/dev/null 2>&1 || true; done

# Only once every container is off it.
docker network rm kaspa-node-net >/dev/null 2>&1 || true
# The network only the proxy and the tunnel connector share (docker-compose.yml).
docker network rm kaspa-node-tunnel >/dev/null 2>&1 || true
# The NFC card helper's own network, which older versions of the panel made.
docker network rm kaspa-node-nfc >/dev/null 2>&1 || true
# Our images are gone by now, so their build cache is dangling and this reclaims
# it. Without -a, cache that other projects still reference is left alone.
docker builder prune -f >/dev/null 2>&1 || true

# The parent is mounted rather than the stack directory itself, because a bind
# mount cannot delete its own mount point: mounted at itself, rm -rf empties the
# directory but leaves it behind. Guarded exactly as uninstall.sh guards it, so
# a directory that is not recognisably this install is never touched: the
# .kqs-install marker install.sh writes, or (older installs) this stack's compose
# file with the panel's source beside it. A shared folder given as --dir is not.
d="/host/${base}"
if [ -f "$d/.kqs-install" ] || { [ -d "$d/manager" ] && grep -qE 'kaspa-node|kaspa-one-click' "$d/docker-compose.yml" 2>/dev/null; }; then
  rm -rf "$d" && echo "Removed ${STACK_HOST}"
else
  echo "${STACK_HOST} does not look like a Kaspa node install, so leaving it alone."
fi
echo "Done. Docker itself was left installed."
`;

    // Deliberately not the panel's image: this has to delete every
    // kaspa-one-click image including the one the panel runs from, and Docker
    // will not remove an image that a running container is using.
    const container = await detach({
        name: TEARDOWN_CONTAINER,
        image: 'docker:cli',
        script,
        bind: { source: parent, target: '/host' },
    });
    return { started: true, container, removes: STACK_HOST };
}
