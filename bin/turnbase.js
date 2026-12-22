#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const readline = require('node:readline');
const { resolvePaths, resolveProfileRoot } = require('../src/core/paths');
const { openDb } = require('../src/core/db');
const profiles = require('../src/core/profiles');

const USAGE = `Turnbase — an RPG-styled project tracker for freelancers

Usage:
  turnbase init                       Set up the active profile's data directory and database
  turnbase serve [--port N]           Run the web UI (default port 7777)
  turnbase profile list               List profiles, marking the active one
  turnbase profile use <name>         Switch the active profile
  turnbase profile create <name>      Create a new, empty profile
  turnbase profile migrate <name>     One-time: move a pre-profiles install into a named profile

Data lives outside this checkout — see src/core/paths.js. Override the
location with TURNBASE_DATA_DIR (bypasses profiles entirely), or follow
XDG_DATA_HOME / XDG_CONFIG_HOME.
`;

/**
 * Points TURNBASE_DATA_DIR at the active profile's folder for the rest of
 * this process, so every downstream resolvePaths() call (openDb, lore/out
 * storage, business config) resolves inside it. A no-op if TURNBASE_DATA_DIR
 * is already set — that's the deliberate "skip profiles entirely, use
 * exactly this folder" escape hatch (see resolveProfileRoot's doc comment).
 *
 * Refuses outright, rather than guessing, in two cases: a pre-profiles
 * database sitting unmigrated (moving a user's financial data without
 * being asked isn't acceptable, and starting against it silently would
 * leave the migration half-done), or no active profile chosen yet.
 */
function resolveActiveProfile() {
  if (process.env.TURNBASE_DATA_DIR) return;

  const root = resolveProfileRoot();
  const { dataDir, reason } = profiles.resolveActiveProfileDataDir(root, resolvePaths().dbPath);

  if (reason === 'unmigrated-legacy') {
    console.error('Found an existing (pre-profiles) Turnbase database. Migrate it into a named profile first:');
    console.error('  turnbase profile migrate <name>');
    console.error('(e.g. `turnbase profile migrate test`, if this is data you want to keep developing against)');
    process.exit(1);
  }
  if (reason === 'no-profiles') {
    console.error('No profiles exist yet. Create one first:');
    console.error('  turnbase profile create <name>');
    process.exit(1);
  }
  if (reason === 'no-active-profile') {
    console.error('No active profile is set. Choose one:');
    console.error('  turnbase profile use <name>');
    process.exit(1);
  }

  process.env.TURNBASE_DATA_DIR = dataDir;
}

