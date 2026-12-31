'use strict';
// The engine behind the buttons. It does NOT reimplement anything -- it runs the
// exact same install.sh / uninstall.sh (or .ps1) the terminal one-liners run,
// only elevated and headless, and streams progress back to the window.
//
// Elevation + streaming, portably: a normal user can't install Docker or remove a
// root-owned stack, so the script runs as root/admin. Rather than stream stdout
// out of an elevated process on three OSes, the elevated command redirects
// everything to a log file and writes its exit code to a "done" file; the app
// tails the log for progress and watches the done file for the result. Nothing
// the elevated side writes goes through a pipe to the app, so closing the app
// never cuts an install off halfway.

const cp = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The script comes from main, not from the tag of this app's version. Pinning it would
// not make the install more trusted: the script installs the stack from main either way,
// and the panel built from main drives the Docker socket, which is root. What pinning
// would do is pair an old script with today's stack. v1.0.12's install.sh predates
// kassigner/ (so it would not copy it) and the planted-link checks
// that keep the root run safe, and desktop users would get installer fixes only with
// a new app release.
const RAW = 'https://raw.githubusercontent.com/KaspaSilver/Kaspa-Quick-Start/main';

const hex = () => crypto.randomBytes(8).toString('hex');
// What a root shell writes (the log and the done file) goes in a folder that shell makes
// itself, in the sticky /tmp, never in a folder the user owns: anything running as the
// user could put a symlink there that root would then write through. The app only
// names it; mkdir refuses a name that already exists, and the done file is believed only
// from a folder root made (root's, or handed to us by root at the end). Another local
// account that sees the name in `ps` and makes the folder first gets nothing: root's
// mkdir fails, so nothing runs, and that account's done file is not believed.
const rootOutDir = () => path.join('/tmp', `kqs-out-${hex()}`);
// The same on Windows, under ProgramData: the elevated side makes it with an ACL of its
// own (see launchWindows). Not the user's temp folder: when someone else's admin password
// is typed into UAC, the elevated run is that admin, writing into a folder this user
// controls. Not the admin's temp folder either, which this user cannot read.
const winOutDir = () => path.join(process.env.ProgramData || 'C:\\ProgramData', `kqs-out-${hex()}`);
const sh = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`; // single-quote for POSIX shells
const osa = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`; // AppleScript string
// A PowerShell single-quoted string: nothing inside is special except the quote
// itself, written twice. PowerShell also ends one on the typographic quotes, so
// those are doubled too. Backslashes stay as they are.
const psq = (s) => `'${String(s).replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;

function stackDir() { return path.join(os.homedir(), '.kaspa-node'); }

// Where Docker Desktop and Homebrew put the docker CLI on macOS. An app opened from
// Finder, and every `do shell script`, runs with PATH=/usr/bin:/bin:/usr/sbin:/sbin,
// where none of these is, so the script decided Docker was missing: it reinstalled it,
// or (uninstalling) skipped the containers and deleted the folder they run from. The
// scripts add these too; the home one is added here because the script runs as root.
function macDockerPath() {
  return ['/usr/local/bin', '/opt/homebrew/bin', path.join(os.homedir(), '.docker', 'bin'),
    '/Applications/Docker.app/Contents/Resources/bin'].join(':');
}

function posixBootstrap(scriptFile, args, logFile, doneFile) {
  const dir = stackDir();
  const uid = process.getuid ? process.getuid() : 0;
  const gid = process.getgid ? process.getgid() : 0;
  // Downloaded to a file first, never piped: `curl | bash` reports bash's exit code, so
  // an offline machine "succeeded", and a transfer cut short ran half a script.
  //
  // Downloaded by the elevated shell itself, into a folder mktemp makes for root (0700,
  // root's, in the sticky /tmp). A folder the user owns would let anything running as
  // the user swap the script between the download and root running it (KQS audit #17).
  // It comes from main; see RAW for why not from a tag.
  const runline =
    `code=1; stage=; ` +
    `if ! stage=$(mktemp -d /tmp/kqs-root.XXXXXXXX); then stage=; echo "[installer] could not make a private folder for ${scriptFile}."; ` +
    `elif curl -fsSL ${RAW}/${scriptFile} -o "$stage/${scriptFile}"; then ` +
    `bash "$stage/${scriptFile}"${args.length ? ` ${args.map(sh).join(' ')}` : ''}; code=$?; ` +
    `else code=$?; echo "[installer] could not download ${scriptFile} (curl exit $code). Check the internet connection and try again."; fi; ` +
    `if [ -n "$stage" ]; then rm -rf "$stage"; fi`;
  const pathline = process.platform === 'darwin' ? `export PATH=${sh(macDockerPath())}:"$PATH"; ` : '';
  // KASPA_YES so nothing waits on a prompt; KASPA_STACK_DIR so a root-run script
  // still targets the real user's home; chown so anything left behind stays theirs,
  // except conf/bot, which the panel hands to the bot's own user (uid 10001) on
  // purpose: given back to us, the bot falls back to running as root.
  //
  // The chown runs as root in a folder the user controls, so it must not be steerable.
  // The folder itself must be a real folder (not a link), the user's or root's (root made
  // it on a first install). find never follows a link (-P, the start folder included),
  // and -execdir runs chown inside each folder find has already opened, on the bare name:
  // renaming a parent folder while it runs cannot point the chown at a system folder, as
  // it could with -exec and a full path. -h changes a link rather than what it points to.
  // A PATH of our own, because GNU find refuses -execdir when PATH has a relative entry.
  // The leading echo proves capture is live. At the end the exit code is written, then
  // the folder is handed to the user (0700) and the done file moved into place, so by
  // the time the app sees a result it can delete the folder. The done file is written
  // while the folder is still root's, and only renamed after.
  const outDir = path.dirname(doneFile);
  const body =
    `export KASPA_YES=1 KASPA_STACK_DIR=${sh(dir)}; ${pathline}` +
    `echo "[installer] starting, running as $(id -un)"; ` +
    `${runline}; ` +
    `if [ -d ${sh(dir)} ] && [ ! -L ${sh(dir)} ] && [ -n "$(find ${sh(dir)} -maxdepth 0 \\( -uid ${uid} -o -uid 0 \\) 2>/dev/null)" ]; then ` +
    `PATH=/usr/bin:/bin:/usr/sbin:/sbin find ${sh(dir)} -path ${sh(path.join(dir, 'conf', 'bot'))} -prune -o ! -uid ${uid} -execdir chown -h ${uid}:${gid} {} + 2>/dev/null; fi; ` +
    `printf '%s' "$code" > ${sh(`${doneFile}.tmp`)}; ` +
    `chown -R ${uid}:${gid} ${sh(outDir)}; chmod 700 ${sh(outDir)}; ` +
    `mv -f ${sh(`${doneFile}.tmp`)} ${sh(doneFile)}; ` +
    `echo "[installer] finished with code $code"`;
  // 0711 while root works in it: nobody can list it, and the log inside is made 0600 and
  // the user's before anything is written, so the app can tail it and no other account can
  // read it (it holds `docker logs` output).
  const mkout =
    `umask 022; mkdir -m 711 ${sh(outDir)} || { echo "[installer] ${outDir} already exists, so nothing was run."; exit 1; }; ` +
    `( umask 077; : > ${sh(logFile)} ) && chown ${uid}:${gid} ${sh(logFile)}; `;
  // All output goes to the log file, which the app tails every 500ms, on both systems:
  //   - macOS (osascript "do shell script") BUFFERS all output and only returns it
  //     when the command finishes, so a live pipe shows nothing until the very end
  //     (the "stuck on Starting up" bug).
  //   - Linux (pkexec) could stream it over the pipe to the app, but then closing the
  //     window killed the install halfway: the app quits, the pipe has no reader, and
  //     the next line the script prints ends it with SIGPIPE. A file has no reader to lose.
  // bash flushes each `==>` step line to the file as it runs, and install.sh drops its
  // ANSI colors when stdout isn't a tty, so the window gets clean, live step text.
  // The elevation wrapper's OWN output (a dismissed password prompt, "not authorized")
  // still reaches the app, since only the inner command's output is redirected.
  return `${mkout}{ ${body} ; } >> ${sh(logFile)} 2>&1`;
}

// The account this app runs as, for the ACL on the elevated side's folder: its SID, or
// DOMAIN\name when whoami can't say.
function windowsUser() {
  try {
    const out = cp.execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    const m = out.match(/"(S-1-[0-9-]+)"/);
    if (m) return m[1];
  } catch { /* fall back to the name */ }
  return `${process.env.USERDOMAIN || os.hostname()}\\${os.userInfo().username}`;
}

// The elevated command must stay short. Start-Process -Verb RunAs hands it to the elevated
// process through ShellExecuteEx, which on some Windows versions cuts its parameters at
// about 2,048 characters, and -EncodedCommand makes each character of the script about
// 2.7 (UTF-16, then base64). The version before this one was 5,000. So the work of making
// the output folder and leaving the result is in install.ps1 and uninstall.ps1 themselves
// (their -OutDir block), and this fetches the script once, into memory, and runs it three
// times in the one elevated process:
//   1. with -OutDir and -OutUser: it makes the folder for the log and the result, readable
//      by this user and writable only by administrators and SYSTEM, and refuses one that is
//      already there by ending the process before anything runs;
//   2. the install or uninstall itself, every stream sent to the log in that folder;
//   3. with -ExitCode: it writes the result, hands the folder to this user (Modify) so the
//      app can delete it, and only then moves the result to where the app looks.
// Fetched by the elevated process and run from memory, so there is no file on disk for
// anything running as the user to swap before it runs. Under Windows PowerShell `*>`
// writes UTF-16, which the app decodes to match, and `>>` appends in the same. $c=0 only
// when the script reaches its end: $LASTEXITCODE is no guide, since a stray native command
// inside can leave it non-zero on success. The script's own `exit 1` skips the catch but
// not the finally, so a failed run still leaves its code. The name is random and other
// accounts can't read this process's command line, so the app takes the result on trust.
// The longest the arguments passed through ShellExecuteEx may be. scripts/windows-launch.mjs
// checks, in CI, that ordinary values stay well under it.
const WIN_ELEVATED_MAX = 1800;

function windowsCommand(scriptFile, args, outDir, who) {
  const base = path.basename(scriptFile, '.ps1');
  // Switches as they are, values (the folder, the port) as quoted strings.
  const argline = args.map((a) => (/^-[A-Za-z]+$/.test(a) ? a : psq(a))).join(' ');
  const inner =
    `$s=[scriptblock]::Create((irm ${RAW}/${scriptFile}));` +
    `$o=${psq(outDir)};$w=${psq(who)};$l="$o\\kaspa-quick-start-${base}.log";` +
    `& $s -OutDir $o -OutUser $w;$c=1;` +
    `try{& $s ${argline} *> $l;$c=0}catch{$_ >> $l}finally{& $s -OutDir $o -OutUser $w -ExitCode $c}`;
  const params = `-NoProfile -ExecutionPolicy Bypass -EncodedCommand ${Buffer.from(inner, 'utf16le').toString('base64')}`;
  if (params.length > WIN_ELEVATED_MAX) {
    throw new Error(`the administrator command would be ${params.length} characters, more than Windows reliably passes on (${WIN_ELEVATED_MAX}). A shorter user folder path would fit.`);
  }
  // -Wait: without it Start-Process returns the moment the elevated process starts, and the
  // app, finding no result yet, called a running install cancelled.
  const outer = `Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '${params}'`;
  return { inner, params, outer };
}

function launchWindows(scriptFile, args, doneFile, cap) {
  const { outer } = windowsCommand(scriptFile, args, path.dirname(doneFile), windowsUser());
  return cp.spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', outer], {
    ...(cap || {}),
    windowsHide: true,
  });
}

// A child environment safe for spawning SYSTEM binaries (pkexec/curl/bash). An
// AppImage prepends its own bundled libraries to LD_LIBRARY_PATH; a system binary
// launched with that inherited path tries to load the app's libs and dies before
// printing anything -- which is exactly why the AppImage failed with a silent
// "exit 1" while the .deb (no such pollution) worked. Stripping these lets the
// helpers load the system libraries they expect.
function cleanEnv() {
  const env = { ...process.env };
  delete env.LD_LIBRARY_PATH;
  delete env.LD_PRELOAD;
  // If AppRun stashed the pre-AppImage value, put it back.
  if (env.APPIMAGE_ORIGINAL_LD_LIBRARY_PATH) env.LD_LIBRARY_PATH = env.APPIMAGE_ORIGINAL_LD_LIBRARY_PATH;
  // Finder hands the app a PATH without Docker's CLI (see macDockerPath).
  if (process.platform === 'darwin') env.PATH = `${macDockerPath()}:${env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin'}`;
  return env;
}

