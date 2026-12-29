'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/** 只暴露窗口控制与截屏能力，页面代码仍按普通网页运行。 */
contextBridge.exposeInMainWorld('desktopAPI', {
  captureScreen: () => ipcRenderer.invoke('screen:capture'),
  getState: () => ipcRenderer.invoke('window:get-state'),
  setAlwaysOnTop: (value) => ipcRenderer.invoke('window:set-always-on-top', value),
  setOpacity: (value) => ipcRenderer.invoke('window:set-opacity', value),
  setStealth: (value) => ipcRenderer.invoke('window:set-stealth', value),
  setRoom: (value) => ipcRenderer.invoke('window:set-room', value),
  minimize: () => ipcRenderer.invoke('window:minimize'),
  close: () => ipcRenderer.invoke('window:close'),
  onCaptureShortcut: (callback) => ipcRenderer.on('shortcut:capture', () => callback()),
  onStealthChange: (callback) => ipcRenderer.on('window:stealth-changed', (_e, value) => callback(value)),
});
