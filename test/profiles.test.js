'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveProfileRoot } = require('../src/core/paths');
const { openDb } = require('../src/core/db');
const profiles = require('../src/core/profiles');
const { ValidationError, NotFoundError } = require('../src/core/errors');

// Every test gets its own throwaway root, passed explicitly to every
// profiles.js function — none of them resolve a path internally, so no
// test here needs to touch a real env var or home directory.
function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'turnbase-profiles-test-'));
}

/** A fake pre-profiles install: db (+wal/shm), lore/, out/, business config — each in its own temp dir, resolvePaths()-shaped. */
function makeLegacyLayout() {
  const legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'turnbase-legacy-test-'));
  const dbPath = path.join(legacyRoot, 'turnbase.db');
  fs.writeFileSync(dbPath, 'fake db bytes');
  fs.writeFileSync(`${dbPath}-wal`, 'fake wal bytes');
  fs.writeFileSync(`${dbPath}-shm`, 'fake shm bytes');

  const loreDir = path.join(legacyRoot, 'lore');
  fs.mkdirSync(path.join(loreDir, 'some-quest'), { recursive: true });
  fs.writeFileSync(path.join(loreDir, 'some-quest', 'notes.txt'), 'hello');

  const outDir = path.join(legacyRoot, 'out');
  fs.mkdirSync(path.join(outDir, 'invoices'), { recursive: true });
  fs.writeFileSync(path.join(outDir, 'invoices', 'abc.pdf'), 'pdf bytes');

  const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'turnbase-legacy-config-test-'));
  const businessConfigPath = path.join(configRoot, 'business.config.js');
  fs.writeFileSync(businessConfigPath, 'module.exports = { fullName: "Jane Doe" };\n');

  return { dbPath, loreDir, outDir, businessConfigPath };
}

test('resolveProfileRoot: follows XDG_DATA_HOME, ignores TURNBASE_DATA_DIR entirely', () => {
  const withXdg = resolveProfileRoot({ XDG_DATA_HOME: '/xdg/data' });
  assert.equal(withXdg, path.join('/xdg/data', 'turnbase'));

  // The profile escape hatch (TURNBASE_DATA_DIR) must not affect where the
  // registry itself lives, or "bypass profiles" and "resolve the registry"
  // would fight over the same variable.
  const withDataDirToo = resolveProfileRoot({ XDG_DATA_HOME: '/xdg/data', TURNBASE_DATA_DIR: '/somewhere/else' });
  assert.equal(withDataDirToo, path.join('/xdg/data', 'turnbase'));

  const defaulted = resolveProfileRoot({});
  assert.equal(defaulted, path.join(os.homedir(), '.local', 'share', 'turnbase'));
});

test('readRegistry: a missing registry reads as empty, not an error', () => {
  const root = tempRoot();
  assert.deepEqual(profiles.readRegistry(root), { activeProfile: null, profiles: [] });
});

test('createProfile: validates the name, requires a password, round-trips through listProfiles', async () => {
  const root = tempRoot();

  await assert.rejects(() => profiles.createProfile(root, { name: '', password: 'x' }), ValidationError);
  await assert.rejects(() => profiles.createProfile(root, { name: '../etc', password: 'x' }), ValidationError);
  await assert.rejects(() => profiles.createProfile(root, { name: 'has/slash', password: 'x' }), ValidationError);
  await assert.rejects(() => profiles.createProfile(root, { name: 'ok-name', password: '' }), ValidationError);
  await assert.rejects(() => profiles.createProfile(root, { name: 'ok-name' }), ValidationError);

  const created = await profiles.createProfile(root, { name: 'real', password: 'hunter2' });
  assert.equal(created.name, 'real');
  assert.ok(created.createdAt);
  assert.equal('hash' in created, false, 'createProfile must never return the hash');
  assert.equal('salt' in created, false);

  const listed = profiles.listProfiles(root);
  assert.deepEqual(listed, [{ name: 'real', createdAt: created.createdAt }]);
});

test('createProfile: rejects a duplicate name, and the first profile created becomes active', async () => {
  const root = tempRoot();
  await profiles.createProfile(root, { name: 'test', password: 'a' });
  assert.equal(profiles.readRegistry(root).activeProfile, 'test');

  await assert.rejects(() => profiles.createProfile(root, { name: 'test', password: 'b' }), ValidationError);

  // A second profile must not steal activeProfile out from under the first.
  await profiles.createProfile(root, { name: 'real', password: 'c' });
  assert.equal(profiles.readRegistry(root).activeProfile, 'test');
});

test('verifyPassword: the right password verifies, a wrong one does not, neither throws', async () => {
  const root = tempRoot();
  await profiles.createProfile(root, { name: 'real', password: 'correct horse battery staple' });
  const profile = profiles.getProfile(root, 'real');

  assert.equal(await profiles.verifyPassword(profile, 'correct horse battery staple'), true);
  assert.equal(await profiles.verifyPassword(profile, 'wrong'), false);
  assert.equal(await profiles.verifyPassword(profile, ''), false);
  assert.equal(await profiles.verifyPassword(null, 'anything'), false);

  // A hand-corrupted stored hash must fail closed, not throw.
  const corrupted = { ...profile, hash: 'not-valid-hex-!!' };
  assert.equal(await profiles.verifyPassword(corrupted, 'correct horse battery staple'), false);
});

