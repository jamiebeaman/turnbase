'use strict';

// The profile registry: separate named datasets (each its own
// TURNBASE_DATA_DIR-shaped folder — db, lore/, out/, business.config.js) so
// one person can keep a test dataset and a real one without either one's
// invoice numbering, clients, or business letterhead bleeding into the
// other. See src/core/paths.js's resolveProfileRoot() for where the
// registry itself lives, and this file's header comment in the v2 plan for
// why this is folder-per-profile rather than an owner_id column.
//
// Nothing in this module touches a database — it operates purely on the
// filesystem registry (profiles.json) that says which named folders exist
// and which one is active. HTTP sessions/cookies are a separate concern,
// layered on top of this in the web adapter, not here.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { ValidationError, NotFoundError } = require('./errors');

const scrypt = promisify(crypto.scrypt);
const SCRYPT_KEYLEN = 64;

// Becomes a directory name (profiles/<name>/), so no path separators, no
// leading dot, no empty string.
const PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/i;

function registryPath(root) {
  return path.join(root, 'profiles.json');
}

/**
 * Reads the registry, or a normal empty shape if it doesn't exist yet — a
 * fresh install with no profiles created is a state to render, not an
 * error to catch, same posture as config.js's readBusinessConfigDraft.
 */
function readRegistry(root) {
  const file = registryPath(root);
  if (!fs.existsSync(file)) {
    return { activeProfile: null, profiles: [] };
  }
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  return {
    activeProfile: parsed.activeProfile ?? null,
    profiles: Array.isArray(parsed.profiles) ? parsed.profiles : [],
  };
}

/**
 * Writes the registry atomically (temp file + rename, same idiom as
 * config.js's saveBusinessConfig) and mode 0600 — this file holds every
 * profile's password salt+hash, so it must never be group/world readable.
 */
function writeRegistry(root, registry) {
  fs.mkdirSync(root, { recursive: true });
  const file = registryPath(root);
  const tmpPath = path.join(root, `.profiles.json.tmp-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmpPath, `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmpPath, file);
  fs.chmodSync(file, 0o600); // belt-and-braces: renameSync should carry the mode, but don't rely on it
}

/**
 * Safe to expose over the API — name and creation date only, never the
 * salt/hash. Any caller that needs the full stored record (only
 * verifyPassword should) uses getProfile instead.
 */
function listProfiles(root) {
  return readRegistry(root).profiles.map((p) => ({ name: p.name, createdAt: p.createdAt }));
}

/**
 * Returns the full stored record — salt and hash included. Internal use
 * only (verifyPassword, and callers inside this module); never return this
 * directly from an API route.
 */
function getProfile(root, name) {
  return readRegistry(root).profiles.find((p) => p.name === name) || null;
}

function profileDataDir(root, name) {
  return path.join(root, 'profiles', name);
}

/**
 * Creates a new profile: validates the name, hashes the password (scrypt,
 * async so a slow hash never blocks the event loop for other requests),
 * and creates the profile's own lore/ and out/ directories (the database
 * itself is created lazily, by openDb() migrating a fresh file on first
 * use of the profile). If this is the first profile ever created, it also
 * becomes the active one — there's no useful state where a registry has
 * exactly one profile and no active profile.
 */
async function createProfile(root, { name, password } = {}) {
  const trimmedName = typeof name === 'string' ? name.trim() : '';
  if (!PROFILE_NAME_PATTERN.test(trimmedName)) {
    throw new ValidationError(
      'profile name must start with a letter or digit and contain only letters, digits, "-", or "_"'
    );
  }
  if (typeof password !== 'string' || password.length === 0) {
    throw new ValidationError('a password is required to create a profile');
  }

  const registry = readRegistry(root);
  if (registry.profiles.some((p) => p.name === trimmedName)) {
    throw new ValidationError(`a profile named "${trimmedName}" already exists`);
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scrypt(password, salt, SCRYPT_KEYLEN);
  const createdAt = new Date().toISOString();

  registry.profiles.push({ name: trimmedName, salt, hash: derived.toString('hex'), createdAt });
  if (!registry.activeProfile) registry.activeProfile = trimmedName;
  writeRegistry(root, registry);

  const profileDir = profileDataDir(root, trimmedName);
  fs.mkdirSync(path.join(profileDir, 'lore'), { recursive: true });
  fs.mkdirSync(path.join(profileDir, 'out'), { recursive: true });

  return { name: trimmedName, createdAt };
}

/**
 * Verifies a password against a profile record from getProfile(). Never
 * throws — a malformed stored salt/hash (hand-edited registry, etc.) is a
 * clean `false`, not a crash. Uses timingSafeEqual rather than `===` so a
 * failed attempt can't be timed to learn how much of the hash matched.
 *
 * The explicit length check matters: Buffer.from(str, 'hex') does not
 * throw on invalid hex — it silently stops decoding at the first bad
 * character and returns whatever it managed, which for a badly-corrupted
 * hash can be a 0-length buffer. Without this check, a 0-length "expected"
 * would trivially timingSafeEqual-match a 0-length derived key requested
 * with keylen 0, verifying successfully against ANY password.
 */
async function verifyPassword(profile, password) {
  if (!profile || typeof password !== 'string') return false;
  try {
    const expected = Buffer.from(profile.hash, 'hex');
    if (expected.length !== SCRYPT_KEYLEN) return false;
    const derived = await scrypt(password, profile.salt, SCRYPT_KEYLEN);
    return crypto.timingSafeEqual(expected, derived);
  } catch {
    return false;
  }
}

function setActiveProfile(root, name) {
  const registry = readRegistry(root);
  if (!registry.profiles.some((p) => p.name === name)) {
    throw new NotFoundError(`no profile named "${name}"`);
  }
  registry.activeProfile = name;
  writeRegistry(root, registry);
  return { activeProfile: name };
}

// --- One-time migration of a pre-profiles install into a named profile ---
//
// Split into two pure, testable steps rather than one big CLI function so
// the CLI (bin/turnbase.js) stays a thin prompt-and-print wrapper, same as
// every other adapter in this app. checkMigrationTarget has to run BEFORE
// createProfile(), not after: createProfile() pre-creates the profile's
// lore/ and out/ directories as part of registering it, so a naive
// "does the target already have anything in it" check run afterward would
// always trip on those two empty placeholder directories.

/**
 * Refuses (ValidationError) if the given profile's data directory already
 * exists and has anything in it — run this before createProfile(), so a
 * doomed migration fails before a password is even asked for, and before
 * any legacy file has been touched.
 */
function checkMigrationTarget(root, name) {
  const dir = profileDataDir(root, name);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) {
    throw new ValidationError(`profile directory ${dir} already exists and is not empty`);
  }
}

