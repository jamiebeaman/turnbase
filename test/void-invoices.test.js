'use strict';

// Voiding an issued, unpaid invoice (invoices.voidInvoice, schema/016): the
// record stays, but the time and expenses it billed go back to unbilled, so a
// mistake can be fixed where it came from and a new invoice generated — what
// "void and reissue" has to mean to be a fix at all. Before this, the work
// stayed stamped to the void invoice and could never be billed again.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { testDb, withBusinessConfig } = require('./fixtures');
const quests = require('../src/core/quests');
const tasks = require('../src/core/tasks');
const clients = require('../src/core/clients');
const expenses = require('../src/core/expenses');
const invoices = require('../src/core/invoices');
const { openDb } = require('../src/core/db');
const { renderInvoiceHtml } = require('../src/render/invoice.html');
const { ValidationError } = require('../src/core/errors');

function mkQuest(db, client, name, rateCents) {
  const quest = quests.createQuest(db, { name, defaultRateCents: rateCents });
  return quests.linkQuestClient(db, quest.id, client.id);
}

// A major task, done, with `minutes` logged against it.
function logTime(db, quest, title, minutes) {
  const task = tasks.createTask(db, { projectId: quest.id, title });
  tasks.completeTask(db, task.id, { minutes });
  return task;
}

function count(db, sql, ...params) {
  return db.prepare(sql).get(...params).n;
}

const stamped = (db, invoiceId) =>
  count(db, 'SELECT COUNT(*) AS n FROM time_entries WHERE invoice_id = ?', invoiceId) +
  count(db, 'SELECT COUNT(*) AS n FROM expenses WHERE invoice_id = ?', invoiceId);

