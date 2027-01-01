const $ = (id) => document.getElementById(id);

function showError(message) {
  $('error').textContent = message || '';
  $('error').hidden = !message;
}

async function choose(button, busyText, action) {
  const label = button.textContent;
  showError('');
  $('here').disabled = $('open').disabled = true;
  button.textContent = busyText;
  // On success the app closes this window.
  const result = await action().catch(() => null);
  if (result?.ok) return;
  button.textContent = label;
  $('here').disabled = $('open').disabled = false;
  showError(result?.error || 'That did not work. Try again.');
  $('address').focus();
}

$('here').onclick = () => choose($('here'), 'Opening…', () => window.connect.useThisComputer());
$('form').onsubmit = (event) => {
  event.preventDefault();
  void choose($('open'), 'Looking for it…', () => window.connect.useAddress($('address').value));
};

window.connect.state().then((state) => {
  if (state.address) $('address').value = state.address;
  if (state.hasLocalData) {
    $('here-text').textContent = 'Use the data that is already on this computer.';
    $('here').textContent = 'Use this computer';
    $('stays').hidden = false;
  }
  showError(state.error);
});
