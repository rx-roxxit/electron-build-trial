const { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

let mainWindow = null;
let aboutWindow = null;
let tray = null;

function notesFilePath() {
  return path.join(app.getPath('userData'), 'notes.json');
}

function readNotes() {
  try {
    const raw = fs.readFileSync(notesFilePath(), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeNotes(notes) {
  const filePath = notesFilePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(notes, null, 2), 'utf8');
  return notes;
}

function addNote(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) {
    return readNotes();
  }
  const notes = readNotes();
  notes.push({ id: `${Date.now()}-${notes.length + 1}`, text: trimmed });
  return writeNotes(notes);
}

function notifyNotesUpdated(notes) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('notes:updated', notes);
  }
}

function createAboutWindow() {
  if (aboutWindow && !aboutWindow.isDestroyed()) {
    aboutWindow.focus();
    return;
  }

  aboutWindow = new BrowserWindow({
    width: 380,
    height: 240,
    title: 'About Quick Notes',
    parent: mainWindow ?? undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  aboutWindow.loadFile(path.join(__dirname, 'about.html'));
  aboutWindow.on('closed', () => {
    aboutWindow = null;
  });
}

function createTray() {
  // 16x16 solid blue PNG encoded inline to avoid extra asset files.
  const iconDataUrl =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGklEQVR42mNgGGngPxQPHDWoYVQMDQwAAAIAAP//AwBzAgEBOcM6SwAAAABJRU5ErkJggg==';
  const icon = nativeImage.createFromDataURL(iconDataUrl);
  tray = new Tray(icon);
  tray.setToolTip('Quick Notes');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: 'Show Quick Notes',
        click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.show();
            mainWindow.focus();
          }
        }
      },
      {
        label: 'Add Note From Tray',
        click: () => {
          const notes = addNote('Added from tray');
          notifyNotesUpdated(notes);
        }
      },
      { type: 'separator' },
      { label: 'Quit', role: 'quit' }
    ])
  );
}

function buildMenu() {
  const menu = Menu.buildFromTemplate([
    {
      label: 'Notes',
      submenu: [
        {
          label: 'Add Sample Note',
          accelerator: 'CmdOrCtrl+Shift+N',
          click: () => {
            const notes = addNote('Added from menu');
            notifyNotesUpdated(notes);
          }
        }
      ]
    }
  ]);
  Menu.setApplicationMenu(menu);
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 680,
    height: 520,
    title: 'Quick Notes',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

ipcMain.handle('notes:list', () => readNotes());
ipcMain.handle('notes:add', (_event, text) => addNote(text));
ipcMain.handle('notes:info', () => ({
  name: 'Quick Notes',
  version: app.getVersion(),
  count: readNotes().length,
  userData: app.getPath('userData')
}));
ipcMain.handle('window:about', () => {
  createAboutWindow();
  return true;
});
ipcMain.handle('notes:import', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Import Notes',
    properties: ['openFile'],
    filters: [{ name: 'Text files', extensions: ['txt'] }]
  });
  if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
    return { canceled: true, notes: readNotes() };
  }
  const content = fs.readFileSync(result.filePaths[0], 'utf8');
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const notes = readNotes();
  for (const line of lines) {
    notes.push({ id: `${Date.now()}-${notes.length + 1}`, text: line });
  }
  return { canceled: false, importedCount: lines.length, notes: writeNotes(notes) };
});
ipcMain.handle('notes:clear', async () => {
  const result = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Clear Notes',
    message: 'Delete all saved notes?',
    buttons: ['Cancel', 'Clear all'],
    defaultId: 0,
    cancelId: 0
  });
  if (result.response !== 1) {
    return { cleared: false, notes: readNotes() };
  }
  return { cleared: true, notes: writeNotes([]) };
});

app.whenReady().then(() => {
  buildMenu();
  createMainWindow();
  try {
    createTray();
  } catch (err) {
    // Some headless Linux environments may not expose a system tray.
    console.warn('Tray creation skipped:', err.message);
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createMainWindow();
  }
});