function cmdInit() {
  resolveActiveProfile();

  const paths = resolvePaths();
  for (const dir of [paths.dataDir, paths.loreDir, paths.outDir, paths.configDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Opening runs every pending migration, creating the file if it's new.
  const db = openDb(paths.dbPath);
  db.close();

  console.log('Turnbase is set up.');
  console.log(`  Database:  ${paths.dbPath}`);
  console.log(`  Lore:      ${paths.loreDir}`);
  console.log(`  Output:    ${paths.outDir}`);
  console.log(`  Config:    ${paths.configDir}`);
  console.log('');
  if (!fs.existsSync(paths.businessConfigPath)) {
    console.log('No business config yet — invoicing needs one before it will work. Run:');
    console.log(`  cp config/business.config.example.js ${paths.businessConfigPath}`);
    console.log('and fill in the REPLACE BEFORE USE fields.');
    console.log('');
  }
  console.log('Run `turnbase serve` to open the bounty board.');
}

function parsePort(args) {
  const flagIndex = args.findIndex((a) => a === '--port' || a.startsWith('--port='));
  if (flagIndex === -1) return undefined;

  const flag = args[flagIndex];
  const raw = flag.includes('=') ? flag.split('=')[1] : args[flagIndex + 1];
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    console.error(`invalid --port value: "${raw}"`);
    process.exit(1);
  }
  return port;
}

function cmdServe(args) {
  resolveActiveProfile();

  const { serve } = require('../src/web/server');
  const port = parsePort(args);

  const db = openDb();
  const server = serve(db, port ? { port } : {});

  const shutdown = () => {
    console.log('\nShutting down.');
    server.close(() => {
      // A login that switched profiles mid-process replaces the db handle
      // (see auth.js's switchProfile) — close whichever one is actually
      // current, not the one opened at startup, or this throws on an
      // already-closed handle instead of cleanly closing the live one.
      (server.turnbaseAuth ? server.turnbaseAuth.context.db : db).close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

/** Unmasked — a masked prompt needs raw-mode stdin, not worth hand-rolling for a one-time local CLI step. */
function promptPassword(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

function cmdProfileList() {
  const root = resolveProfileRoot();
  const registry = profiles.readRegistry(root);

  if (registry.profiles.length === 0) {
    console.log('No profiles yet. `turnbase profile create <name>`, or `turnbase profile migrate <name>` if you have existing data.');
    return;
  }
  for (const p of registry.profiles) {
    const marker = p.name === registry.activeProfile ? '*' : ' ';
    console.log(`${marker} ${p.name}  (${profiles.profileDataDir(root, p.name)})`);
  }
}

function cmdProfileUse(name) {
  if (!name) {
    console.error('usage: turnbase profile use <name>');
    process.exit(1);
  }
  const root = resolveProfileRoot();
  try {
    profiles.setActiveProfile(root, name);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  console.log(`Active profile is now "${name}".`);
}

async function cmdProfileCreate(name) {
  if (!name) {
    console.error('usage: turnbase profile create <name>');
    process.exit(1);
  }
  const root = resolveProfileRoot();
  const password = await promptPassword(`Password for the new profile "${name}": `);
  try {
    await profiles.createProfile(root, { name, password });
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  console.log(`Profile "${name}" created.`);
}

async function cmdProfileMigrate(name) {
  if (!name) {
    console.error('usage: turnbase profile migrate <name>');
    process.exit(1);
  }

  const root = resolveProfileRoot();
  const legacyPaths = resolvePaths();

  if (!fs.existsSync(legacyPaths.dbPath)) {
    console.error(`no legacy database found at ${legacyPaths.dbPath} — nothing to migrate`);
    process.exit(1);
  }

  try {
    profiles.checkMigrationTarget(root, name);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const password = await promptPassword(`Password for the migrated profile "${name}": `);

  try {
    await profiles.createProfile(root, { name, password });
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const targetDir = profiles.profileDataDir(root, name);
  try {
    profiles.importLegacyFiles(targetDir, legacyPaths);
  } catch (err) {
    console.error(`profile "${name}" was created, but moving the legacy files failed: ${err.message}`);
    console.error(`check ${targetDir} by hand before retrying.`);
    process.exit(1);
  }

  console.log(`Migrated your existing Turnbase data into profile "${name}".`);
  console.log(`  ${targetDir}`);
  console.log('');
  console.log(`The original business config at ${legacyPaths.businessConfigPath} was left in place as a backup`);
  console.log('(the copy inside the profile is the one Turnbase will actually read from now on).');
}

async function cmdProfile(args) {
  const [sub, name] = args;
  switch (sub) {
    case 'list':
      cmdProfileList();
      break;
    case 'use':
      cmdProfileUse(name);
      break;
    case 'create':
      await cmdProfileCreate(name);
      break;
    case 'migrate':
      await cmdProfileMigrate(name);
      break;
    default:
      console.error(`unknown "turnbase profile" subcommand: "${sub}"\n`);
      console.log(USAGE);
      process.exit(1);
  }
}

async function main() {
  const [, , command, ...rest] = process.argv;

  switch (command) {
    case 'init':
      cmdInit();
      break;
    case 'serve':
      cmdServe(rest);
      break;
    case 'profile':
      await cmdProfile(rest);
      break;
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      console.log(USAGE);
      break;
    default:
      console.error(`unknown command: "${command}"\n`);
      console.log(USAGE);
      process.exit(1);
  }
}

main();
