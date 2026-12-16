'use strict';

const crypto = require('crypto');

const GOOGLE_AUTHORIZATION_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_JWKS_URI = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const LOGIN_TRANSACTION_TTL_SECONDS = 10 * 60;
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const JWKS_CACHE_MS = 60 * 60 * 1000;

function clean(value) {
  return String(value || '').trim();
}

function parseAllowedEmails(value) {
  return new Set(
    clean(value)
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean)
  );
}

function base64UrlEncode(value) {
  return Buffer.from(value).toString('base64url');
}

function base64UrlDecodeJson(value) {
  return JSON.parse(Buffer.from(String(value || ''), 'base64url').toString('utf8'));
}

function timingSafeStringEqual(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function authError(message, code = 'google_auth_failed') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function createGoogleAuth(env = process.env, options = {}) {
  const clientId = clean(env.GOOGLE_CLIENT_ID);
  const clientSecret = clean(env.GOOGLE_CLIENT_SECRET);
  const allowedEmails = parseAllowedEmails(env.STASHOV_ALLOWED_GOOGLE_EMAILS);
  const sessionSecret = clean(env.STASHOV_SESSION_SECRET);
  const authorizationEndpoint = clean(env.GOOGLE_AUTHORIZATION_ENDPOINT) || GOOGLE_AUTHORIZATION_ENDPOINT;
  const tokenEndpoint = clean(env.GOOGLE_TOKEN_ENDPOINT) || GOOGLE_TOKEN_ENDPOINT;
  const jwksUri = clean(env.GOOGLE_JWKS_URI) || GOOGLE_JWKS_URI;
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  const configured = Boolean(clientId || clientSecret || allowedEmails.size || sessionSecret);
  const missing = [];
  if (!clientId) missing.push('GOOGLE_CLIENT_ID');
  if (!clientSecret) missing.push('GOOGLE_CLIENT_SECRET');
  if (!allowedEmails.size) missing.push('STASHOV_ALLOWED_GOOGLE_EMAILS');
  if (sessionSecret.length < 32) missing.push('STASHOV_SESSION_SECRET (at least 32 characters)');
  const ready = missing.length === 0;

  let jwksCache = null;
  let jwksFetchedAt = 0;

  function signPayload(payload) {
    const encoded = base64UrlEncode(JSON.stringify(payload));
    const signature = crypto
      .createHmac('sha256', sessionSecret)
      .update(encoded)
      .digest('base64url');
    return `${encoded}.${signature}`;
  }

  function verifySignedPayload(value) {
    if (!ready || !value) return null;
    const [encoded, signature, extra] = String(value).split('.');
    if (!encoded || !signature || extra) return null;
    const expected = crypto
      .createHmac('sha256', sessionSecret)
      .update(encoded)
      .digest('base64url');
    if (!timingSafeStringEqual(signature, expected)) return null;
    try {
      const payload = base64UrlDecodeJson(encoded);
      return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null;
    } catch (_) {
      return null;
    }
  }

  function transactionKey() {
    return crypto.createHash('sha256').update(`stashov-google-login:${sessionSecret}`).digest();
  }

  function sealPayload(payload) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', transactionKey(), iv);
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(payload), 'utf8'),
      cipher.final(),
    ]);
    return [
      iv.toString('base64url'),
      ciphertext.toString('base64url'),
      cipher.getAuthTag().toString('base64url'),
    ].join('.');
  }

  function openSealedPayload(value) {
    if (!ready || !value) return null;
    const [encodedIv, encodedCiphertext, encodedTag, extra] = String(value).split('.');
    if (!encodedIv || !encodedCiphertext || !encodedTag || extra) return null;
    try {
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        transactionKey(),
        Buffer.from(encodedIv, 'base64url')
      );
      decipher.setAuthTag(Buffer.from(encodedTag, 'base64url'));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(encodedCiphertext, 'base64url')),
        decipher.final(),
      ]).toString('utf8');
      const payload = JSON.parse(plaintext);
      return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null;
    } catch (_) {
      return null;
    }
  }

  function createLoginTransaction(next, nowSeconds = Math.floor(Date.now() / 1000)) {
    const transaction = {
      state: crypto.randomBytes(32).toString('base64url'),
      nonce: crypto.randomBytes(32).toString('base64url'),
      codeVerifier: crypto.randomBytes(48).toString('base64url'),
      next,
      exp: nowSeconds + LOGIN_TRANSACTION_TTL_SECONDS,
    };
    return {
      ...transaction,
      cookieValue: sealPayload({ type: 'google-login', ...transaction }),
    };
  }

  function verifyLoginTransaction(cookieValue, suppliedState, nowSeconds = Math.floor(Date.now() / 1000)) {
    const transaction = openSealedPayload(cookieValue);
    if (!transaction || transaction.type !== 'google-login') return null;
    if (!Number.isFinite(transaction.exp) || transaction.exp <= nowSeconds) return null;
    if (!timingSafeStringEqual(transaction.state, suppliedState)) return null;
    if (!transaction.nonce || !transaction.codeVerifier) return null;
    return transaction;
  }

  function authorizationUrl({ redirectUri, transaction }) {
    const codeChallenge = crypto
      .createHash('sha256')
      .update(transaction.codeVerifier)
      .digest('base64url');
    const url = new URL(authorizationEndpoint);
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('state', transaction.state);
    url.searchParams.set('nonce', transaction.nonce);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('prompt', 'select_account');
    return url.toString();
  }

  async function fetchJson(url, init = {}) {
    if (typeof fetchImpl !== 'function') throw authError('Google sign-in is unavailable.');
    const response = await fetchImpl(url, {
      ...init,
      signal: init.signal || AbortSignal.timeout(10000),
    });
    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch (_) {
      throw authError('Google sign-in returned an invalid response.');
    }
    if (!response.ok) throw authError('Google sign-in could not be completed.');
    return payload;
  }

  async function exchangeCode({ code, redirectUri, codeVerifier }) {
    const body = new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: codeVerifier,
    });
    const payload = await fetchJson(tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!payload.id_token) throw authError('Google did not return an identity token.');
    return payload.id_token;
  }

  async function loadJwks(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && jwksCache && now - jwksFetchedAt < JWKS_CACHE_MS) return jwksCache;
    const payload = await fetchJson(jwksUri, { headers: { accept: 'application/json' } });
    if (!Array.isArray(payload.keys)) throw authError('Google signing keys are unavailable.');
    jwksCache = payload.keys;
    jwksFetchedAt = now;
    return jwksCache;
  }

  async function verifyIdToken(idToken, expectedNonce, nowSeconds = Math.floor(Date.now() / 1000)) {
    const parts = String(idToken || '').split('.');
    if (parts.length !== 3) throw authError('Google identity token is invalid.');
    const [encodedHeader, encodedPayload, encodedSignature] = parts;
    let header;
    let claims;
    try {
      header = base64UrlDecodeJson(encodedHeader);
      claims = base64UrlDecodeJson(encodedPayload);
    } catch (_) {
      throw authError('Google identity token is invalid.');
    }
    if (header.alg !== 'RS256' || !header.kid) throw authError('Google identity token is invalid.');

    let keys = await loadJwks();
    let jwk = keys.find((key) => key.kid === header.kid);
    if (!jwk) {
      keys = await loadJwks(true);
      jwk = keys.find((key) => key.kid === header.kid);
    }
    if (!jwk) throw authError('Google identity token signing key was not found.');

    let verified = false;
    try {
      const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
      verified = crypto.verify(
        'RSA-SHA256',
        Buffer.from(`${encodedHeader}.${encodedPayload}`),
        publicKey,
        Buffer.from(encodedSignature, 'base64url')
      );
    } catch (_) {
      verified = false;
    }
    if (!verified) throw authError('Google identity token signature is invalid.');

    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const email = clean(claims.email).toLowerCase();
    const emailVerified = claims.email_verified === true || claims.email_verified === 'true';
    if (!GOOGLE_ISSUERS.has(claims.iss)) throw authError('Google identity token issuer is invalid.');
    if (!audiences.includes(clientId)) throw authError('Google identity token audience is invalid.');
    if (!Number.isFinite(claims.exp) || claims.exp <= nowSeconds) throw authError('Google identity token has expired.');
    if (Number.isFinite(claims.iat) && claims.iat > nowSeconds + 300) {
      throw authError('Google identity token issue time is invalid.');
    }
    if (!timingSafeStringEqual(claims.nonce, expectedNonce)) {
      throw authError('Google identity token nonce is invalid.');
    }
    if (!claims.sub || !email || !emailVerified) {
      throw authError('Google account email is not verified.', 'google_email_unverified');
    }
    if (!allowedEmails.has(email)) {
      throw authError('This Google account is not allowed to access Stashov.', 'google_account_not_allowed');
    }
    return {
      sub: String(claims.sub),
      email,
      name: clean(claims.name),
    };
  }

  function createSession(user, nowSeconds = Math.floor(Date.now() / 1000)) {
    return signPayload({
      type: 'session',
      sub: user.sub,
      email: user.email,
      iat: nowSeconds,
      exp: nowSeconds + SESSION_TTL_SECONDS,
    });
  }

  function verifySession(cookieValue, nowSeconds = Math.floor(Date.now() / 1000)) {
    const session = verifySignedPayload(cookieValue);
    if (!session || session.type !== 'session') return null;
    if (!Number.isFinite(session.exp) || session.exp <= nowSeconds) return null;
    if (!session.sub || !allowedEmails.has(clean(session.email).toLowerCase())) return null;
    return session;
  }

  return {
    configured,
    ready,
    missing,
    sessionTtlSeconds: SESSION_TTL_SECONDS,
    loginTransactionTtlSeconds: LOGIN_TRANSACTION_TTL_SECONDS,
    authorizationUrl,
    createLoginTransaction,
    verifyLoginTransaction,
    exchangeCode,
    verifyIdToken,
    createSession,
    verifySession,
  };
}

module.exports = { createGoogleAuth };
