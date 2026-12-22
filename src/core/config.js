'use strict';

// Loads and validates the business config that invoice/contract/tax
// generation reads from (config/business.config.example.js is the
// committed template; the real file lives outside this checkout — see
// paths.businessConfigPath). Deferred from Phase 1: nothing needed it
// until documents got generated.

const fs = require('node:fs');
const path = require('node:path');
const { resolvePaths } = require('./paths');
const { ValidationError } = require('./errors');

const REQUIRED_FIELDS = ['fullName', 'jobTitle', 'address', 'paymentInstructions'];
const JURISDICTIONS_DIR = path.join(__dirname, '..', '..', 'config', 'jurisdictions');
const PLACEHOLDER_MARKER = 'REPLACE BEFORE USE';

// Every field the tavern UI's Settings screen can show/edit, with the
// default a brand-new (or never-configured) install should present. Shared
// by loadBusinessConfig (strict), readBusinessConfigDraft (lenient), and
// saveBusinessConfig (write) so the three can't quietly drift apart on
// which fields exist or what "unset" means.
const FIELD_DEFAULTS = {
  fullName: '',
  jobTitle: '',
  address: '',
  phone: '',
  email: '',
  gstNumber: '',
  paymentInstructions: '',
  paymentTermsDays: 15,
  jurisdiction: 'ca-bc',
};

function findPlaceholders(config) {
  return REQUIRED_FIELDS.filter((field) => String(config[field] ?? '').includes(PLACEHOLDER_MARKER));
}

/**
 * Loads the business config fresh every call — `require()` would
 * otherwise cache it for the life of the process, and a user editing
 * their config while a long-running `turnbase serve` is up should see
 * the change take effect on the next invoice, not need a restart.
 */
function loadBusinessConfig(configPath = resolvePaths().businessConfigPath) {
  if (!fs.existsSync(configPath)) {
    throw new ValidationError(
      `no business config found at ${configPath}. Set it up from the tavern UI's Settings screen, or copy ` +
        'config/business.config.example.js there by hand and fill it in.'
    );
  }

  let config;
  try {
    const resolved = require.resolve(configPath);
    delete require.cache[resolved];
    config = require(resolved);
  } catch (err) {
    throw new ValidationError(`business config at ${configPath} failed to load: ${err.message}`);
  }

  const missing = REQUIRED_FIELDS.filter((field) => !config[field] || String(config[field]).trim() === '');
  if (missing.length > 0) {
    throw new ValidationError(`business config is missing: ${missing.join(', ')} (fill it in via Settings)`);
  }

  const placeholders = findPlaceholders(config);
  if (placeholders.length > 0) {
    throw new ValidationError(
      `business config still has placeholder values for: ${placeholders.join(', ')} — fill them in via Settings`
    );
  }

  return {
    fullName: config.fullName,
    jobTitle: config.jobTitle,
    address: config.address,
    phone: config.phone || '',
    email: config.email || '',
    gstNumber: config.gstNumber || '',
    paymentInstructions: config.paymentInstructions,
    paymentTermsDays: Number.isInteger(config.paymentTermsDays) ? config.paymentTermsDays : 15,
    jurisdiction: config.jurisdiction || 'ca-bc',
  };
}

/**
 * Reads whatever's on disk without loadBusinessConfig's strictness — used
 * only by the Settings screen, which needs "nothing set up yet" and "has
 * placeholder values" to be normal, renderable states rather than thrown
 * errors. Never caches (same require.cache-busting as loadBusinessConfig)
 * and never throws for a missing file; a syntax-broken file (someone
 * hand-editing it in an editor at the same time) is reported via
 * `loadError` instead of crashing the request.
 */
