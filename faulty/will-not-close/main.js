const { app, BrowserWindow } = require('electron');
const path = require('node:path');

app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 680,
    height: 520,
    title: 'Quick Notes',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  win.on('close', (event) => {
    event.preventDefault();
  });
  win.loadFile(path.join(__dirname, 'index.html'));
});

app.on('before-quit', (event) => {
  event.preventDefault();
});

app.on('window-all-closed', () => {
  // Refuse to quit.
});
