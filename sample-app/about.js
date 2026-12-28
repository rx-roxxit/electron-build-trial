window.notesApi.info().then((info) => {
  document.getElementById('about-version').textContent = `Version: ${info.version}`;
  document.getElementById('about-count').textContent = `Saved notes: ${info.count}`;
});
