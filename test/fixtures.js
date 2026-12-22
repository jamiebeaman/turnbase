'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDb } = require('../src/core/db');

/** A fresh, fully-migrated in-memory database — one per test, never touching disk. */
function testDb() {
  return openDb(':memory:');
}

const VALID_BUSINESS_CONFIG = `module.exports = {
  fullName: 'Jane Doe',
  jobTitle: 'Independent Software Contractor',
  address: '123 Main St\\nVictoria, BC V8V 0A1',
  phone: '(250) 555-0100',
  email: 'jane@example.com',
  gstNumber: '',
  paymentInstructions: 'Make all cheques payable to "Jane Doe". Thank you.',
  paymentTermsDays: 15,
  jurisdiction: 'ca-bc',
};
`;

/**
 * Points TURNBASE_DATA_DIR at a fresh, empty temp dir for the test's
 * duration — for anything that needs paths.js's resolution to land
 * somewhere real but doesn't want a business config pre-written (e.g.
 * exercising the Settings screen's "nothing configured yet" state, which
 * withBusinessConfig below can't produce since it always writes one).
 * Always restores the previous env var and removes the temp dir
 * afterwards, pass or fail. `fn` receives the temp dir's path.
 */
function withTempDataDir(fn) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnbase-test-'));
    const previous = process.env.TURNBASE_DATA_DIR;
    process.env.TURNBASE_DATA_DIR = dir;
    try {
      await fn(dir);
    } finally {
      if (previous === undefined) delete process.env.TURNBASE_DATA_DIR;
      else process.env.TURNBASE_DATA_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

/**
 * Wraps a test that needs invoices.js's loadBusinessConfig()/
 * loadJurisdiction() to succeed — same temp data dir as withTempDataDir,
 * pre-loaded with a valid business config for the test's duration.
 */
function withBusinessConfig(fn) {
  return withTempDataDir(async (dir) => {
    fs.writeFileSync(path.join(dir, 'business.config.js'), VALID_BUSINESS_CONFIG);
    await fn();
  });
}

module.exports = { testDb, withTempDataDir, withBusinessConfig };
