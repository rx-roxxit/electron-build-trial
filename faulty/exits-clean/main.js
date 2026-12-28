const { app } = require('electron');

app.whenReady().then(() => {
  app.exit(0);
});
