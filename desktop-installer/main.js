'use strict';
const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('node:path');
const { runInstall, runUninstall } = require('./installer');

let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 620,
    height: 640,
    resizable: false,
    title: 'Kaspa Quick Start',
    backgroundColor: '#0b0f0e',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  return win;
}

// An install keeps running even if the user closes the window: the elevated
// script writes to its own log file, not to us, so it does not notice we are
// gone. On Windows and Linux closing the window quits the app; on macOS the app
// stays up and keeps tailing the log, so a stray progress line can arrive after
// the window is gone. Sending to a destroyed window throws "Object has been
// destroyed" and crashes the main process. Always aim at the current, live
// window and drop the message if there isn't one.
function send(channel, payload) {
  if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
    win.webContents.send(channel, payload);
  }
}

// One copy of the app at a time. A second one could start a second install over the first
// (whose window may already be closed), and its sweep of old output folders could delete
// the first one's result before the first had read it. Opening the app again brings the
// running one forward instead.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    } else if (app.isReady()) {
      createWindow();
    }
  });
  app.whenReady().then(start);
}

function start() {
  createWindow();

  const stream = {
    onLine: (line) => send('install:line', line),
    onDone: (result) => send('install:done', result),
  };

  // The log's path comes with the result, and only when the log is still there to read.
  ipcMain.handle('install:start', (_e, port) => {
    runInstall({ port, ...stream });
    return true;
  });
  ipcMain.handle('uninstall:start', (_e, deleteData) => {
    runUninstall({ deleteData: Boolean(deleteData), ...stream });
    return true;
  });

  // Only this machine's own panel. Parsed rather than matched: a pattern that checks only
  // how the string starts lets http://localhost:1@evil.example (a user name, then the real
  // host) through.
  ipcMain.handle('panel:open', (_e, url) => {
    const target = panelUrl(url);
    if (target) shell.openExternal(target);
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

// The URL as it will be opened, or null unless it is http(s) on localhost or 127.0.0.1,
// with no user name or password in it.
function panelUrl(url) {
  if (typeof url !== 'string') return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') return null;
  if (u.username || u.password) return null;
  return u.href;
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
