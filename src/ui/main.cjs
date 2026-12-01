'use strict';

// Dashboard window (npm run ui). Read-only: it shows what the collector and
// guardian recorded and never starts, stops or changes them.
//
// Numbers come from src/guardian/report.ts, run in a child process
// (query-helper.ts) because the TypeScript sources and better-sqlite3 live
// in the project's Node, not in Electron's.

const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, nativeTheme } = require('electron');
const path = require('path');
const { spawn } = require('child_process');

const PROJECT_ROOT = path.resolve(__dirname, '../../');

let mainWindow = null;
let tray = null;
app.isQuitting = false;

function makeTrayIcon() {
  const size = 16;
  const buf = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    buf[i * 4] = 212; buf[i * 4 + 1] = 120; buf[i * 4 + 2] = 37; buf[i * 4 + 3] = 255; // BGRA
  }
  return nativeImage.createFromBuffer(buf, { width: size, height: size });
}

// No shell: the project path can contain spaces and non-ASCII characters.
function runQuery(name) {
  const helper = path.join(__dirname, 'query-helper.ts');
  return new Promise((resolve, reject) => {
    const proc = spawn('node', ['--import', 'tsx', helper, name], { cwd: PROJECT_ROOT, windowsHide: true });
    let out = '';
    let err = '';
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.stderr.on('data', (d) => { err += d.toString(); });
    proc.on('error', reject);
    proc.on('exit', (code) => {
      if (code !== 0) return reject(new Error(err.trim().split('\n').pop() || `query-helper exit ${code}`));
      // The helper prints one JSON line last; anything before it is a stray log.
      const line = out.trim().split('\n').pop() || '';
      try { resolve(JSON.parse(line)); } catch { reject(new Error('bad report output')); }
    });
  });
}

ipcMain.handle('get-report', () => runQuery('report'));

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180, height: 820,
    minWidth: 900, minHeight: 600,
    title: '바른생활지킴이 대시보드',
    icon: makeTrayIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    show: false,
    autoHideMenuBar: true,
  });
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('close', (event) => {
    if (!app.isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
}

function createTray() {
  tray = new Tray(makeTrayIcon());
  tray.setToolTip('바른생활지킴이 대시보드');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '대시보드 열기', click: () => { mainWindow.show(); mainWindow.focus(); } },
    { type: 'separator' },
    { label: '종료', click: () => { app.isQuitting = true; app.quit(); } },
  ]));
  tray.on('double-click', () => { mainWindow.show(); mainWindow.focus(); });
}

app.whenReady().then(() => {
  nativeTheme.themeSource = 'light'; // the design is light-only
  createWindow();
  createTray();
});

app.on('window-all-closed', () => {});
app.on('before-quit', () => { app.isQuitting = true; });
