const form = document.getElementById('note-form');
const input = document.getElementById('note-input');
const list = document.getElementById('notes-list');
const emptyState = document.getElementById('empty-state');
const countBadge = document.getElementById('count-badge');
const statusEl = document.getElementById('status');
const aboutBtn = document.getElementById('about-btn');
const importBtn = document.getElementById('import-btn');
const clearBtn = document.getElementById('clear-btn');

function setStatus(message) {
  statusEl.textContent = message;
}

function renderNotes(notes) {
  list.textContent = '';
  for (const note of notes) {
    const li = document.createElement('li');
    li.className = 'note-item';
    li.textContent = note.text;
    list.appendChild(li);
  }
  emptyState.hidden = notes.length > 0;
  countBadge.textContent = notes.length === 1 ? '1 note' : `${notes.length} notes`;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (!text) {
    setStatus('Enter some text first.');
    return;
  }
  const notes = await window.notesApi.add(text);
  input.value = '';
  renderNotes(notes);
  setStatus(`Added: ${text}`);
});

aboutBtn.addEventListener('click', async () => {
  await window.notesApi.openAbout();
  setStatus('Opened About window.');
});

importBtn.addEventListener('click', async () => {
  const result = await window.notesApi.importFromFile();
  renderNotes(result.notes);
  if (result.canceled) {
    setStatus('Import canceled.');
  } else {
    setStatus(`Imported ${result.importedCount} note(s).`);
  }
});

clearBtn.addEventListener('click', async () => {
  const result = await window.notesApi.clearAll();
  renderNotes(result.notes);
  setStatus(result.cleared ? 'All notes cleared.' : 'Clear canceled.');
});

window.notesApi.onUpdated((notes) => {
  renderNotes(notes);
  setStatus('Notes updated.');
});

window.notesApi.list().then((notes) => {
  renderNotes(notes);
});
