(function () {
  'use strict';
  const params = new URLSearchParams(window.location.search);
  const next = params.get('next');
  const login = document.getElementById('googleLogin');
  if (login && next && next.startsWith('/') && !next.startsWith('//')) {
    login.href = `/auth/google?next=${encodeURIComponent(next)}`;
  }

  const messages = {
    failed: 'Google sign-in could not be completed. Please try again.',
    not_allowed: 'That Google account is not approved for this private vault.',
    not_configured: 'Google sign-in is not configured on this deployment yet.',
  };
  const error = document.getElementById('loginError');
  const message = messages[params.get('error')];
  if (error && message) {
    error.textContent = message;
    error.hidden = false;
  } else if (error && params.get('logged_out') === '1') {
    error.textContent = 'You have been signed out.';
    error.hidden = false;
  }
})();
