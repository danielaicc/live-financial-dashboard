document.getElementById('login-form').onsubmit = async (event) => {
  event.preventDefault();
  const error = document.getElementById('login-error');
  error.hidden = true;
  const res = await fetch('/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: document.getElementById('password').value }),
  });
  if (res.ok) return location.replace('/');
  const data = await res.json().catch(() => ({}));
  error.textContent = data.error || 'Could not sign in.';
  error.hidden = false;
};
