'use strict';

// The invoice-number convention (schema/014-invoice-numbering.sql): a
// counting-up counter or a random code, a "start from" value, and a prefix.
// The last test spawns two real processes against one database file — the
// allocation's whole job is to stay correct under exactly that race, and
// until now that had only ever been checked by hand.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { testDb, withBusinessConfig } = require('./fixtures');
const quests = require('../src/core/quests');
const tasks = require('../src/core/tasks');
const clients = require('../src/core/clients');
const invoices = require('../src/core/invoices');
const { openDb } = require('../src/core/db');
const { ValidationError } = require('../src/core/errors');

function setupQuest(db) {
  const quest = quests.createQuest(db, { name: 'Numbering Quest', defaultRateCents: 10000 });
  const client = clients.createClient(db, { name: 'Acme Corp' });
  return quests.linkQuestClient(db, quest.id, client.id);
}

let taskCounter = 0;
function newDraft(db, quest) {
  const task = tasks.createTask(db, { projectId: quest.id, title: `Task ${++taskCounter}` });
  tasks.completeTask(db, task.id, { hours: 1 });
  return invoices.createDraftInvoice(db, quest, {});
}

function issue(db, quest, options = {}) {
  const draft = newDraft(db, quest);
  return invoices.issueInvoice(db, draft.id, { issueDate: '2026-06-01', ...options });
}

function storedNumbering(db, id) {
  // Spread into a plain object: node:sqlite rows have a null prototype, which
  // strict deepEqual would never match against an object literal.
  return { ...db.prepare('SELECT number, number_year, number_sequence FROM invoices WHERE id = ?').get(id) };
}

test(
  'numbering defaults: counts up from 0001 with no prefix, from a seeded settings row',
  withBusinessConfig(() => {
    const db = testDb();
    const quest = setupQuest(db);

    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invoice_settings').get().n, 1);
    assert.deepEqual(invoices.getNumberingSettings(db), {
      mode: 'increment',
      startFrom: 0,
      prefix: '',
      lastUsedSequence: 0,
      nextNumberPreview: '0001',
    });

    const first = issue(db, quest);
    assert.equal(first.number, '0001');
    // Stored as the counter: no year, a sequence — what the partial unique index keys on.
    assert.deepEqual(storedNumbering(db, first.id), { number: '0001', number_year: null, number_sequence: 1 });

    const settings = invoices.getNumberingSettings(db);
    assert.equal(settings.lastUsedSequence, 1);
    assert.equal(settings.nextNumberPreview, '0002');
  })
);

test('openDb: a second writer waits for the lock instead of failing at once (busy_timeout)', () => {
  assert.equal(testDb().prepare('PRAGMA busy_timeout').get().timeout, 5000);
});

test(
  'start-from is the last number already used: 41 gives 0042, lowering it changes nothing, raising it skips ahead',
  withBusinessConfig(() => {
    const db = testDb();
    const quest = setupQuest(db);

    const saved = invoices.saveNumberingSettings(db, { startFrom: 41 });
    assert.equal(saved.nextNumberPreview, '0042');
    assert.equal(issue(db, quest).number, '0042');

    // Lowered below what's already been issued: the next number is still 0043.
    assert.equal(invoices.saveNumberingSettings(db, { startFrom: 0 }).nextNumberPreview, '0043');
    assert.equal(issue(db, quest).number, '0043');

    // Raised: skips ahead. Given as a digit string, the way the form sends it.
    assert.equal(invoices.saveNumberingSettings(db, { startFrom: '1000' }).nextNumberPreview, '1001');
    assert.equal(issue(db, quest).number, '1001');
  })
);

test(
  'prefix applies to the number, and changing it mid-stream continues the same counter',
  withBusinessConfig(() => {
    const db = testDb();
    const quest = setupQuest(db);

    invoices.saveNumberingSettings(db, { prefix: 'INV-' });
    assert.equal(issue(db, quest).number, 'INV-0001');

    // Trimmed on save; the counter carries on under the new prefix.
    const saved = invoices.saveNumberingSettings(db, { prefix: '  B-  ' });
    assert.equal(saved.prefix, 'B-');
    assert.equal(saved.nextNumberPreview, 'B-0002');
    assert.equal(issue(db, quest).number, 'B-0002');
  })
);

test(
  'numbers wider than four digits just get longer, never truncated',
  withBusinessConfig(() => {
    const db = testDb();
    const quest = setupQuest(db);
    invoices.saveNumberingSettings(db, { startFrom: 9998 });
    assert.equal(issue(db, quest).number, '9999');
    assert.equal(issue(db, quest).number, '10000');
  })
);