/**
 * Moves a pre-profiles install's files into an already-created (via
 * createProfile) profile's target directory. `legacyPaths` is a
 * resolvePaths()-shaped object — the caller resolves it, this function
 * just moves what it points at.
 *
 * The database's `-wal`/`-shm` siblings are moved too, not just the `.db`
 * file itself — SQLite's WAL mode can leave real committed data sitting
 * only in the `-wal` file, so a `.db`-only move can silently lose it.
 * lore/ and out/ are moved wholesale (their pre-created empty placeholders
 * are removed first, since rename requires an empty destination
 * directory); the business config is COPIED, not moved, leaving the
 * original in place as a backup — the two locations no longer describe
 * the same install once profiles exist, but the original is deliberately
 * not deleted out from under the user.
 */
function importLegacyFiles(targetDir, legacyPaths) {
  if (!fs.existsSync(legacyPaths.dbPath)) {
    throw new ValidationError(`no legacy database found at ${legacyPaths.dbPath} — nothing to migrate`);
  }

  fs.renameSync(legacyPaths.dbPath, path.join(targetDir, 'turnbase.db'));
  for (const suffix of ['-wal', '-shm']) {
    const source = `${legacyPaths.dbPath}${suffix}`;
    if (fs.existsSync(source)) fs.renameSync(source, path.join(targetDir, `turnbase.db${suffix}`));
  }

  for (const [sourceDir, subdir] of [
    [legacyPaths.loreDir, 'lore'],
    [legacyPaths.outDir, 'out'],
  ]) {
    if (!fs.existsSync(sourceDir)) continue;
    const dest = path.join(targetDir, subdir);
    if (fs.existsSync(dest)) fs.rmdirSync(dest);
    fs.renameSync(sourceDir, dest);
  }

  if (fs.existsSync(legacyPaths.businessConfigPath)) {
    fs.copyFileSync(legacyPaths.businessConfigPath, path.join(targetDir, 'business.config.js'));
  }
}

/**
 * Resolves which profile's folder TURNBASE_DATA_DIR should point at for a
 * whole-process entry point starting up (bin/turnbase.js's serve/init,
 * mcp/server.js) — or, when it can't, says why. Deliberately doesn't touch
 * process.env or process.exit itself (kept dependency-injected like every
 * other function here, via the explicit `legacyDbPath` parameter rather
 * than resolving paths internally): each entry point decides how to
 * report the problem — bin/turnbase.js prints a specific next command to
 * the terminal, mcp/server.js (stdout reserved for JSON-RPC) logs one
 * consolidated message to stderr.
 */
function resolveActiveProfileDataDir(root, legacyDbPath) {
  const registry = readRegistry(root);

  if (registry.profiles.length === 0) {
    return { dataDir: null, reason: fs.existsSync(legacyDbPath) ? 'unmigrated-legacy' : 'no-profiles' };
  }
  if (!registry.activeProfile) {
    return { dataDir: null, reason: 'no-active-profile' };
  }
  return { dataDir: profileDataDir(root, registry.activeProfile), reason: null };
}

module.exports = {
  readRegistry,
  writeRegistry,
  listProfiles,
  getProfile,
  createProfile,
  verifyPassword,
  setActiveProfile,
  profileDataDir,
  checkMigrationTarget,
  importLegacyFiles,
  resolveActiveProfileDataDir,
};
