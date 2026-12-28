const { app } = require('electron');

// Keep the event loop alive without ever creating a BrowserWindow.
const keepAlive = setInterval(() => {}, 60000);

app.whenReady().then(() => {
  // Intentionally do not create any window.
});

app.on('before-quit', () => {
  clearInterval(keepAlive);
});
