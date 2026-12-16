const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createGoogleAuth } = require('../lib/google-auth');

const CLIENT_ID = 'stashov-test-client.apps.googleusercontent.com';
const OWNER_EMAIL = 'owner@example.com';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = publicKey.export({ format: 'jwk' });
publicJwk.kid = 'test-google-key';
publicJwk.alg = 'RS256';
publicJwk.use = 'sig';

let lastAuthorization = null;

function signIdToken(email) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: publicJwk.kid, typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: 'https://accounts.google.com',
    aud: CLIENT_ID,
    sub: email === OWNER_EMAIL ? 'owner-subject' : 'other-subject',
    email,
    email_verified: true,
    name: 'Test Owner',
    nonce: lastAuthorization.get('nonce'),
    iat: now,
    exp: now + 600,
  })).toString('base64url');
  const signature = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

const googleMock = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/jwks') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ keys: [publicJwk] }));
  }
  if (url.pathname === '/token' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      const challenge = crypto.createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
      assert.equal(form.get('client_id'), CLIENT_ID);
      assert.equal(form.get('client_secret'), 'test-client-secret');
      assert.equal(form.get('grant_type'), 'authorization_code');
      assert.match(form.get('redirect_uri') || '', /\/auth\/google\/callback$/);
      assert.equal(challenge, lastAuthorization.get('code_challenge'));
      const email = form.get('code') === 'owner-code' ? OWNER_EMAIL : 'other@example.com';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id_token: signIdToken(email), token_type: 'Bearer', expires_in: 3600 }));
    });
    return undefined;
  }
  res.writeHead(404);
  return res.end();
});

let googlePort;
let server;