test(
  'the counter ignores legacy per-year numbers, and a voided invoice keeps its number',
  withBusinessConfig(() => {
    const db = testDb();
    const quest = setupQuest(db);

    // An invoice issued under the old "<year>-<NNN>" convention, as it sits in an existing database.
    db.prepare(
      `INSERT INTO invoices (project_id, client_id, number, number_year, number_sequence, status)
       VALUES (?, ?, '2026-007', 2026, 7, 'issued')`
    ).run(quest.id, quest.clientId);

    const first = issue(db, quest);
    assert.equal(first.number, '0001', 'the legacy 2026-007 must not push the new counter forward');

    // Voiding keeps the row and its number, so it is never reused.
    invoices.voidInvoice(db, first.id);
    assert.equal(issue(db, quest).number, '0002');
  })
);

test(
  'random mode: prefix plus 4 uppercase alphanumerics with at least one letter, and no sequence stored',
  withBusinessConfig(() => {
    const db = testDb();
    const quest = setupQuest(db);
    const saved = invoices.saveNumberingSettings(db, { mode: 'random', prefix: 'R-' });
    assert.equal(saved.nextNumberPreview, null, 'there is nothing to predict in random mode');

    const seen = new Set();
    for (let i = 0; i < 30; i++) {
      const issued = issue(db, quest);
      assert.match(issued.number, /^R-[A-Z0-9]{4}$/);
      assert.match(issued.number.slice(2), /[A-Z]/, 'an all-digit code could be mistaken for a counter number');
      assert.deepEqual(storedNumbering(db, issued.id), { number: issued.number, number_year: null, number_sequence: null });
      seen.add(issued.number);
    }
    assert.equal(seen.size, 30, 'every issued number is distinct');
    assert.equal(invoices.getNumberingSettings(db).lastUsedSequence, 0, 'random invoices never move the counter');
  })
);

test(
  'random mode retries past a code that is already taken, and refuses cleanly after 50 attempts',
  withBusinessConfig(() => {
    const db = testDb();
    const quest = setupQuest(db);
    invoices.saveNumberingSettings(db, { mode: 'random' });

    assert.equal(issue(db, quest, { randomCode: () => 'AAAA' }).number, 'AAAA');

    // Taken twice over, then free.
    let calls = 0;
    const codes = ['AAAA', 'AAAA', 'BBBB'];
    const second = issue(db, quest, { randomCode: () => codes[calls++] });
    assert.equal(second.number, 'BBBB');
    assert.equal(calls, 3);

    // Always taken: gives up with a clear error, and the draft stays an untouched draft.
    const draft = newDraft(db, quest);
    let attempts = 0;
    assert.throws(
      () => invoices.issueInvoice(db, draft.id, { randomCode: () => { attempts++; return 'AAAA'; } }),
      (err) => err instanceof ValidationError && /unused random invoice number/.test(err.message)
    );
    assert.equal(attempts, 50);
    assert.deepEqual(invoices.getInvoice(db, draft.id).status, 'draft');
    assert.equal(invoices.getInvoice(db, draft.id).number, null);
  })
);

test(
  'counting up skips a number string that is already taken, rather than failing forever',
  withBusinessConfig(() => {
    const db = testDb();
    const quest = setupQuest(db);
    issue(db, quest); // 0001
    issue(db, quest); // 0002

    // Something already holds "0003" without being part of the counter (a hand edit, say).
    db.prepare(
      `INSERT INTO invoices (project_id, client_id, number, status) VALUES (?, ?, '0003', 'issued')`
    ).run(quest.id, quest.clientId);

    const next = issue(db, quest);
    assert.equal(next.number, '0004');
    assert.equal(storedNumbering(db, next.id).number_sequence, 4);
  })
);

test(
  'switching modes back and forth: random invoices never disturb the counter',
  withBusinessConfig(() => {
    const db = testDb();
    const quest = setupQuest(db);
    assert.equal(issue(db, quest).number, '0001');

    invoices.saveNumberingSettings(db, { mode: 'random' });
    const random = issue(db, quest);
    assert.match(random.number, /^[A-Z0-9]{4}$/);

    invoices.saveNumberingSettings(db, { mode: 'increment' });
    assert.equal(issue(db, quest).number, '0002');
  })
);

