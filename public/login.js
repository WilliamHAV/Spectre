const form = document.querySelector('#login');
form.onsubmit = async (e) => {
  e.preventDefault();
  const btn = form.querySelector('button');
  btn.disabled = true;
  document.querySelector('#error').textContent = '';
  try {
    const res = await fetch('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: document.querySelector('#email').value, password: document.querySelector('#password').value }),
    });
    if (res.ok) return location.assign('/');
    const data = await res.json().catch(() => ({}));
    document.querySelector('#error').textContent = data.error || 'Sign-in failed';
  } finally {
    btn.disabled = false;
  }
};
