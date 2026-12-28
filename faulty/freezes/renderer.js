document.getElementById('note-form').addEventListener('submit', (event) => {
  event.preventDefault();
  // Intentionally hang the renderer thread forever.
  while (true) {}
});
