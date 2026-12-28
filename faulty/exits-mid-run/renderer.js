document.getElementById('note-form').addEventListener('submit', (event) => {
  event.preventDefault();
  window.crashApi.exitNow();
});
