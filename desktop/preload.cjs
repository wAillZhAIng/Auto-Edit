'use strict';
const {contextBridge, ipcRenderer} = require('electron');

contextBridge.exposeInMainWorld('VideoFusionDesktop', {
  loadAiSettings: () => ipcRenderer.invoke('videofusion:ai-settings:load'),
  saveAiSettings: settings => ipcRenderer.invoke('videofusion:ai-settings:save', settings),
  jianying: {
    connect: () => ipcRenderer.invoke('videofusion:jianying:connect'),
    callTool: (name, args = {}, timeoutMs) =>
      ipcRenderer.invoke('videofusion:jianying:call-tool', {name, args, timeoutMs}),
    chooseExportDir: () => ipcRenderer.invoke('videofusion:jianying:choose-export-dir'),
    disconnect: () => ipcRenderer.invoke('videofusion:jianying:disconnect'),
  },
});