// stdio: capture stdout/stderr of the ELEVATION wrapper (pkexec/osascript/the
// powershell launcher), so its own errors ("pkexec: not authorized", an auth
// failure, "cannot run bash") surface instead of vanishing.
const CAP = { stdio: ['ignore', 'pipe', 'pipe'], env: cleanEnv() };

// Bring Docker Desktop to the foreground FROM THE USER'S SESSION. On macOS and
// Windows the daemon lives inside Docker Desktop (a per-user GUI app) and stays
// down -- so the whole install stalls -- until the app is running and the user has
// accepted its licence / granted access on first launch. The elevated install
// script does try to open it, but it runs as root, and a root `open -a Docker`
// often can't reach the logged-in user's GUI session. This runs in the installer
// app, which IS the user, so the window actually appears. Best-effort and safe to
// call when Docker Desktop is already open (it just focuses it).
function openDockerDesktop() {
  try {
    if (process.platform === 'darwin') {
      cp.spawn('open', ['-a', 'Docker'], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'win32') {
      const candidates = [
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Docker', 'Docker', 'Docker Desktop.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Docker', 'Docker', 'Docker Desktop.exe'),
      ];
      const exe = candidates.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
      if (exe) cp.spawn('cmd', ['/c', 'start', '', exe], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
  } catch { /* best effort -- the script's own attempt and the on-screen note remain */ }
}

function launch(base, posixArgs, winArgs, logFile, doneFile) {
  if (process.platform === 'linux') {
    return cp.spawn('pkexec', ['bash', '-c', posixBootstrap(`${base}.sh`, posixArgs, logFile, doneFile)], CAP);
  }
  if (process.platform === 'darwin') {
    const inner = posixBootstrap(`${base}.sh`, posixArgs, logFile, doneFile);
    const script = `do shell script ${osa(inner)} with administrator privileges`;
    return cp.spawn('osascript', ['-e', script], CAP);
  }
  if (process.platform === 'win32') {
    return launchWindows(`${base}.ps1`, winArgs, doneFile, CAP);
  }
  return null;
}

// Folders earlier runs left after a failure, kept for their logs. Only ones handed to
// this user: a run still going (root's, or the administrators') can't be deleted by
// us, and on macOS and Linux another account's are skipped by owner as well.
function sweepOldOutDirs(parent) {
  const me = process.getuid ? process.getuid() : null;
  let names = [];
  try { names = fs.readdirSync(parent).filter((n) => /^kqs-out-[0-9a-f]{16}$/.test(n)); } catch { return; }
  for (const n of names) {
    const p = path.join(parent, n);
    try {
      const st = fs.lstatSync(p);
      if (!st.isDirectory() || (me !== null && st.uid !== me)) continue;
      fs.rmSync(p, { recursive: true, force: true });
    } catch { /* not ours to remove, or still in use */ }
  }
}

// A run started earlier that has not finished, if there is one: 'install' or 'uninstall'.
// The app may have been closed and opened again while it runs, and two runs at once would
// work on the same folders. Running means its folder is still root's (macOS, Linux) or
// still has no result in it (Windows, where this user may list it but not delete it, so
// the sweep left it), and its log belongs to this user. A log untouched for half an hour
// is taken for a run that was killed, and not waited on.
const RUN_STALE_MS = 30 * 60 * 1000;

function runInProgress(parent) {
  const posix = process.platform !== 'win32';
  const me = process.getuid ? process.getuid() : null;
  let names = [];
  try { names = fs.readdirSync(parent).filter((n) => /^kqs-out-[0-9a-f]{16}$/.test(n)); } catch { return null; }
  for (const n of names) {
    const p = path.join(parent, n);
    try {
      const st = fs.lstatSync(p);
      if (!st.isDirectory() || (posix && st.uid !== 0)) continue;
      for (const base of ['install', 'uninstall']) {
        if (fs.existsSync(path.join(p, `kaspa-quick-start-${base}.done`))) break;
        let log;
        try { log = fs.statSync(path.join(p, `kaspa-quick-start-${base}.log`)); } catch { continue; }
        if (me !== null && log.uid !== me) break;
        if (Date.now() - Math.max(log.mtimeMs, st.mtimeMs) < RUN_STALE_MS) return base;
      }
    } catch { /* another account's, or gone */ }
  }
  return null;
}

function run(base, posixArgs, winArgs, { onLine = () => {}, onDone = () => {} } = {}) {
  const posix = process.platform !== 'win32';
  const dir = posix ? rootOutDir() : winOutDir();
  sweepOldOutDirs(path.dirname(dir));
  const busy = runInProgress(path.dirname(dir));
  if (busy) {
    return onDone({ ok: false, error: `An ${busy} is still running, started earlier from this app. Wait for it to finish, then try again.` });
  }
  // install.ps1 and uninstall.ps1 write the done file under this same name (their -OutDir block).
  const logFile = path.join(dir, `kaspa-quick-start-${base}.log`);
  const doneFile = path.join(dir, `kaspa-quick-start-${base}.done`);
  // A done file counts only from a folder root made (root's while it runs, ours once root
  // hands it over at the end), not one another account planted under the same name.
  const me = process.getuid ? process.getuid() : -1;
  const trusted = () => {
    if (!posix) return true;
    try { const st = fs.lstatSync(dir); return st.isDirectory() && (st.uid === 0 || st.uid === me); } catch { return false; }
  };

  let child;
  try {
    child = launch(base, posixArgs, winArgs, logFile, doneFile);
    if (!child) return onDone({ ok: false, error: `Unsupported platform: ${process.platform}` });
  } catch (e) {
    return onDone({ ok: false, error: `Could not start: ${e.message}` });
  }

  let offset = 0;
  let panelUrl = null;
  let settled = false;
  let childExited = false;
  let graceAfterExit = 0;
  let dockerOpened = false;
  const needsDockerDesktop = process.platform === 'darwin' || process.platform === 'win32';

  // One place that every output path feeds (the pkexec pipe on Linux, the tailed
  // log file on macOS/Windows), so the panel URL and the Docker cue are caught
  // whichever way a line arrives.
  // The panel's address is the one on the script's own summary line ("Control panel
  // http://localhost:N", the same in install.sh and install.ps1), and nothing after it can
  // change it: the script then prints the panel's `docker logs`, where a localhost address
  // with some other port (one inside the container) would otherwise win. Before that line,
  // the latest address seen, as a fallback.
  let panelUrlFinal = false;
  const handleLine = (line) => {
    const m = line.match(/https?:\/\/localhost:\d+/);
    if (m && !panelUrlFinal) {
      panelUrl = m[0];
      panelUrlFinal = /^\s*Control panel\s/.test(line.replace(/\x1b\[[0-9;]*m/g, ''));
    }
    // The moment the script reaches Docker Desktop, open it ourselves from the
    // user's session so it actually appears and the daemon can come up.
    if (needsDockerDesktop && !dockerOpened && /Starting Docker Desktop|Waiting for the Docker daemon/i.test(line)) {
      dockerOpened = true;
      openDockerDesktop();
    }
    onLine(line);
  };

  const pump = () => {
    let buf;
    try { buf = fs.readFileSync(logFile); } catch { return; }
    if (buf.length <= offset) return;
    // Windows PowerShell's `*>` redirect writes UTF-16LE; every other path writes
    // UTF-8. Decode to match, then drop the byte-order mark either can carry.
    const enc = process.platform === 'win32' ? 'utf16le' : 'utf8';
    const chunk = buf.toString(enc, offset).replace(/﻿/g, '');
    offset = buf.length;
    for (const line of chunk.split(/\r?\n/)) {
      if (line) handleLine(line);
    }
  };

  // After a clean run the folder goes: nothing in it is needed again. After a failure it
  // stays (it is this user's alone by then), so the log the window points at is there to
  // read, until the next run sweeps it. Before a result there may be no log at all (a
  // dismissed password prompt), and then no path is shown.
  const finish = (result) => {
    if (settled) return;
    settled = true;
    clearInterval(timer);
    pump();
    let keptLog = null;
    if (result.ok) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    } else if (fs.existsSync(logFile)) {
      keptLog = logFile;
    }
    onDone({ url: panelUrl, ...result, logFile: keptLog });
  };

  // Surface the elevation wrapper's own stdout/stderr (auth/exec errors) that the
  // log-file redirect never sees, so a failure before the script runs is explained.
  const forward = (b) => {
    for (const line of b.toString('utf8').split(/\r?\n/)) if (line.trim()) handleLine(line);
  };
  if (child.stdout) child.stdout.on('data', forward);
  if (child.stderr) child.stderr.on('data', forward);

  child.on('error', (e) => finish({ ok: false, error: e.message }));
  child.on('exit', () => { childExited = true; });

  const timer = setInterval(() => {
    pump();
    let code = null;
    if (trusted()) try { code = fs.readFileSync(doneFile, 'utf8').trim(); } catch { /* not done yet */ }
    if (code !== null && code !== '') { finish({ ok: code === '0', code: Number(code) }); return; }
    if (childExited && ++graceAfterExit >= 6) {
      // The elevated process ended without leaving a result. Either the
      // administrator prompt was dismissed (nothing ran -> empty log), or the
      // install stopped early (e.g. Docker/virtualization -> the log below says
      // why). Don't assert a cause the log may contradict.
      finish({ ok: false, cancelled: true, error: 'The install stopped before it finished. If you dismissed the administrator prompt, click Try again; otherwise the details below explain why.' });
    }
  }, 500);
}

// No port means none is passed, so the script keeps the one in an existing .env (the
// panel can change it) and uses 8420 on a first install. The window sends one only
// when the person changed the box.
//
// Windows gets the folder by name (macOS and Linux get it as KASPA_STACK_DIR): when
// someone else's admin password is typed into UAC, the script runs as that admin, and
// its own default would be the admin's profile, not this user's.
const runInstall = ({ port, ...handlers } = {}) => {
  // Only a whole number from 1 to 65535 is passed on; anything else leaves the port to install.sh.
  const p = /^\d{1,5}$/.test(String(port ?? '').trim()) && Number(port) >= 1 && Number(port) <= 65535 ? String(Number(port)) : null;
  return run('install', p ? ['--gui-port', p] : [],
    ['-Yes', ...(p ? ['-GuiPort', p] : []), '-Dir', stackDir()], handlers);
};
// Both choices are passed explicitly. The scripts' own default is the full wipe, while
// the window's default (box unchecked) keeps the chain and the data.
const runUninstall = ({ deleteData = false, ...handlers } = {}) =>
  run('uninstall', [deleteData ? '--delete-data' : '--keep-data'],
    ['-Yes', deleteData ? '-DeleteData' : '-KeepData', '-Dir', stackDir()], handlers);

// windowsCommand is for scripts/windows-launch.js, which CI uses to check the PowerShell it builds.
module.exports = { runInstall, runUninstall, windowsCommand };
