const form = document.getElementById('login-form');
const input = document.getElementById('password');
const error = document.getElementById('login-error');
const button = document.getElementById('login-btn');
const toggle = document.getElementById('pw-toggle');

toggle.onclick = () => {
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  toggle.setAttribute('aria-pressed', String(show));
  toggle.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  input.focus();
};

form.onsubmit = async (event) => {
  event.preventDefault();
  error.hidden = true;
  button.classList.add('busy');
  button.disabled = true;
  try {
    const res = await fetch('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: input.value }),
    });
    if (res.ok) return location.replace('/');
    const data = await res.json().catch(() => ({}));
    error.textContent = data.error || 'Could not sign in.';
  } catch {
    error.textContent = 'Could not reach the dashboard. Check your connection and try again.';
  }
  error.hidden = false;
  button.classList.remove('busy');
  button.disabled = false;
  form.classList.remove('shake');
  void form.offsetWidth;
  form.classList.add('shake');
  input.select();
};

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

