'use strict';
// The engine behind the buttons. It does NOT reimplement anything -- it runs the
// exact same install.sh / uninstall.sh (or .ps1) the terminal one-liners run,
// only elevated and headless, and streams progress back to the window.
//
// Elevation + streaming, portably: a normal user can't install Docker or remove a
// root-owned stack, so the script runs as root/admin. Rather than stream stdout
// out of an elevated process on three OSes, the elevated command redirects
// everything to a log file and writes its exit code to a "done" file; the app
// tails the log for progress and watches the done file for the result.

const cp = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const RAW = 'https://raw.githubusercontent.com/KaspaSilver/Kaspa-Quick-Start/main';

// A private directory per run (0700, ours), never fixed names in the shared temp dir: another
// local account could pre-create /tmp/<name>.done and fake a result, or plant a symlink the root
// shell would write through (KQS-020).
const runDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kqs-'));
// What a root shell writes (macOS's log, the done file) goes in a folder that shell makes
// itself, in the sticky /tmp, never in the user's run directory: anything running as the
// user could put a symlink there that root would then write through. The app only
// names it; mkdir refuses a name that already exists, and the done file is believed only
// from a folder root owns.
const rootOutDir = () => path.join('/tmp', `kqs-out-${crypto.randomBytes(8).toString('hex')}`);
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

function posixBootstrap(scriptFile, args, logFile, doneFile, { toLog = false } = {}) {
  const dir = stackDir();
  const uid = process.getuid ? process.getuid() : 0;
  const gid = process.getgid ? process.getgid() : 0;
  // Downloaded to a file first, never piped: `curl | bash` reports bash's exit code, so
  // an offline machine "succeeded", and a transfer cut short ran half a script.
  //
  // Downloaded by the elevated shell itself, into a folder mktemp makes for root (0700,
  // root's, in the sticky /tmp). This run's private directory belongs to the user, so
  // anything running as the user could have swapped the script between the download
  // and root running it (KQS audit #17). The script still comes from main: the repo
  // has no release tags to pin it to and no published hash to check it against.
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
  // The exit code goes to the done file. The leading echo proves capture is live.
  const body =
    `export KASPA_YES=1 KASPA_STACK_DIR=${sh(dir)}; ${pathline}` +
    `echo "[installer] starting, running as $(id -un)"; ` +
    `${runline}; ` +
    `[ -d ${sh(dir)} ] && find ${sh(dir)} -path ${sh(path.join(dir, 'conf', 'bot'))} -prune -o ! -uid ${uid} -exec chown -h ${uid}:${gid} {} + 2>/dev/null; ` +
    `printf '%s' "$code" > ${sh(`${doneFile}.tmp`)} && mv -f ${sh(`${doneFile}.tmp`)} ${sh(doneFile)}; ` +
    `echo "[installer] finished with code $code"`;
  const outDir = path.dirname(doneFile);
  const mkout = `umask 022; mkdir -m 755 ${sh(outDir)} || { echo "[installer] ${outDir} already exists, so nothing was run."; exit 1; }; `;
  // Two ways the app gets progress, one per elevation channel:
  //   - Linux (pkexec) streams the child's stdout/stderr live, so leave output on
  //     the pipe the app captures.
  //   - macOS (osascript "do shell script") BUFFERS all output and only returns it
  //     when the command finishes -- so a live pipe shows nothing until the very
  //     end (the "stuck on Starting up" bug). Redirect to the log file instead;
  //     the app tails it every 500ms. bash flushes each `==>` step line to the file
  //     as it runs, and install.sh drops its ANSI colors when stdout isn't a tty,
  //     so the panel gets clean, live step text. osascript's OWN stderr (a
  //     dismissed password prompt) still reaches the app, since only the inner
  //     command's output is redirected here.
  return mkout + (toLog ? `{ ${body} ; } > ${sh(logFile)} 2>&1` : body);
}

