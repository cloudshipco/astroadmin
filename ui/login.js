/**
 * The sign-in form. Everything this page runs is served by the admin itself:
 * a script from anywhere else could read the password.
 */

import { readJson } from '/api-response.js';

const form = document.getElementById('loginForm');
const errorBox = document.getElementById('loginError');
const submitButton = document.getElementById('loginSubmit');

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = message === '';
}

function setSigningIn(signingIn) {
  submitButton.disabled = signingIn;
  submitButton.textContent = signingIn ? 'Signing in...' : 'Sign In';
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (submitButton.disabled) return;
  showError('');
  setSigningIn(true);
  try {
    const response = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: form.elements.username.value, password: form.elements.password.value }),
    });
    const result = await readJson(response);
    if (result.success) window.location.href = '/dashboard';
    else showError(result.error || 'Invalid username or password');
  } catch (error) {
    // A 429, the app's or nginx's, says when to try again.
    showError(error.rateLimited ? error.message : 'Failed to connect to server');
  } finally {
    setSigningIn(false);
  }
});

// Someone already signed in has no use for the form.
try {
  const session = await readJson(await fetch('/api/session'));
  if (session.authenticated) window.location.href = '/dashboard';
} catch {
  // The form still works, and says so if the server does not answer.
}