function readBusinessConfigDraft(configPath = resolvePaths().businessConfigPath) {
  if (!fs.existsSync(configPath)) {
    return { exists: false, hasPlaceholders: false, loadError: null, values: { ...FIELD_DEFAULTS } };
  }

  let raw;
  try {
    const resolved = require.resolve(configPath);
    delete require.cache[resolved];
    raw = require(resolved);
  } catch (err) {
    return { exists: true, hasPlaceholders: false, loadError: err.message, values: { ...FIELD_DEFAULTS } };
  }

  const values = { ...FIELD_DEFAULTS };
  for (const key of Object.keys(FIELD_DEFAULTS)) {
    if (raw[key] !== undefined && raw[key] !== null) values[key] = raw[key];
  }
  return { exists: true, hasPlaceholders: findPlaceholders(values).length > 0, loadError: null, values };
}

/**
 * Validates and writes a business config, from Settings-screen input.
 * Written as `module.exports = <JSON.stringify(...)>` — safe by
 * construction: every value becomes a JSON string/number literal, never
 * concatenated into the template raw, so nothing a user types (quotes,
 * backticks, `);`-looking text) can execute as code when the file is
 * `require()`-d back. Written to a temp file and renamed into place so a
 * process crash mid-write can never leave a half-written, unloadable
 * config behind.
 */
function saveBusinessConfig(input = {}, configPath = resolvePaths().businessConfigPath) {
  const next = { ...FIELD_DEFAULTS };
  for (const key of Object.keys(FIELD_DEFAULTS)) {
    if (input[key] === undefined || input[key] === null) continue;
    next[key] = key === 'paymentTermsDays' ? input[key] : String(input[key]).trim();
  }

  const paymentTermsDays = Number(next.paymentTermsDays);
  if (!Number.isInteger(paymentTermsDays) || paymentTermsDays < 0) {
    throw new ValidationError('paymentTermsDays must be a non-negative integer');
  }
  next.paymentTermsDays = paymentTermsDays;

  const missing = REQUIRED_FIELDS.filter((field) => !next[field]);
  if (missing.length > 0) {
    throw new ValidationError(`business config is missing: ${missing.join(', ')}`);
  }
  const placeholders = findPlaceholders(next);
  if (placeholders.length > 0) {
    throw new ValidationError(
      `still has placeholder ("${PLACEHOLDER_MARKER}") text in: ${placeholders.join(', ')} — replace it with the real value`
    );
  }

  loadJurisdiction(next.jurisdiction); // throws ValidationError if the code doesn't match a real file

  const contents =
    "// Turnbase business config — managed from the tavern UI's Settings screen.\n" +
    '// Editing this file by hand works too; either way, turnbase serve picks up\n' +
    '// the change on the next request, no restart needed.\n' +
    `module.exports = ${JSON.stringify(next, null, 2)};\n`;

  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmpPath = path.join(path.dirname(configPath), `.business.config.js.tmp-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmpPath, contents, 'utf8');
  fs.renameSync(tmpPath, configPath);

  return loadBusinessConfig(configPath);
}

/**
 * Every tax jurisdiction that ships in this repo, for the Settings
 * screen's dropdown — adding a new one (see config/jurisdictions/ca-bc.js's
 * header comment) makes it show up here automatically, no code change.
 */
function listJurisdictions() {
  return fs
    .readdirSync(JURISDICTIONS_DIR)
    .filter((filename) => filename.endsWith('.js'))
    .map((filename) => {
      const mod = require(path.join(JURISDICTIONS_DIR, filename));
      return { code: mod.code, displayName: mod.displayName };
    })
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}

/**
 * Loads a jurisdiction's tax data (config/jurisdictions/<code>.js) — rates,
 * defaults, the small-supplier threshold. Unlike the business config,
 * these ship in the repo and don't change at runtime, so no cache-busting.
 */
function loadJurisdiction(code) {
  const jurisdictionPath = path.join(JURISDICTIONS_DIR, `${code}.js`);
  if (!fs.existsSync(jurisdictionPath)) {
    throw new ValidationError(`no tax jurisdiction data for "${code}" (looked for ${jurisdictionPath})`);
  }
  return require(jurisdictionPath);
}

module.exports = {
  loadBusinessConfig,
  loadJurisdiction,
  readBusinessConfigDraft,
  saveBusinessConfig,
  listJurisdictions,
  REQUIRED_FIELDS,
};
