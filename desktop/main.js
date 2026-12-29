'use strict';

/**
 * Noetix-Orin 桌面悬浮窗（Electron）
 * - 无边框拖动（前端 -webkit-app-region: drag）+ 原生任意缩放
 * - 置顶、透明度、窗口尺寸/位置自动记忆（window-state.json）
 * - 录屏隐身：setContentProtection → Windows SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)
 * - 一键截屏：desktopCapturer 直接取主屏，无权限弹窗，且自身窗口不进入画面
 */

const { app, BrowserWindow, ipcMain, desktopCapturer, globalShortcut, screen, shell } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const STATE_FILE = path.join(__dirname, 'window-state.json');
const DEFAULT_URL = 'https://thesis-defense-listen.app.workbuddy.host/?sharecode=5XDZZRLWKC';

const DEFAULT_STATE = {
  bounds: { width: 1180, height: 820 },
  opacity: 0.96,
  alwaysOnTop: true,
  stealth: true,
};

function readConf() {
  const out = {};
  for (const file of [path.join(ROOT, 'proxy.conf'), path.join(__dirname, 'window.conf')]) {
    try {
      if (!fs.existsSync(file)) continue;
      for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const m = /^\s*([a-zA-Z_-]+)\s*=\s*(.+?)\s*$/.exec(line);
        if (m) out[m[1].toLowerCase()] = m[2];
      }
    } catch (_) { /* 配置文件损坏时回落到默认地址 */ }
  }
  return out;
}

function targetUrl() {
  const conf = readConf();
  const raw = process.env.DEFENSE_WINDOW_URL || conf.url || DEFAULT_URL;
  try {
    const u = new URL(raw);
    // 与本机 Whisper 回环代理保持一致：房间码一致才能收到转写推送
    if (conf.room && !u.searchParams.has('room')) u.searchParams.set('room', conf.room);
    return u.toString();
  } catch (_) {
    return DEFAULT_URL;
  }
}

function loadState() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}; } catch (_) { /* 首次启动 */ }
  const state = {
    ...DEFAULT_STATE,
    ...saved,
    bounds: { ...DEFAULT_STATE.bounds, ...(saved.bounds || {}) },
  };
  const display = screen.getPrimaryDisplay().workArea;
  const b = state.bounds;
  // 屏幕分辨率变化 / 上次记录跑到屏幕外时，收敛到可见区域
  b.width = Math.max(420, Math.min(Math.round(b.width), display.width));
  b.height = Math.max(360, Math.min(Math.round(b.height), display.height));
  if (typeof b.x === 'number' && typeof b.y === 'number') {
    b.x = Math.max(display.x, Math.min(b.x, display.x + display.width - 120));
    b.y = Math.max(display.y, Math.min(b.y, display.y + display.height - 80));
  }
  state.opacity = Math.max(0.3, Math.min(1, Number(state.opacity) || 0.96));
  state.alwaysOnTop = state.alwaysOnTop !== false;
  state.stealth = state.stealth !== false;
  return state;
}

let win = null;
let state = null;
let saveTimer = null;

function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      if (win && !win.isDestroyed()) state.bounds = win.getBounds();
      fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
    } catch (_) { /* 只读目录时不记忆，不影响使用 */ }
  }, 350);
}

function notifyStealth() {
  if (win && !win.isDestroyed()) win.webContents.send('window:stealth-changed', state.stealth);
}

async function captureScreen() {
  // 截屏瞬间强制排除自身窗口；WDA_EXCLUDEFROMCAPTURE 在下一次桌面合成后生效
  const wasProtected = win.isContentProtected();
  if (!wasProtected) win.setContentProtection(true);
  await new Promise((r) => setTimeout(r, 140));
  try {
    const display = screen.getPrimaryDisplay();
    const scale = display.scaleFactor || 1;
    const maxEdge = 1920;
    const ratio = Math.min(1, maxEdge / Math.max(display.size.width * scale, display.size.height * scale));
    const thumbnailSize = {
      width: Math.max(320, Math.round(display.size.width * scale * ratio)),
      height: Math.max(240, Math.round(display.size.height * scale * ratio)),
    };
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize, fetchWindowIcons: false });
    const primary = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
    return primary?.thumbnail?.toDataURL() || '';
  } finally {
    if (!wasProtected) win.setContentProtection(false);
  }
}

function createWindow() {
  state = loadState();
  win = new BrowserWindow({
    ...state.bounds,
    minWidth: 420,
    minHeight: 360,
    frame: false,
    resizable: true,
    alwaysOnTop: state.alwaysOnTop,
    backgroundColor: '#f4f6fb',
    title: 'Noetix-Orin 毕设答辩助手',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.setOpacity(state.opacity);
  win.setAlwaysOnTop(state.alwaysOnTop, 'screen-saver');
  win.setContentProtection(state.stealth);
  win.loadURL(targetUrl());

  win.on('resized', persist);
  win.on('moved', persist);
  win.on('close', () => { clearTimeout(saveTimer); if (win && !win.isDestroyed()) state.bounds = win.getBounds(); try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8'); } catch (_) {} });
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });

  // Alt+S 一键截屏；Alt+H 临时隐藏/显示窗口（录屏前双保险）
  globalShortcut.register('Alt+S', () => { if (win && !win.isDestroyed()) win.webContents.send('shortcut:capture'); });
  globalShortcut.register('Alt+H', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isVisible()) win.hide(); else { win.show(); win.focus(); }
  });
}

ipcMain.handle('window:get-state', () => ({
  opacity: state.opacity,
  alwaysOnTop: state.alwaysOnTop,
  stealth: state.stealth,
  bounds: win.getBounds(),
}));
ipcMain.handle('window:set-always-on-top', (_e, value) => {
  state.alwaysOnTop = Boolean(value);
  win.setAlwaysOnTop(state.alwaysOnTop, 'screen-saver');
  persist();
  return state.alwaysOnTop;
});
ipcMain.handle('window:set-opacity', (_e, value) => {
  state.opacity = Math.max(0.3, Math.min(1, Number(value) || 0.96));
  win.setOpacity(state.opacity);
  persist();
  return state.opacity;
});
ipcMain.handle('window:set-stealth', (_e, value) => {
  state.stealth = Boolean(value);
  win.setContentProtection(state.stealth);
  persist();
  notifyStealth();
  return state.stealth;
});
ipcMain.handle('window:minimize', () => win.minimize());
ipcMain.handle('window:close', () => win.close());
ipcMain.handle('screen:capture', captureScreen);

app.whenReady().then(createWindow);
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());