async function startServers() {
  await new Promise((resolve) => googleMock.listen(0, '127.0.0.1', resolve));
  googlePort = googleMock.address().port;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stashov-google-auth-'));
  process.env.STASHOV_DATA_DIR = tempDir;
  process.env.GOOGLE_CLIENT_ID = CLIENT_ID;
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
  process.env.STASHOV_ALLOWED_GOOGLE_EMAILS = OWNER_EMAIL;
  process.env.STASHOV_SESSION_SECRET = 'test-session-secret-with-at-least-32-characters';
  process.env.GOOGLE_AUTHORIZATION_ENDPOINT = `http://127.0.0.1:${googlePort}/auth`;
  process.env.GOOGLE_TOKEN_ENDPOINT = `http://127.0.0.1:${googlePort}/token`;
  process.env.GOOGLE_JWKS_URI = `http://127.0.0.1:${googlePort}/jwks`;
  delete process.env.STASHOV_PUBLIC_ORIGIN;
  for (const name of ['vault.json', 'sections.json', 'clusters.json']) {
    fs.copyFileSync(path.join(__dirname, '..', 'data', name), path.join(tempDir, name));
  }

  server = require('../server');
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

function request(port, pathname, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method: options.method || 'GET',
      headers: {
        host: `127.0.0.1:${port}`,
        ...(options.headers || {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function cookiePair(setCookie, name) {
  const values = Array.isArray(setCookie) ? setCookie : [setCookie];
  const match = values.find((value) => String(value).startsWith(`${name}=`));
  return match ? String(match).split(';')[0] : '';
}

async function startGoogleLogin(port) {
  const response = await request(port, '/auth/google?next=%2F');
  assert.equal(response.status, 302);
  const location = new URL(response.headers.location);
  lastAuthorization = location.searchParams;
  assert.equal(location.origin + location.pathname, `http://127.0.0.1:${googlePort}/auth`);
  assert.equal(lastAuthorization.get('client_id'), CLIENT_ID);
  assert.equal(lastAuthorization.get('response_type'), 'code');
  assert.equal(lastAuthorization.get('scope'), 'openid email profile');
  assert.equal(lastAuthorization.get('code_challenge_method'), 'S256');
  assert.ok(lastAuthorization.get('state'));
  assert.ok(lastAuthorization.get('nonce'));
  assert.ok(lastAuthorization.get('code_challenge'));
  assert.equal(lastAuthorization.get('redirect_uri'), `http://127.0.0.1:${port}/auth/google/callback`);
  const transactionCookie = cookiePair(response.headers['set-cookie'], 'stashov_google_login');
  assert.ok(transactionCookie);
  assert.match(String(response.headers['set-cookie']), /HttpOnly/);
  assert.match(String(response.headers['set-cookie']), /SameSite=Lax/);
  return { state: lastAuthorization.get('state'), transactionCookie };
}

test('Google sign-in only admits the approved owner account', async (t) => {
  const port = await startServers();
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => googleMock.close(resolve));
  });

  const lockedOut = await request(port, '/api/vault');
  assert.equal(lockedOut.status, 401);

  const landing = await request(port, '/');
  assert.equal(landing.status, 200);
  assert.match(landing.body, /Your saved links/);
  assert.match(landing.body, /read-only demo/i);
  assert.doesNotMatch(landing.body, /STASHOV_ACCESS_TOKEN/);

  const demo = await request(port, '/demo');
  assert.equal(demo.status, 200);
  assert.match(demo.body, /Seeded sample data/);
  assert.match(demo.body, /No private API calls/);

  const demoAsset = await request(port, '/demo-assets/impulse-gate.png');
  assert.equal(demoAsset.status, 200);
  assert.equal(demoAsset.headers['content-type'], 'image/png');

  const vaultRedirect = await request(port, '/vault');
  assert.equal(vaultRedirect.status, 302);
  assert.match(vaultRedirect.headers.location || '', /^\/login\?next=%2Fvault/);

  const legacyCapture = await request(port, '/?capture=https%3A%2F%2Fexample.com%2Fitem');
  assert.equal(legacyCapture.status, 302);
  assert.match(legacyCapture.headers.location || '', /^\/login\?next=%2Fvault%3Fcapture%3D/);

  const loginPage = await request(port, '/login');
  assert.equal(loginPage.status, 200);
  assert.match(loginPage.body, /Continue with Google/);
  assert.doesNotMatch(loginPage.body, /STASHOV_ACCESS_TOKEN|Access token/);

  const legacyUnlock = await request(port, '/unlock');
  assert.equal(legacyUnlock.status, 302);
  assert.equal(legacyUnlock.headers.location, '/login');

  const badStateLogin = await startGoogleLogin(port);
  const badState = await request(port, '/auth/google/callback?code=owner-code&state=wrong', {
    headers: { cookie: badStateLogin.transactionCookie },
  });
  assert.equal(badState.status, 302);
  assert.equal(badState.headers.location, '/login?error=failed');

  const ownerLogin = await startGoogleLogin(port);
  const ownerCallback = await request(
    port,
    `/auth/google/callback?code=owner-code&state=${encodeURIComponent(ownerLogin.state)}`,
    { headers: { cookie: ownerLogin.transactionCookie } }
  );
  assert.equal(ownerCallback.status, 302);
  assert.equal(ownerCallback.headers.location, '/vault');
  const sessionCookie = cookiePair(ownerCallback.headers['set-cookie'], 'stashov_session');
  assert.ok(sessionCookie);
  assert.match(String(ownerCallback.headers['set-cookie']), /HttpOnly/);
  assert.match(String(ownerCallback.headers['set-cookie']), /SameSite=Lax/);
  assert.match(String(ownerCallback.headers['set-cookie']), /Max-Age=2592000/);

  const unlocked = await request(port, '/api/vault', { headers: { cookie: sessionCookie } });
  assert.equal(unlocked.status, 200);

  const authenticatedHome = await request(port, '/', { headers: { cookie: sessionCookie } });
  assert.equal(authenticatedHome.status, 302);
  assert.equal(authenticatedHome.headers.location, '/vault');

  const authenticatedVault = await request(port, '/vault', { headers: { cookie: sessionCookie } });
  assert.equal(authenticatedVault.status, 200);
  assert.match(authenticatedVault.body, /Neural Vault Command Deck/);

  const me = await request(port, '/api/auth/me', { headers: { cookie: sessionCookie } });
  assert.equal(me.status, 200);
  assert.deepEqual(JSON.parse(me.body), {
    authenticated: true,
    auth_enabled: true,
    email: OWNER_EMAIL,
  });

  const tampered = `${sessionCookie.slice(0, -1)}${sessionCookie.endsWith('a') ? 'b' : 'a'}`;
  const tamperedResponse = await request(port, '/api/vault', { headers: { cookie: tampered } });
  assert.equal(tamperedResponse.status, 401);

  const otherLogin = await startGoogleLogin(port);
  const otherCallback = await request(
    port,
    `/auth/google/callback?code=other-code&state=${encodeURIComponent(otherLogin.state)}`,
    { headers: { cookie: otherLogin.transactionCookie } }
  );
  assert.equal(otherCallback.status, 302);
  assert.equal(otherCallback.headers.location, '/login?error=not_allowed');
  assert.equal(cookiePair(otherCallback.headers['set-cookie'], 'stashov_session'), '');

  const logout = await request(port, '/auth/logout', {
    method: 'POST',
    headers: { cookie: sessionCookie, origin: `http://127.0.0.1:${port}` },
  });
  assert.equal(logout.status, 303);
  assert.equal(logout.headers.location, '/?logged_out=1');
  assert.match(String(logout.headers['set-cookie']), /stashov_session=;.*Max-Age=0/);
});

test('partial Google auth configuration fails closed', () => {
  const auth = createGoogleAuth({ GOOGLE_CLIENT_ID: CLIENT_ID });
  assert.equal(auth.configured, true);
  assert.equal(auth.ready, false);
  assert.deepEqual(auth.missing, [
    'GOOGLE_CLIENT_SECRET',
    'STASHOV_ALLOWED_GOOGLE_EMAILS',
    'STASHOV_SESSION_SECRET (at least 32 characters)',
  ]);
  assert.equal(auth.verifySession('anything'), null);
});
