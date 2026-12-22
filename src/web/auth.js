'use strict';

// The HTTP auth layer: cookies, sessions, and switching the whole process
// over to a different profile on login. There is no cookie/session code
// anywhere else in this app — this is greenfield, same spirit as
// multipart.js hand-rolling its own parser rather than taking a
// dependency. Nothing here knows about HTTP request/response objects
// (that stays server.js's job, same as core modules never touching req/res)
// — this module works in terms of tokens and cookie strings only.

const crypto = require('node:crypto');
const { openDb } = require('../core/db');
const profiles = require('../core/profiles');

const SESSION_COOKIE = 'turnbase_session';
// A long-lived local session — restarting the server already logs everyone
// out for free (the session store below is in-memory only, on purpose: no
// session table, no expiry sweep, no new migration), so there's little to
// gain from a short cookie lifetime on top of that.
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30; // 30 days

function parseCookieHeader(header) {
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    cookies[name] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return cookies;
}

// No `Secure`: this app is served over plain http on loopback (see
// isSafeOrigin's comment in server.js) — Secure would stop the browser
// from storing the cookie at all. `HttpOnly` + `SameSite=Strict` are what
// actually matter here (no script access, never sent cross-site).
function serializeCookie(name, value, { maxAge } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
  if (maxAge != null) parts.push(`Max-Age=${maxAge}`);
  return parts.join('; ');
}

function expiredCookie(name) {
  return `${name}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}

/**
 * Holds the one db handle the whole process currently operates on, plus an
 * in-memory session store (token -> { profile, expiresAt }). `profileRoot`
 * is the directory holding profiles.json (see paths.resolveProfileRoot).
 *
 * `db` starts out as whatever the caller already opened for the active
 * profile at process startup (bin/turnbase.js's resolveActiveProfile()) —
 * this just takes over from there, replacing it on a profile switch.
 */
function createAuthState({ db, profileRoot }) {
  const context = { db };
  const sessions = new Map();

  function currentProfileName() {
    return profiles.readRegistry(profileRoot).activeProfile;
  }

  /**
   * Only actually closes/reopens the db and clears sessions when the
   * target profile differs from the one already active — logging in again
   * as the SAME profile (a second tab, a second device) must not evict
   * everyone else already using it.
   *
   * Sets TURNBASE_DATA_DIR rather than opening the new db by an explicit
   * path: lore.js/invoices.js/contracts.js all resolve their own
   * file-storage paths (lore/out directories) independently of the db
   * handle, by calling resolvePaths() at the point of each operation. If
   * only the db handle switched, uploads made after a profile switch would
   * silently land in the OLD profile's folder while their rows went into
   * the new database — a split-brain bug, not just a stale value. Routing
   * through the same env var every other consumer already reads keeps
   * exactly one path-resolution mechanism in the whole app, instead of two
   * that could drift apart.
   *
   * Clearing sessions is what keeps a cookie minted against the OLD db
   * handle from being silently honoured once it's been replaced — without
   * this, the one-active-profile-per-process limitation would be a data
   * corruption bug (writes from a stale session landing in the new
   * profile's database), not just an inconvenience.
   */
  function switchProfile(name) {
    if (name === currentProfileName()) return;
    context.db.close();
    process.env.TURNBASE_DATA_DIR = profiles.profileDataDir(profileRoot, name);
    context.db = openDb();
    profiles.setActiveProfile(profileRoot, name);
    sessions.clear();
  }

  /** Returns a session token on success, or null on a wrong name/password — never throws. */
  async function login(name, password) {
    const profile = profiles.getProfile(profileRoot, name);
    const ok = await profiles.verifyPassword(profile, password);
    if (!ok) return null;

    switchProfile(name);

    const token = crypto.randomBytes(32).toString('base64url');
    sessions.set(token, { profile: name, expiresAt: Date.now() + SESSION_MAX_AGE_SECONDS * 1000 });
    return token;
  }

  function logout(token) {
    if (token) sessions.delete(token);
  }

  /** Returns the session's profile name, or null if missing/expired. */
  function verifySession(token) {
    if (!token) return null;
    const session = sessions.get(token);
    if (!session) return null;
    if (session.expiresAt < Date.now()) {
      sessions.delete(token);
      return null;
    }
    return session.profile;
  }

  return {
    context,
    login,
    logout,
    verifySession,
    listProfiles: () => profiles.listProfiles(profileRoot),
    createProfile: (input) => profiles.createProfile(profileRoot, input),
  };
}

module.exports = {
  parseCookieHeader,
  serializeCookie,
  expiredCookie,
  createAuthState,
  SESSION_COOKIE,
  SESSION_MAX_AGE_SECONDS,
};
