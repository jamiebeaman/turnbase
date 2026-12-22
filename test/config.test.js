'use strict';

// config.js had no direct test coverage before this file — only indirect,
// happy-path-only coverage via test/fixtures.js's withBusinessConfig. These
// tests exercise it directly, with an explicit configPath per test (every
// function here accepts one) rather than TURNBASE_DATA_DIR — no need for
// the env-var indirection when the function being tested already takes the
// path as a parameter.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  loadBusinessConfig,
  loadJurisdiction,
  readBusinessConfigDraft,
  saveBusinessConfig,
  listJurisdictions,
} = require('../src/core/config');
const { ValidationError } = require('../src/core/errors');

function tempConfigPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnbase-config-test-'));
  return path.join(dir, 'business.config.js');
}

const VALID_INPUT = {
  fullName: 'Jane Doe',
  jobTitle: 'Independent Software Contractor',
  address: '123 Main St\nVictoria, BC V8V 0A1',
  phone: '(250) 555-0100',
  email: 'jane@example.com',
  gstNumber: '',
  paymentInstructions: 'Make all cheques payable to "Jane Doe". Thank you.',
  paymentTermsDays: 15,
  jurisdiction: 'ca-bc',
};

test('loadBusinessConfig: missing file, missing field, and placeholder text all refuse clearly', () => {
  const configPath = tempConfigPath();
  assert.throws(() => loadBusinessConfig(configPath), ValidationError);

  fs.writeFileSync(configPath, `module.exports = ${JSON.stringify({ ...VALID_INPUT, fullName: '' })};`);
  assert.throws(() => loadBusinessConfig(configPath), /missing: fullName/);

  fs.writeFileSync(
    configPath,
    `module.exports = ${JSON.stringify({ ...VALID_INPUT, jobTitle: 'REPLACE BEFORE USE' })};`
  );
  assert.throws(() => loadBusinessConfig(configPath), /placeholder values for: jobTitle/);
});

test('loadBusinessConfig: a valid file loads and normalizes optional fields', () => {
  const configPath = tempConfigPath();
  fs.writeFileSync(configPath, `module.exports = ${JSON.stringify(VALID_INPUT)};`);
  const config = loadBusinessConfig(configPath);
  assert.equal(config.fullName, 'Jane Doe');
  assert.equal(config.paymentTermsDays, 15);
  assert.equal(config.jurisdiction, 'ca-bc');
});

test('loadJurisdiction: unknown code refuses, ca-bc returns real tax data', () => {
  assert.throws(() => loadJurisdiction('xx-nowhere'), ValidationError);
  const bc = loadJurisdiction('ca-bc');
  assert.equal(bc.code, 'ca-bc');
  assert.ok(bc.taxes.find((t) => t.code === 'GST'));
  assert.equal(typeof bc.smallSupplierThresholdCents, 'number');
});

test('readBusinessConfigDraft: never throws — missing, broken, placeholder, and valid all render as data', () => {
  const missingPath = tempConfigPath();
  const missing = readBusinessConfigDraft(missingPath);
  assert.equal(missing.exists, false);
  assert.equal(missing.hasPlaceholders, false);
  assert.equal(missing.loadError, null);
  assert.equal(missing.values.fullName, ''); // defaults, not real data
  assert.equal(missing.values.paymentTermsDays, 15);
  assert.equal(missing.values.jurisdiction, 'ca-bc');

  const brokenPath = tempConfigPath();
  fs.writeFileSync(brokenPath, 'this is not valid javascript {{{');
  const broken = readBusinessConfigDraft(brokenPath);
  assert.equal(broken.exists, true);
  assert.ok(broken.loadError);

  const placeholderPath = tempConfigPath();
  fs.writeFileSync(placeholderPath, `module.exports = ${JSON.stringify({ ...VALID_INPUT, address: 'REPLACE BEFORE USE' })};`);
  const placeholder = readBusinessConfigDraft(placeholderPath);
  assert.equal(placeholder.exists, true);
  assert.equal(placeholder.hasPlaceholders, true);
  assert.equal(placeholder.loadError, null);

  const validPath = tempConfigPath();
  fs.writeFileSync(validPath, `module.exports = ${JSON.stringify(VALID_INPUT)};`);
  const valid = readBusinessConfigDraft(validPath);
  assert.deepEqual(valid, { exists: true, hasPlaceholders: false, loadError: null, values: VALID_INPUT });
});

test('saveBusinessConfig: rejects missing fields, placeholder text, bad paymentTermsDays, unknown jurisdiction', () => {
  const configPath = tempConfigPath();

  assert.throws(() => saveBusinessConfig({ ...VALID_INPUT, fullName: '' }, configPath), /missing: fullName/);
  assert.throws(
    () => saveBusinessConfig({ ...VALID_INPUT, address: 'REPLACE BEFORE USE' }, configPath),
    /placeholder/
  );
  assert.throws(
    () => saveBusinessConfig({ ...VALID_INPUT, paymentTermsDays: -1 }, configPath),
    /paymentTermsDays/
  );
  assert.throws(
    () => saveBusinessConfig({ ...VALID_INPUT, paymentTermsDays: 'soon' }, configPath),
    /paymentTermsDays/
  );
  assert.throws(
    () => saveBusinessConfig({ ...VALID_INPUT, jurisdiction: 'xx-nowhere' }, configPath),
    ValidationError
  );

  // None of the rejected attempts above should have left a file behind.
  assert.equal(fs.existsSync(configPath), false);
});

test('saveBusinessConfig: writes a file loadBusinessConfig can read straight back, round-tripping tricky text exactly', () => {
  const configPath = tempConfigPath();
  const tricky = {
    ...VALID_INPUT,
    fullName: 'O\'Brien "Jamie" \\ Co.',
    address: 'Line one\nLine "two"\nLine \\three\\',
    paymentTermsDays: '30', // a web form sends strings; must still normalize to a number
  };

  const saved = saveBusinessConfig(tricky, configPath);
  assert.equal(saved.fullName, tricky.fullName);
  assert.equal(saved.address, tricky.address);
  assert.equal(saved.paymentTermsDays, 30);

  // And it's not just the return value — the file on disk is independently loadable.
  const reloaded = loadBusinessConfig(configPath);
  assert.deepEqual(reloaded, saved);
});

test('saveBusinessConfig: overwrites an existing file (e.g. one still full of placeholders)', () => {
  const configPath = tempConfigPath();
  fs.writeFileSync(configPath, `module.exports = ${JSON.stringify({ ...VALID_INPUT, fullName: 'REPLACE BEFORE USE' })};`);

  saveBusinessConfig(VALID_INPUT, configPath);
  const config = loadBusinessConfig(configPath);
  assert.equal(config.fullName, 'Jane Doe');
});

test('listJurisdictions: includes ca-bc with its display name', () => {
  const jurisdictions = listJurisdictions();
  assert.deepEqual(
    jurisdictions.find((j) => j.code === 'ca-bc'),
    { code: 'ca-bc', displayName: 'British Columbia, Canada' }
  );
});
