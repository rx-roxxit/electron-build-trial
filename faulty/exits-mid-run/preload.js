const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('crashApi', {
  exitNow: () => ipcRenderer.send('crash-now')
});