test('setActiveProfile: switches the active profile, 404s on an unknown name', async () => {
  const root = tempRoot();
  await profiles.createProfile(root, { name: 'test', password: 'a' });
  await profiles.createProfile(root, { name: 'real', password: 'b' });

  const result = profiles.setActiveProfile(root, 'real');
  assert.deepEqual(result, { activeProfile: 'real' });
  assert.equal(profiles.readRegistry(root).activeProfile, 'real');

  assert.throws(() => profiles.setActiveProfile(root, 'nope'), NotFoundError);
});

test('createProfile: creates the profile\'s lore/ and out/ directories at the expected path', async () => {
  const root = tempRoot();
  await profiles.createProfile(root, { name: 'real', password: 'a' });

  const dir = profiles.profileDataDir(root, 'real');
  assert.equal(dir, path.join(root, 'profiles', 'real'));
  assert.ok(fs.statSync(path.join(dir, 'lore')).isDirectory());
  assert.ok(fs.statSync(path.join(dir, 'out')).isDirectory());
});

test('writeRegistry: the registry file is written mode 0600', async () => {
  const root = tempRoot();
  await profiles.createProfile(root, { name: 'real', password: 'a' });

  const mode = fs.statSync(path.join(root, 'profiles.json')).mode & 0o777;
  assert.equal(mode, 0o600);
});

test('checkMigrationTarget: passes when the target is absent or empty, refuses a non-empty one', () => {
  const root = tempRoot();
  assert.doesNotThrow(() => profiles.checkMigrationTarget(root, 'real'));

  // createProfile() itself pre-creates lore/ and out/ inside the target —
  // checkMigrationTarget has to run BEFORE that happens, or it would always
  // trip on those two empty placeholder directories. Confirm the plain
  // "exists but genuinely empty" case still passes on its own, separately
  // from that ordering concern.
  const dir = profiles.profileDataDir(root, 'real');
  fs.mkdirSync(dir, { recursive: true });
  assert.doesNotThrow(() => profiles.checkMigrationTarget(root, 'real'));

  fs.writeFileSync(path.join(dir, 'something'), 'x');
  assert.throws(() => profiles.checkMigrationTarget(root, 'real'), ValidationError);
});

test('importLegacyFiles: refuses when there is no legacy database to migrate', () => {
  const root = tempRoot();
  const targetDir = profiles.profileDataDir(root, 'real');
  fs.mkdirSync(targetDir, { recursive: true });

  const emptyLegacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'turnbase-empty-legacy-test-'));
  const legacyPaths = {
    dbPath: path.join(emptyLegacyRoot, 'turnbase.db'),
    loreDir: path.join(emptyLegacyRoot, 'lore'),
    outDir: path.join(emptyLegacyRoot, 'out'),
    businessConfigPath: path.join(emptyLegacyRoot, 'business.config.js'),
  };

  assert.throws(() => profiles.importLegacyFiles(targetDir, legacyPaths), ValidationError);
});

test('importLegacyFiles: moves the db plus its wal/shm siblings and lore/out contents, copies (not moves) the business config', async () => {
  const root = tempRoot();
  const legacyPaths = makeLegacyLayout();

  await profiles.createProfile(root, { name: 'real', password: 'x' });
  const targetDir = profiles.profileDataDir(root, 'real');

  profiles.importLegacyFiles(targetDir, legacyPaths);

  assert.equal(fs.readFileSync(path.join(targetDir, 'turnbase.db'), 'utf8'), 'fake db bytes');
  assert.equal(fs.readFileSync(path.join(targetDir, 'turnbase.db-wal'), 'utf8'), 'fake wal bytes');
  assert.equal(fs.readFileSync(path.join(targetDir, 'turnbase.db-shm'), 'utf8'), 'fake shm bytes');
  assert.equal(fs.readFileSync(path.join(targetDir, 'lore', 'some-quest', 'notes.txt'), 'utf8'), 'hello');
  assert.equal(fs.readFileSync(path.join(targetDir, 'out', 'invoices', 'abc.pdf'), 'utf8'), 'pdf bytes');

  // The legacy db/lore/out sources are gone (moved) — but the business
  // config is a COPY, so the original stays behind as a backup.
  assert.equal(fs.existsSync(legacyPaths.dbPath), false);
  assert.equal(fs.existsSync(legacyPaths.loreDir), false);
  assert.equal(fs.existsSync(legacyPaths.outDir), false);
  assert.equal(fs.existsSync(legacyPaths.businessConfigPath), true);
  assert.equal(
    fs.readFileSync(path.join(targetDir, 'business.config.js'), 'utf8'),
    fs.readFileSync(legacyPaths.businessConfigPath, 'utf8')
  );
});

test('a migrated (or brand-new) profile database opens fully migrated, same as any other', async () => {
  const root = tempRoot();
  await profiles.createProfile(root, { name: 'real', password: 'x' });
  const targetDir = profiles.profileDataDir(root, 'real');

  // No legacy data moved here — proves openDb() migrates a brand-new
  // profile database on first open, the same guarantee a genuinely
  // migrated legacy database relies on (its own schema_migrations table
  // travels with it, so importLegacyFiles needs no migration logic of its
  // own — it's just moving bytes).
  const db = openDb(path.join(targetDir, 'turnbase.db'));
  const applied = db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version);
  assert.ok(applied.length >= 12, `expected every schema/*.sql file applied, got ${applied.length}`);
  db.close();
});