// Wraps `db` so `before(target, sql)` runs just before the first `method`
// ('prepare' or 'exec') call whose SQL matches — a stand-in for "something else
// changed the database between the invoice being read and being written". For
// 'prepare', `before` may return a replacement statement. Hooking 'exec' is how
// to act just BEFORE a SAVEPOINT opens: a write made inside it would be rolled
// back along with it, which a real second connection's committed write never is.
function intercept(db, method, matches, before) {
  let fired = false;
  return new Proxy(db, {
    get(target, prop) {
      if (prop === method) {
        return (sql, ...rest) => {
          let replacement;
          if (!fired && matches(sql)) {
            fired = true;
            replacement = before(target, sql);
          }
          if (method === 'prepare') return replacement ?? target.prepare(sql);
          return target.exec(sql, ...rest);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

test(
  'voiding releases the time and expenses, keeps the record and its number, and the work can be invoiced again',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Acme' });
    const quest = mkQuest(db, client, 'Alpha', 6000);
    logTime(db, quest, 'Build', 60);
    expenses.logExpense(db, quest.id, { description: 'Hosting', amountCents: 1000 });

    const issued = invoices.issueInvoice(db, invoices.createDraftInvoice(db, quest).id, { issueDate: '2026-06-01' });
    assert.equal(stamped(db, issued.id), 2, 'an issued invoice holds its time and its expense');
    const [heldNode] = tasks.getTaskTree(db, quest.id);
    assert.equal(tasks.isTaskHistorical(heldNode), true);

    const voided = invoices.voidInvoice(db, issued.id);
    assert.equal(voided.status, 'void');
    assert.equal(voided.number, issued.number, 'the number stays on the void invoice');
    assert.equal(stamped(db, issued.id), 0, 'nothing is held by a void invoice');

    // The record itself is untouched: lines, totals, and the frozen render.
    assert.equal(invoices.getInvoiceLines(db, issued.id).length, 2);
    assert.equal(voided.subtotalCents, 7000);
    assert.equal(invoices.getRenderData(db, issued.id).subtotalCents, 7000);

    // The work is unbilled again, so the task is back on the active list...
    const [freedNode] = tasks.getTaskTree(db, quest.id);
    assert.equal(freedNode.uninvoicedMinutes, 60);
    assert.equal(tasks.isTaskHistorical(freedNode), false);

    // ...and invoices again, to the same amount, under the next number.
    const again = invoices.createDraftInvoice(db, quest);
    assert.equal(again.subtotalCents, 7000);
    const reissued = invoices.issueInvoice(db, again.id, { issueDate: '2026-06-02' });
    assert.notEqual(reissued.number, issued.number, 'a number is never reused');
    assert.equal(stamped(db, reissued.id), 2);
    assert.equal(stamped(db, issued.id), 0);
  })
);

test(
  'a wrong rate on an invoice by client: void, fix the rate, regenerate — the new invoice has the right amounts and the old one stays on record',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Northwind Co' });
    const alpha = mkQuest(db, client, 'Alpha', 9000); // should have been $75
    const beta = mkQuest(db, client, 'Beta', 9000);
    const gamma = mkQuest(db, client, 'Gamma', 7500); // also wrong: should be $90
    logTime(db, alpha, 'A work', 120);
    logTime(db, beta, 'B work', 60);
    logTime(db, gamma, 'G work', 60);

    const first = invoices.issueInvoice(db, invoices.createDraftClientInvoice(db, client).id, { issueDate: '2026-03-16' });
    assert.equal(first.subtotalCents, 18000 + 9000 + 7500);

    // Without the release, this is where it used to dead-end: nothing left to bill.
    invoices.voidInvoice(db, first.id);

    quests.setQuestBilling(db, alpha.id, { billingMode: 'hourly', defaultRateCents: 7500 });
    quests.setQuestBilling(db, gamma.id, { billingMode: 'hourly', defaultRateCents: 9000 });

    const second = invoices.createDraftClientInvoice(db, client);
    assert.deepEqual(
      invoices.getInvoiceLines(db, second.id).map((l) => [l.description, l.minutes, l.rateCents, l.amountCents]),
      [
        ['Alpha', 120, 7500, 15000],
        ['Beta', 60, 9000, 9000],
        ['Gamma', 60, 9000, 9000],
      ]
    );
    const reissued = invoices.issueInvoice(db, second.id, { issueDate: '2026-03-16' });
    assert.equal(reissued.subtotalCents, 33000);

    // The void invoice still says what it said — rates and all — and every
    // quest lists both, so the books show what happened.
    assert.deepEqual(
      invoices.getInvoiceLines(db, first.id).map((l) => [l.description, l.rateCents, l.amountCents]),
      [
        ['Alpha', 9000, 18000],
        ['Beta', 9000, 9000],
        ['Gamma', 7500, 7500],
      ]
    );
    for (const quest of [alpha, beta, gamma]) {
      assert.deepEqual(
        invoices.listInvoices(db, { projectId: quest.id }).map((i) => [i.id, i.status]).sort(),
        [
          [first.id, 'void'],
          [reissued.id, 'issued'],
        ].sort()
      );
    }
    assert.equal(stamped(db, first.id), 0);
    assert.equal(stamped(db, reissued.id), 3);
  })
);

test(
  'voiding an invoice by client that carries a flat fee releases the fee, the flat quest\'s time and the hourly time together',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Acme Corp' });
    const alpha = mkQuest(db, client, 'Alpha', 6000);
    let flat = quests.createQuest(db, { name: 'Flat', billingMode: 'flat', flatFeeCents: 50000 });
    flat = quests.linkQuestClient(db, flat.id, client.id);
    logTime(db, alpha, 'Build', 60);
    logTime(db, flat, 'Design', 90); // the fee stamps this time; it bills no minutes
    expenses.logExpense(db, flat.id, { description: 'Printing', amountCents: 2500 });

    const first = invoices.createDraftClientInvoice(db, client);
    assert.equal(first.subtotalCents, 6000 + 50000 + 2500);
    const issued = invoices.issueInvoice(db, first.id, { issueDate: '2026-05-01' });
    assert.equal(invoices.flatFeeConsumed(db, flat.id), true);
    assert.throws(() => invoices.createDraftClientInvoice(db, client), /nothing to invoice/);

    invoices.voidInvoice(db, issued.id);
    assert.equal(stamped(db, issued.id), 0, 'no time or expense is left on the void invoice');
    assert.equal(invoices.flatFeeConsumed(db, flat.id), false);
    assert.equal(tasks.getTaskTree(db, flat.id)[0].uninvoicedMinutes, 90);

    // Regenerated, it bills exactly what the void one did, under a new number.
    const again = invoices.createDraftClientInvoice(db, client);
    assert.deepEqual(
      invoices.getInvoiceLines(db, again.id).map((l) => [l.description, l.minutes, l.amountCents]),
      invoices.getInvoiceLines(db, issued.id).map((l) => [l.description, l.minutes, l.amountCents])
    );
    const reissued = invoices.issueInvoice(db, again.id, { issueDate: '2026-05-02' });
    assert.notEqual(reissued.number, issued.number);
  })
);

