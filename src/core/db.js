'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolvePaths } = require('./paths');

const SCHEMA_DIR = path.join(__dirname, '..', '..', 'schema');

function loadSqliteModule() {
  try {
    return require('node:sqlite');
  } catch (err) {
    // node:sqlite exists (behind a flag) from Node 22.5, and unflagged in
    // recent Node — but the exact version where the flag stopped being
    // required varies by line, so give a concrete way forward instead of
    // guessing a version number here.
    throw new Error(
      `Turnbase needs Node's built-in node:sqlite module, which failed to load ` +
        `on Node ${process.version}.\n` +
        `If you're on an older Node 22.x, try re-running with --experimental-sqlite. ` +
        `Otherwise, install a current Node (24+) and try again.\n` +
        `Original error: ${err.message}`
    );
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * Opens (creating if necessary) the Turnbase database and brings it up to
 * date with every migration in schema/.
 *
 * Pass an explicit `dbPath` to point at a throwaway file or ':memory:' —
 * tests do this so they never touch a real XDG data dir. With no argument,
 * resolves the real path via paths.js.
 */
function openDb(dbPath) {
  const { DatabaseSync } = loadSqliteModule();
  const resolved = dbPath || resolvePaths().dbPath;
  const isMemory = resolved === ':memory:';

  if (!isMemory) {
    ensureDir(path.dirname(resolved));
  }

  const db = new DatabaseSync(resolved);
  db.exec('PRAGMA foreign_keys = ON');
  // The tavern web server and the MCP server are separate processes sharing
  // one database file, and both write (drafting, issuing — issuing's number
  // allocation takes the write lock up front on purpose). SQLite's default is
  // to fail a second writer instantly with "database is locked"; a few
  // seconds of waiting turns that into the second writer simply going next.
  // Set as a PRAGMA rather than the constructor's `timeout` option, which
  // isn't available on every Node version this project supports.
  db.exec('PRAGMA busy_timeout = 5000');
  if (!isMemory) {
    // WAL needs a real file on disk; :memory: databases don't support it
    // and don't need it — there's nothing else contending for the file.
    db.exec('PRAGMA journal_mode = WAL');
  }

  runMigrations(db);
  return db;
}

/**
 * Applies every schema/*.sql file not yet recorded in schema_migrations, in
 * filename order, each inside its own transaction. Safe to call on every
 * startup — already-applied migrations are skipped.
 */
function runMigrations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version     TEXT NOT NULL PRIMARY KEY,
      applied_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);

  const applied = new Set(
    db
      .prepare('SELECT version FROM schema_migrations')
      .all()
      .map((row) => row.version)
  );

  const files = fs.existsSync(SCHEMA_DIR)
    ? fs
        .readdirSync(SCHEMA_DIR)
        .filter((name) => name.endsWith('.sql'))
        .sort()
    : [];

  for (const file of files) {
    if (applied.has(file)) continue;

    const sql = fs.readFileSync(path.join(SCHEMA_DIR, file), 'utf8');
    db.exec('BEGIN');
    try {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(file);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw new Error(`migration ${file} failed: ${err.message}`);
    }
  }
}

module.exports = { openDb, runMigrations };