test(
  'saving the settings validates everything first and writes nothing when anything is wrong',
  withBusinessConfig(() => {
    const db = testDb();
    const defaults = invoices.getNumberingSettings(db);

    const bad = [
      { mode: 'sequential' },
      { startFrom: '12ab' },
      { startFrom: -1 },
      { startFrom: 1.5 },
      { startFrom: 100000000 },
      { startFrom: '99999999999999999999' },
      { prefix: 'x'.repeat(21) },
      { prefix: 'A\nB' },
      { prefix: 42 },
      // A bad field alongside good ones must not let the good ones through.
      { mode: 'random', prefix: 'OK-', startFrom: 'nope' },
    ];
    for (const input of bad) {
      assert.throws(() => invoices.saveNumberingSettings(db, input), ValidationError, JSON.stringify(input));
    }
    assert.deepEqual(invoices.getNumberingSettings(db), defaults);

    // A cleared start-from field means the default, and omitted fields keep what was stored.
    invoices.saveNumberingSettings(db, { prefix: 'X-', startFrom: 7 });
    assert.equal(invoices.saveNumberingSettings(db, { startFrom: '' }).startFrom, 0);
    const modeOnly = invoices.saveNumberingSettings(db, { mode: 'random' });
    assert.equal(modeOnly.prefix, 'X-');
    assert.equal(modeOnly.mode, 'random');
  })
);

test(
  'issueInvoice re-checks the draft inside its transaction, so a draft that changed meanwhile is never numbered',
  withBusinessConfig(() => {
    const db = testDb();
    const quest = setupQuest(db);
    const draft = newDraft(db, quest);

    // Simulates another process winning between issueInvoice's first status
    // check and the moment it takes the write lock: just before BEGIN
    // IMMEDIATE, the draft is voided from outside.
    const racing = new Proxy(db, {
      get(target, prop) {
        if (prop === 'exec') {
          return (sql) => {
            if (sql === 'BEGIN IMMEDIATE') {
              target.prepare("UPDATE invoices SET status = 'void' WHERE id = ?").run(draft.id);
            }
            return target.exec(sql);
          };
        }
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    assert.throws(
      () => invoices.issueInvoice(racing, draft.id, { issueDate: '2026-06-01' }),
      (err) => err instanceof ValidationError && /not a draft/.test(err.message)
    );
    assert.deepEqual(storedNumbering(db, draft.id), { number: null, number_year: null, number_sequence: null });
  })
);

test(
  'migration 014 upgrades an existing database: a legacy invoice keeps its number and the counter starts fresh',
  withBusinessConfig(() => {
    const { DatabaseSync } = require('node:sqlite');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'turnbase-upgrade-'));
    try {
      const file = path.join(dir, 'before.db');

      // Build the database exactly as it stands before this feature: every
      // migration that predates 014, applied the way runMigrations does.
      const raw = new DatabaseSync(file);
      raw.exec('PRAGMA foreign_keys = ON');
      raw.exec('CREATE TABLE schema_migrations (version TEXT NOT NULL PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)');
      const schemaDir = path.join(__dirname, '..', 'schema');
      for (const name of fs.readdirSync(schemaDir).filter((n) => n.endsWith('.sql')).sort()) {
        if (name >= '014') break;
        raw.exec(fs.readFileSync(path.join(schemaDir, name), 'utf8'));
        raw.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(name);
      }
      raw.exec(`
        INSERT INTO projects (slug, name) VALUES ('legacy', 'Legacy');
        INSERT INTO clients (name) VALUES ('Old Client');
        INSERT INTO invoices (project_id, client_id, number, number_year, number_sequence, status, issue_date)
          VALUES (1, 1, '2026-005', 2026, 5, 'issued', '2026-03-01');
        INSERT INTO invoices (project_id, client_id, status) VALUES (1, 1, 'draft');
      `);
      raw.close();

      const db = openDb(file); // applies 014 (and anything after it) on top
      try {
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version LIKE '014-%'").get().n, 1);
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

        assert.equal(invoices.getInvoice(db, 1).number, '2026-005', 'an already-issued invoice is untouched');
        assert.deepEqual(invoices.getNumberingSettings(db), {
          mode: 'increment',
          startFrom: 0,
          prefix: '',
          lastUsedSequence: 0,
          nextNumberPreview: '0001',
        });

        // The existing draft issues under the new convention, alongside the legacy row.
        const issued = invoices.issueInvoice(db, 2, { issueDate: '2026-06-01' });
        assert.equal(issued.number, '0001');
        assert.equal(invoices.getInvoice(db, 1).number, '2026-005');
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })
);

// Pulls one top-level function's source out of public/app.js (a plain browser
// script, not a module, so it can't be require()d): from "function name(" to
// its matching closing brace.
function extractAppFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `function ${name} not found in public/app.js`);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unbalanced braces in ${name}`);
}

test(
  'the numbering dialog\'s live "next invoice will be ..." text agrees with what the server would issue',
  withBusinessConfig(() => {
    const vm = require('node:vm');
    const appSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const code = ['padInvoiceNumber', 'updateInvoiceNumberingPreview']
      .map((name) => extractAppFunction(appSource, name))
      .join('\n');

    // Runs the dialog's real preview function against stand-ins for its form.
    function dialogText({ mode, startFrom, prefix, lastUsed }) {
      const context = {
        invoiceNumberingLastUsed: lastUsed,
        invoiceNumberingStartField: { hidden: false },
        invoiceNumberingPreview: { textContent: '' },
        invoiceNumberingForm: {
          elements: { mode: { value: mode }, prefix: { value: prefix }, startFrom: { value: startFrom } },
        },
      };
      vm.runInNewContext(`${code}\nupdateInvoiceNumberingPreview();`, context);
      return { text: context.invoiceNumberingPreview.textContent, startHidden: context.invoiceNumberingStartField.hidden };
    }

    const cases = [
      { mode: 'increment', startFrom: '0000', prefix: '', lastUsed: 0 },
      { mode: 'increment', startFrom: '0041', prefix: '', lastUsed: 0 },
      { mode: 'increment', startFrom: '', prefix: 'INV-', lastUsed: 0 },
      { mode: 'increment', startFrom: '0000', prefix: 'INV-', lastUsed: 7 },
      { mode: 'increment', startFrom: '0003', prefix: '  B-  ', lastUsed: 7 }, // below what's used
      { mode: 'increment', startFrom: '1000', prefix: '', lastUsed: 7 },
      { mode: 'increment', startFrom: '9999', prefix: '', lastUsed: 0 }, // widens past four digits
    ];
    for (const c of cases) {
      const db = testDb();
      const quest = setupQuest(db);
      // Real issued counter numbers up to lastUsed, so the server has a real "last used".
      for (let n = 1; n <= c.lastUsed; n++) {
        db.prepare(
          "INSERT INTO invoices (project_id, client_id, number, number_sequence, status) VALUES (?, ?, ?, ?, 'issued')"
        ).run(quest.id, quest.clientId, `OLD-${n}`, n);
      }
      const server = invoices.saveNumberingSettings(db, { mode: 'increment', startFrom: c.startFrom, prefix: c.prefix });

      const shown = dialogText(c);
      assert.equal(shown.startHidden, false);
      assert.ok(
        shown.text.includes(`numbered ${server.nextNumberPreview}.`),
        `dialog says "${shown.text}" but the server's next number is ${server.nextNumberPreview} for ${JSON.stringify(c)}`
      );
    }

    // Random mode: no prediction, the start-from field hides, and the example carries the prefix.
    const random = dialogText({ mode: 'random', startFrom: '0000', prefix: 'R-', lastUsed: 3 });
    assert.equal(random.startHidden, true);
    assert.match(random.text, /random 4-character code, for example R-[A-Z0-9]{4}\./);

    // Nonsense in the start-from box is called out, not turned into a number.
    assert.match(dialogText({ mode: 'increment', startFrom: '12ab', prefix: '', lastUsed: 0 }).text, /digits only/);
  })
);

