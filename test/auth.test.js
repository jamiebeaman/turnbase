'use strict';

// Integration tests against the real http.Server (createServer), same
// style as test/api.test.js — this is what actually exercises server.js's
// cookie handling and the session gate, not just auth.js's functions in
// isolation.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDb } = require('../src/core/db');
const profiles = require('../src/core/profiles');
const { createServer } = require('../src/web/server');
const { createAuthState, parseCookieHeader, serializeCookie } = require('../src/web/auth');

function extractCookie(res) {
  const raw = res.headers.get('set-cookie');
  return raw ? raw.split(';')[0] : null;
}

/**
 * A real server with two real profiles ("alpha", "beta") on disk, and a
 * real db open for "alpha" (auto-activated as the first profile created) —
 * the same shape bin/turnbase.js's resolveActiveProfile() produces before
 * serve() ever runs, since switchProfile() needs TURNBASE_DATA_DIR and a
 * real profile directory to reopen against, not an in-memory db.
 */
async function startAuthedTestServer() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'turnbase-auth-test-'));
  await profiles.createProfile(root, { name: 'alpha', password: 'alpha-pass' });
  await profiles.createProfile(root, { name: 'beta', password: 'beta-pass' });

  const previousDataDir = process.env.TURNBASE_DATA_DIR;
  process.env.TURNBASE_DATA_DIR = profiles.profileDataDir(root, 'alpha');
  const db = openDb();

  const auth = createAuthState({ db, profileRoot: root });
  const server = createServer({ db, auth });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, auth, root, previousDataDir, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function stopAuthedTestServer({ server, auth, root, previousDataDir }) {
  return new Promise((resolve) => {
    server.close(() => {
      auth.context.db.close();
      if (previousDataDir === undefined) delete process.env.TURNBASE_DATA_DIR;
      else process.env.TURNBASE_DATA_DIR = previousDataDir;
      fs.rmSync(root, { recursive: true, force: true });
      resolve();
    });
  });
}

async function login(baseUrl, profile, password) {
  return fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ profile, password }),
  });
}

test('parseCookieHeader: parses multiple cookies, ignores malformed pairs', () => {
  assert.deepEqual(parseCookieHeader('a=1; b=2'), { a: '1', b: '2' });
  assert.deepEqual(parseCookieHeader(''), {});
  assert.deepEqual(parseCookieHeader(undefined), {});
  assert.deepEqual(parseCookieHeader('novalue; c=3'), { c: '3' });
});

test('serializeCookie: never includes Secure (plain http on loopback)', () => {
  const cookie = serializeCookie('turnbase_session', 'abc', { maxAge: 60 });
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Max-Age=60/);
  assert.doesNotMatch(cookie, /Secure/);
});

test('a gated server 401s on /api/quests with no cookie', async () => {
  const ctx = await startAuthedTestServer();
  try {
    const res = await fetch(`${ctx.baseUrl}/api/quests`);
    assert.equal(res.status, 401);
  } finally {
    await stopAuthedTestServer(ctx);
  }
});

test('login with a good password sets a cookie, and that cookie then reaches the gated API', async () => {
  const ctx = await startAuthedTestServer();
  try {
    const loginRes = await login(ctx.baseUrl, 'alpha', 'alpha-pass');
    assert.equal(loginRes.status, 200);
    assert.deepEqual(await loginRes.json(), { profile: 'alpha' });
    const cookie = extractCookie(loginRes);
    assert.ok(cookie, 'expected a Set-Cookie header on successful login');

    const questsRes = await fetch(`${ctx.baseUrl}/api/quests`, { headers: { Cookie: cookie } });
    assert.equal(questsRes.status, 200);
    assert.deepEqual(await questsRes.json(), []);
  } finally {
    await stopAuthedTestServer(ctx);
  }
});

test('a wrong password 401s and sets no cookie', async () => {
  const ctx = await startAuthedTestServer();
  try {
    const res = await login(ctx.baseUrl, 'alpha', 'wrong');
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('set-cookie'), null);
  } finally {
    await stopAuthedTestServer(ctx);
  }
});

