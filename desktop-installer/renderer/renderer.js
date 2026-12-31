'use strict';
const $ = (id) => document.getElementById(id);
const VIEWS = ['idle', 'confirm', 'running', 'ok', 'removed', 'fail'];
let panelUrl = null;
let requestedPort = 8420;
let mode = 'install';

function show(view) {
  for (const v of VIEWS) $(v).style.display = v === view ? 'block' : 'none';
}

// A whole number from 1 to 65535: the box's min and max are not checked when it is read, and
// 99999 or 1.5 would only fail minutes later, after the build.
const validPort = (v) => /^\d{1,5}$/.test(String(v).trim()) && Number(v) >= 1 && Number(v) <= 65535;
const PORT_HINT = 'Change this if port 8420 is already used by another app on this machine.';

function beginInstall() {
  // The box left at its default sends no port, so a reinstall keeps the one the panel
  // may have moved to (install.sh reads it from .env) instead of forcing 8420 back.
  const changed = $('port').value !== $('port').defaultValue;
  if (changed && !validPort($('port').value)) {
    show('idle');
    $('porthint').textContent = 'The port must be a whole number from 1 to 65535.';
    $('port').focus();
    return;
  }
  $('porthint').textContent = PORT_HINT;
  mode = 'install';
  requestedPort = changed ? Number($('port').value) : 8420;
  $('step').textContent = 'Starting up';
  $('log').textContent = '';
  $('dockernote').style.display = 'none';
  show('running');
  window.kqs.startInstall(changed ? requestedPort : null);
}

function beginUninstall(wipe) {
  mode = 'uninstall';
  $('step').textContent = 'Starting up';
  $('log').textContent = '';
  $('dockernote').style.display = 'none';
  show('running');
  window.kqs.startUninstall(wipe);
}

$('install').addEventListener('click', beginInstall);
$('reinstall').addEventListener('click', beginInstall);
$('open').addEventListener('click', () => window.kqs.openPanel(panelUrl));
$('uninstall').addEventListener('click', () => show('confirm'));
$('cancel').addEventListener('click', () => show('idle'));
$('do-uninstall').addEventListener('click', () => beginUninstall($('wipe').checked));
$('retry').addEventListener('click', () => (mode === 'uninstall' ? show('confirm') : beginInstall()));

window.kqs.onLine((line) => {
  const step = line.match(/^==>\s*(.+)$/);
  if (step) $('step').textContent = step[1];
  // Surface the Docker Desktop guidance while that phase runs (macOS/Windows),
  // then retire it once the daemon is up and the stack is being built.
  if (/Docker Desktop|Docker daemon/i.test(line)) $('dockernote').style.display = 'block';
  else if (/docker compose|Building|Pulling|Fetching|Downloading the stack|control panel/i.test(line)) $('dockernote').style.display = 'none';
  const log = $('log');
  log.textContent += line + '\n';
  log.scrollTop = log.scrollHeight;
});

window.kqs.onDone((result) => {
  if (result && result.ok) {
    if (mode === 'uninstall') {
      $('removedmsg').textContent = 'Docker was left installed. You can install again any time.';
      show('removed');
    } else {
      // Prefer the real URL parsed from the install output (it reflects the port
      // the panel actually bound, even if it was auto-moved). Fall back to the
      // port the user chose -- never a hard-coded 8420, which would point at
      // whatever else is on 8420.
      panelUrl = result.url || `http://localhost:${requestedPort}`;
      $('url').textContent = panelUrl;
      show('ok');
    }
    return;
  }
  $('failtitle').textContent = mode === 'uninstall' ? 'Uninstall did not finish' : 'Install did not finish';
  $('failmsg').textContent =
    (result && (result.error || (result.cancelled ? 'Cancelled.' : `Exit code ${result.code}`))) ||
    'Something went wrong. Check the log and try again.';
  $('faillog').textContent = ($('log').textContent || '').split('\n').slice(-40).join('\n').trim() || '(no output was captured)';
  $('logpath').textContent = result && result.logFile ? `Full log: ${result.logFile}` : '';
  show('fail');
});