test(
  'after a void the logged time can be corrected too, and the new invoice bills the correction',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Acme' });
    const quest = mkQuest(db, client, 'Alpha', 6000);
    const task = logTime(db, quest, 'Build', 60);

    const issued = invoices.issueInvoice(db, invoices.createDraftInvoice(db, quest).id, { issueDate: '2026-06-01' });
    // Billed time is permanent: setUnbilledTime has nothing to replace, so it ADDS.
    tasks.setUnbilledTime(db, task.id, { hours: 5 });
    assert.equal(count(db, 'SELECT SUM(minutes) AS n FROM time_entries WHERE task_id = ?', task.id), 60 + 300);
    invoices.voidInvoice(db, issued.id);

    // Released, the original hour is now unbilled like any other, so the
    // task's time can be set to what it should have been, replacing both.
    tasks.setUnbilledTime(db, task.id, { hours: 2 });
    assert.equal(count(db, 'SELECT SUM(minutes) AS n FROM time_entries WHERE task_id = ?', task.id), 120);

    const again = invoices.createDraftInvoice(db, quest);
    assert.equal(invoices.getInvoiceLines(db, again.id)[0].minutes, 120);
    assert.equal(again.subtotalCents, 12000);
  })
);

test(
  'a paid invoice cannot be voided, and keeps its work',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Acme' });
    const quest = mkQuest(db, client, 'Alpha', 6000);
    logTime(db, quest, 'Build', 60);
    const issued = invoices.issueInvoice(db, invoices.createDraftInvoice(db, quest).id, { issueDate: '2026-06-01' });
    invoices.markPaid(db, issued.id, { paidDate: '2026-06-10' });

    assert.throws(() => invoices.voidInvoice(db, issued.id), (e) => e instanceof ValidationError && /paid/.test(e.message));
    assert.equal(invoices.getInvoice(db, issued.id).status, 'paid');
    assert.equal(stamped(db, issued.id), 1, 'a paid invoice still holds its time');
    assert.throws(() => invoices.createDraftInvoice(db, quest), /nothing to invoice/);
  })
);

test(
  'voiding is all-or-nothing: if releasing the work fails, the invoice is still issued and still holds it',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Acme' });
    const quest = mkQuest(db, client, 'Alpha', 6000);
    logTime(db, quest, 'Build', 60);
    expenses.logExpense(db, quest.id, { description: 'Hosting', amountCents: 1000 });
    const issued = invoices.issueInvoice(db, invoices.createDraftInvoice(db, quest).id, { issueDate: '2026-06-01' });

    // The status flip and the time release have already happened when the
    // expense release blows up.
    const failing = intercept(
      db,
      'prepare',
      (sql) => sql.includes('UPDATE expenses SET invoice_id = NULL'),
      () => ({ run: () => { throw new Error('disk full'); } })
    );
    assert.throws(() => invoices.voidInvoice(failing, issued.id), /disk full/);

    assert.equal(invoices.getInvoice(db, issued.id).status, 'issued', 'the status flip was rolled back');
    assert.equal(stamped(db, issued.id), 2, 'so was the release of the time');
    // And the database is usable afterwards (the savepoint was released).
    invoices.voidInvoice(db, issued.id);
    assert.equal(stamped(db, issued.id), 0);
  })
);

test(
  'voiding an invoice that was marked paid in the meantime refuses, and releases nothing',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Acme' });
    const quest = mkQuest(db, client, 'Alpha', 6000);
    logTime(db, quest, 'Build', 60);
    const issued = invoices.issueInvoice(db, invoices.createDraftInvoice(db, quest).id, { issueDate: '2026-06-01' });

    // Another tab marks it paid after this call read "issued" but before it wrote.
    const racing = intercept(
      db,
      'exec',
      (sql) => sql.startsWith('SAVEPOINT void_invoice'),
      (target) => {
        target.prepare("UPDATE invoices SET status = 'paid', paid_date = '2026-06-05' WHERE id = ?").run(issued.id);
      }
    );
    assert.throws(() => invoices.voidInvoice(racing, issued.id), /changed while it was being voided/);

    assert.equal(invoices.getInvoice(db, issued.id).status, 'paid', 'a paid invoice is not cancelled by a stale void');
    assert.equal(stamped(db, issued.id), 1, 'and its work is not handed out for billing twice');
  })
);

test(
  'marking paid an invoice that was voided in the meantime refuses, so no invoice is both paid and released',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Acme' });
    const quest = mkQuest(db, client, 'Alpha', 6000);
    logTime(db, quest, 'Build', 60);
    const issued = invoices.issueInvoice(db, invoices.createDraftInvoice(db, quest).id, { issueDate: '2026-06-01' });

    const racing = intercept(
      db,
      'prepare',
      (sql) => sql.includes("SET status = 'paid'"),
      () => {
        invoices.voidInvoice(db, issued.id); // the other tab's void lands first
      }
    );
    assert.throws(() => invoices.markPaid(racing, issued.id, {}), /changed while it was being marked paid/);
    assert.equal(invoices.getInvoice(db, issued.id).status, 'void');
    assert.equal(stamped(db, issued.id), 0);
  })
);