test('logout invalidates the session', async () => {
  const ctx = await startAuthedTestServer();
  try {
    const cookie = extractCookie(await login(ctx.baseUrl, 'alpha', 'alpha-pass'));
    assert.equal((await fetch(`${ctx.baseUrl}/api/quests`, { headers: { Cookie: cookie } })).status, 200);

    const logoutRes = await fetch(`${ctx.baseUrl}/api/auth/logout`, { method: 'POST', headers: { Cookie: cookie } });
    assert.equal(logoutRes.status, 200);

    const afterLogout = await fetch(`${ctx.baseUrl}/api/quests`, { headers: { Cookie: cookie } });
    assert.equal(afterLogout.status, 401);
  } finally {
    await stopAuthedTestServer(ctx);
  }
});

test('GET /api/profiles lists names only, never a hash or salt, and needs no session', async () => {
  const ctx = await startAuthedTestServer();
  try {
    const res = await fetch(`${ctx.baseUrl}/api/profiles`);
    assert.equal(res.status, 200);
    const list = await res.json();
    assert.deepEqual(
      list.map((p) => p.name).sort(),
      ['alpha', 'beta']
    );
    for (const p of list) {
      assert.equal('hash' in p, false);
      assert.equal('salt' in p, false);
    }
  } finally {
    await stopAuthedTestServer(ctx);
  }
});

test('POST /api/profiles creates a profile without needing a session', async () => {
  const ctx = await startAuthedTestServer();
  try {
    const res = await fetch(`${ctx.baseUrl}/api/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'gamma', password: 'gamma-pass' }),
    });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).name, 'gamma');

    const list = await (await fetch(`${ctx.baseUrl}/api/profiles`)).json();
    assert.ok(list.some((p) => p.name === 'gamma'));

    // Creating a profile must not grant a session for it — profile
    // creation and logging in are deliberately separate steps.
    assert.equal((await fetch(`${ctx.baseUrl}/api/quests`)).status, 401);
  } finally {
    await stopAuthedTestServer(ctx);
  }
});

test('a session minted for one profile is rejected once the server switches to another', async () => {
  const ctx = await startAuthedTestServer();
  try {
    const alphaCookie = extractCookie(await login(ctx.baseUrl, 'alpha', 'alpha-pass'));
    assert.equal((await fetch(`${ctx.baseUrl}/api/quests`, { headers: { Cookie: alphaCookie } })).status, 200);

    const betaLoginRes = await login(ctx.baseUrl, 'beta', 'beta-pass');
    assert.equal(betaLoginRes.status, 200);
    const betaCookie = extractCookie(betaLoginRes);

    // alpha's old cookie must no longer work — it was minted against the
    // db handle switchProfile already closed and replaced.
    const staleRes = await fetch(`${ctx.baseUrl}/api/quests`, { headers: { Cookie: alphaCookie } });
    assert.equal(staleRes.status, 401);

    assert.equal((await fetch(`${ctx.baseUrl}/api/quests`, { headers: { Cookie: betaCookie } })).status, 200);
  } finally {
    await stopAuthedTestServer(ctx);
  }
});

test('logging in again as the SAME already-active profile does not evict an existing session on it', async () => {
  const ctx = await startAuthedTestServer();
  try {
    const firstCookie = extractCookie(await login(ctx.baseUrl, 'alpha', 'alpha-pass'));
    const secondCookie = extractCookie(await login(ctx.baseUrl, 'alpha', 'alpha-pass'));

    // Both sessions (e.g. two tabs, two devices) must keep working — only
    // an actual profile SWITCH clears every session, not a repeat login.
    assert.equal((await fetch(`${ctx.baseUrl}/api/quests`, { headers: { Cookie: firstCookie } })).status, 200);
    assert.equal((await fetch(`${ctx.baseUrl}/api/quests`, { headers: { Cookie: secondCookie } })).status, 200);
  } finally {
    await stopAuthedTestServer(ctx);
  }
});

test('/api/auth/login still refuses a cross-origin request', async () => {
  const ctx = await startAuthedTestServer();
  try {
    const res = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
      body: JSON.stringify({ profile: 'alpha', password: 'alpha-pass' }),
    });
    assert.equal(res.status, 403);
  } finally {
    await stopAuthedTestServer(ctx);
  }
});

test('GET /api/auth/session reflects the logged-in profile, or 401 with no cookie', async () => {
  const ctx = await startAuthedTestServer();
  try {
    assert.equal((await fetch(`${ctx.baseUrl}/api/auth/session`)).status, 401);

    const cookie = extractCookie(await login(ctx.baseUrl, 'beta', 'beta-pass'));
    const res = await fetch(`${ctx.baseUrl}/api/auth/session`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { profile: 'beta' });
  } finally {
    await stopAuthedTestServer(ctx);
  }
});
