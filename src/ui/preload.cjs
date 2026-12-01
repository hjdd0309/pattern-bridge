'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getReport: () => ipcRenderer.invoke('get-report'),
});