test(
  'a void invoice renders marked VOID, so a printed copy cannot be mistaken for a live one; an issued one is not marked',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Acme' });
    const quest = mkQuest(db, client, 'Alpha', 6000);
    logTime(db, quest, 'Build', 60);
    const issued = invoices.issueInvoice(db, invoices.createDraftInvoice(db, quest).id, { issueDate: '2026-06-01' });

    const live = renderInvoiceHtml(invoices.getRenderData(db, issued.id));
    assert.doesNotMatch(live, /<div class="doc-void-banner">/);

    invoices.voidInvoice(db, issued.id);
    const voidHtml = renderInvoiceHtml(invoices.getRenderData(db, issued.id));
    assert.match(voidHtml, /<div class="doc-void-banner">VOID/);
    assert.match(voidHtml, /Services Rendered for/, 'the rest of the document is still exactly what was issued');
    assert.match(voidHtml, new RegExp(issued.number));
  })
);

test(
  'migration 016 releases the work held by invoices that were already void, and nothing else',
  withBusinessConfig(() => {
    const { DatabaseSync } = require('node:sqlite');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnbase-upgrade-016-'));
    try {
      const file = path.join(dir, 'before.db');

      // The database as it stands before this migration.
      const raw = new DatabaseSync(file);
      raw.exec('PRAGMA foreign_keys = ON');
      raw.exec('CREATE TABLE schema_migrations (version TEXT NOT NULL PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)');
      const schemaDir = path.join(__dirname, '..', 'schema');
      for (const name of fs.readdirSync(schemaDir).filter((n) => n.endsWith('.sql')).sort()) {
        if (name >= '016') break;
        raw.exec(fs.readFileSync(path.join(schemaDir, name), 'utf8'));
        raw.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(name);
      }
      // One quest, one task per invoice, each with an hour of time and an expense stamped to it:
      // invoice 1 void (released), 2 issued, 3 paid, 4 draft (all kept), 5 an uploaded void one (nothing to release).
      raw.exec(`
        INSERT INTO projects (slug, name) VALUES ('q', 'Q');
        INSERT INTO clients (name) VALUES ('C');
        INSERT INTO tasks (project_id, title, status) VALUES (1, 't1', 'done'), (1, 't2', 'done'), (1, 't3', 'done'), (1, 't4', 'done');
        INSERT INTO invoices (project_id, client_id, number, number_sequence, status, issue_date, subtotal_cents, total_cents)
          VALUES (1, 1, '0001', 1, 'void',   '2026-10-01', 6000, 6000),
                 (1, 1, '0002', 2, 'issued', '2026-10-02', 6000, 6000),
                 (1, 1, '0003', 3, 'paid',   '2026-10-03', 6000, 6000);
        INSERT INTO invoices (project_id, client_id, status) VALUES (1, 1, 'draft');
        INSERT INTO invoices (project_id, client_id, status, source, external_number, issue_date, total_cents)
          VALUES (1, 1, 'void', 'uploaded', 'EXT-1', '2026-09-01', 100);
        INSERT INTO invoice_lines (invoice_id, kind, description, minutes, rate_cents, amount_cents, sort_order)
          VALUES (1, 'task', 't1', 60, 6000, 6000, 0);
        INSERT INTO time_entries (task_id, minutes, invoice_id) VALUES (1, 60, 1), (2, 60, 2), (3, 60, 3), (4, 60, 4);
        INSERT INTO expenses (project_id, description, amount_cents, invoice_id)
          VALUES (1, 'e1', 100, 1), (1, 'e2', 100, 2), (1, 'e3', 100, 3), (1, 'e4', 100, 4);
      `);
      raw.close();

      const db = openDb(file);
      try {
        const heldBy = (table) =>
          db.prepare(`SELECT invoice_id AS id FROM ${table} ORDER BY id`).all().map((r) => r.id);
        assert.deepEqual(heldBy('time_entries'), [null, 2, 3, 4], 'only the void invoice let go of its time');
        assert.deepEqual(heldBy('expenses'), [null, 2, 3, 4], 'and of its expense');

        // The void invoices themselves are exactly as they were.
        assert.deepEqual(
          db.prepare('SELECT id, status, number FROM invoices ORDER BY id').all().map((r) => ({ ...r })),
          [
            { id: 1, status: 'void', number: '0001' },
            { id: 2, status: 'issued', number: '0002' },
            { id: 3, status: 'paid', number: '0003' },
            { id: 4, status: 'draft', number: null },
            { id: 5, status: 'void', number: null },
          ]
        );
        assert.equal(count(db, 'SELECT COUNT(*) AS n FROM invoice_lines WHERE invoice_id = 1'), 1);
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })
);