function launchWindows(scriptFile, args, logFile, doneFile, cap) {
  const argline = args.join(' ');
  // The script is fetched by the elevated process and run from memory, so there is
  // no file on disk for anything running as the user to swap before it runs.
  // `*> file` streams every stream to the log live (the redirect flushes as the
  // script runs, so the app tails it in real time). Under Windows PowerShell it
  // writes UTF-16 -- the app decodes the log as UTF-16 on Windows to match (a
  // plain UTF-8 read showed spaced-out gibberish with a leading "??" BOM). $c=0
  // on a clean run: the install signals success by REACHING THE END, not via
  // $LASTEXITCODE, which stray native subcommands inside the script can leave
  // non-zero even on success.
  const inner =
    `$ErrorActionPreference='Continue'; ` +
    `try { & ([scriptblock]::Create((irm ${RAW}/${scriptFile}))) ${argline} *> ${psq(logFile)}; $c=0 } ` +
    `catch { $_ | Out-File -Append -Encoding utf8 ${psq(logFile)}; $c=1 }; ` +
    `if ($null -eq $c) { $c = 0 }; Set-Content -Encoding ascii -LiteralPath ${psq(doneFile)} -Value $c`;
  const b64 = Buffer.from(inner, 'utf16le').toString('base64');
  // -Wait is the fix for the false "cancelled": without it, Start-Process returns
  // the instant the elevated process is launched (not when it finishes), so the
  // app saw its child exit within a second and, finding no done-file yet, declared
  // the install cancelled while it was in fact still running. -Wait blocks until
  // the elevated install actually finishes and has written the done-file.
  const outer = `Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${b64}'`;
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
    // toLog: osascript buffers the command's output to the very end, so stream via
    // the log file the app tails instead (see posixBootstrap).
    const inner = posixBootstrap(`${base}.sh`, posixArgs, logFile, doneFile, { toLog: true });
    const script = `do shell script ${osa(inner)} with administrator privileges`;
    return cp.spawn('osascript', ['-e', script], CAP);
  }
  if (process.platform === 'win32') {
    return launchWindows(`${base}.ps1`, winArgs, logFile, doneFile, CAP);
  }
  return null;
}

function run(base, posixArgs, winArgs, { onLine = () => {}, onDone = () => {} } = {}) {
  const posix = process.platform !== 'win32';
  // Windows' elevated shell writes as the same user, so its files stay in the run directory.
  const dir = posix ? rootOutDir() : runDir();
  const logFile = path.join(dir, `kaspa-quick-start-${base}.log`);
  const doneFile = path.join(dir, `kaspa-quick-start-${base}.done`);
  if (!posix) {
    try { fs.writeFileSync(logFile, ''); } catch { /* best effort */ }
    try { fs.rmSync(doneFile, { force: true }); } catch { /* best effort */ }
  }
  // A done file counts only from a folder root made, not one planted under the same name.
  const trusted = () => {
    if (!posix) return true;
    try { const st = fs.lstatSync(dir); return st.isDirectory() && st.uid === 0; } catch { return false; }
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
  const handleLine = (line) => {
    const m = line.match(/https?:\/\/localhost:\d+/);
    if (m) panelUrl = m[0];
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

  const finish = (result) => {
    if (settled) return;
    settled = true;
    clearInterval(timer);
    pump();
    onDone({ url: panelUrl, ...result });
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

  return { logFile };
}

// No port means none is passed, so the script keeps the one in an existing .env (the
// panel can change it) and uses 8420 on a first install. The window sends one only
// when the person changed the box.
const runInstall = ({ port, ...handlers } = {}) => {
  const p = Number(port) > 0 ? String(Number(port)) : null;
  return run('install', p ? ['--gui-port', p] : [], p ? ['-Yes', '-GuiPort', p] : ['-Yes'], handlers);
};
// Both choices are passed explicitly. The scripts' own default is the full wipe, while
// the window's default (box unchecked) keeps the chain and the data.
const runUninstall = ({ deleteData = false, ...handlers } = {}) =>
  run('uninstall', [deleteData ? '--delete-data' : '--keep-data'], ['-Yes', deleteData ? '-DeleteData' : '-KeepData'], handlers);

module.exports = { runInstall, runUninstall };
