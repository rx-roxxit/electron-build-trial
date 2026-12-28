const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('notesApi', {
  list: () => ipcRenderer.invoke('notes:list'),
  add: (text) => ipcRenderer.invoke('notes:add', text),
  info: () => ipcRenderer.invoke('notes:info'),
  openAbout: () => ipcRenderer.invoke('window:about'),
  importFromFile: () => ipcRenderer.invoke('notes:import'),
  clearAll: () => ipcRenderer.invoke('notes:clear'),
  onUpdated: (handler) => {
    const listener = (_event, notes) => handler(notes);
    ipcRenderer.on('notes:updated', listener);
    return () => ipcRenderer.removeListener('notes:updated', listener);
  }
});