const ISSUE_WORKER = `
  const [root, ...ids] = process.argv.slice(1);
  const { openDb } = require(root + '/src/core/db');
  const invoices = require(root + '/src/core/invoices');
  const db = openDb();
  for (const id of ids) invoices.issueInvoice(db, Number(id), { issueDate: '2026-06-01' });
  db.close();
`;

function runIssueWorker(ids) {
  const repoRoot = path.join(__dirname, '..');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', ISSUE_WORKER, repoRoot, ...ids.map(String)], {
      env: process.env, // carries TURNBASE_DATA_DIR, so both workers open the same database file
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

test(
  'two real processes issuing at the same time get distinct, contiguous numbers',
  { timeout: 60000 },
  withBusinessConfig(async () => {
    const db = openDb(); // a real file under TURNBASE_DATA_DIR, not :memory: — the point is two processes sharing it
    const quest = setupQuest(db);
    const ids = [];
    for (let i = 0; i < 30; i++) {
      ids.push(
        Number(
          db.prepare("INSERT INTO invoices (project_id, client_id, status) VALUES (?, ?, 'draft')").run(quest.id, quest.clientId)
            .lastInsertRowid
        )
      );
    }
    db.close();

    // Interleaved, so the two workers contend for the lock at every step.
    const [a, b] = await Promise.all([
      runIssueWorker(ids.filter((_, i) => i % 2 === 0)),
      runIssueWorker(ids.filter((_, i) => i % 2 === 1)),
    ]);
    assert.equal(a.code, 0, a.stderr);
    assert.equal(b.code, 0, b.stderr);

    const check = openDb();
    const rows = check.prepare('SELECT number, number_sequence FROM invoices ORDER BY number_sequence').all();
    check.close();
    assert.equal(rows.length, 30);
    assert.deepEqual(
      rows.map((r) => r.number_sequence),
      Array.from({ length: 30 }, (_, i) => i + 1),
      'no duplicates and no gaps across both processes'
    );
    assert.equal(new Set(rows.map((r) => r.number)).size, 30);
    assert.equal(rows[0].number, '0001');
    assert.equal(rows[29].number, '0030');
  })
);
