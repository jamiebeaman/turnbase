'use strict';

// Invoices BY CLIENT (invoices.createDraftClientInvoice): every invoiceable
// quest linked to a client billed on one invoice — one line per hourly quest,
// its project-fee line for a flat-fee one.
// Also covers the shared draft-writing path both kinds of invoice now go
// through (insertDraft) — in particular the guards against billing the same
// time twice — and the schema/015 migration underneath.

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

function mkClient(db, name = 'Acme Corp') {
  return clients.createClient(db, { name });
}

function mkQuest(db, client, name, options = {}) {
  const quest = quests.createQuest(db, { name, defaultRateCents: 6000, ...options });
  return client ? quests.linkQuestClient(db, quest.id, client.id) : quest;
}

// A major task, done, with `minutes` logged against it.
function logTime(db, quest, title, minutes, extra = {}) {
  const task = tasks.createTask(db, { projectId: quest.id, title, ...extra });
  tasks.completeTask(db, task.id, { minutes });
  return task;
}

// [description, level, minutes, rateCents, amountCents] per line.
function lineSummary(db, invoiceId) {
  return invoices
    .getInvoiceLines(db, invoiceId)
    .map((l) => [l.description, l.level, l.minutes, l.rateCents, l.amountCents]);
}

function count(db, sql, ...params) {
  return db.prepare(sql).get(...params).n;
}

test(
  'client invoice: bills each quest at its own rate, one line per quest, rolled-up time and all',
  withBusinessConfig(() => {
    const db = testDb();
    const client = mkClient(db);
    const alpha = mkQuest(db, client, 'Alpha', { defaultRateCents: 6000 }); // $60/hr
    const beta = mkQuest(db, client, 'Beta', { defaultRateCents: 10000 }); // $100/hr

    // Alpha: one major task whose time is split between itself and a subtask.
    const build = logTime(db, alpha, 'Build', 60);
    const tests = tasks.createTask(db, { projectId: alpha.id, parentId: build.id, title: 'Tests' });
    tasks.completeTask(db, tests.id, { minutes: 30 });
    logTime(db, beta, 'Design', 120);

    const draft = invoices.createDraftClientInvoice(db, client);
    assert.equal(draft.scope, 'client');
    assert.equal(draft.billingMode, 'hourly');
    assert.equal(draft.status, 'draft');
    assert.equal(draft.number, null);
    assert.equal(draft.clientId, client.id);
    assert.deepEqual(draft.skippedQuests, []);

    assert.deepEqual(lineSummary(db, draft.id), [
      ['Alpha', 0, 90, 6000, 9000],
      ['Beta', 0, 120, 10000, 20000],
    ]);
    assert.equal(draft.subtotalCents, 29000);
    assert.equal(draft.totalCents, 29000);

    assert.deepEqual(invoices.getInvoiceQuests(db, draft.id).map((q) => q.name), ['Alpha', 'Beta']);
    assert.equal(draft.projectId, Math.min(alpha.id, beta.id), 'project_id is the anchor: the lowest covered quest id');
  })
);

test(
  'client invoice: GST is charged on the whole invoice when asked for',
  withBusinessConfig(() => {
    const db = testDb();
    const client = mkClient(db);
    logTime(db, mkQuest(db, client, 'Alpha', { defaultRateCents: 6000 }), 'Work', 60);
    logTime(db, mkQuest(db, client, 'Beta', { defaultRateCents: 10000 }), 'Work', 60);

    const draft = invoices.createDraftClientInvoice(db, client, { chargeGst: true });
    assert.equal(draft.subtotalCents, 16000);
    assert.equal(draft.gstCents, 800); // ca-bc GST is 5%
    assert.equal(draft.totalCents, 16800);
  })
);

test(
  'client invoice: skips quests with invoicing off or nothing to bill and says why; includes archived quests; ignores other clients',
  withBusinessConfig(() => {
    const db = testDb();
    const client = mkClient(db);
    const other = mkClient(db, 'Someone Else');

    logTime(db, mkQuest(db, client, 'Alpha'), 'Work', 60);
    logTime(db, mkQuest(db, client, 'Flat Fee', { billingMode: 'flat', flatFeeCents: 50000 }), 'Work', 60);
    logTime(db, mkQuest(db, client, 'Invoicing Off', { invoiceable: false }), 'Work', 60);
    mkQuest(db, client, 'Idle'); // hourly and invoiceable, but nothing logged
    const archived = mkQuest(db, client, 'Archived Job');
    logTime(db, archived, 'Work', 30);
    quests.archiveQuest(db, archived.id);
    logTime(db, mkQuest(db, other, 'Not Theirs'), 'Work', 60);

    const draft = invoices.createDraftClientInvoice(db, client);
    assert.deepEqual(invoices.getInvoiceQuests(db, draft.id).map((q) => q.name), ['Alpha', 'Archived Job', 'Flat Fee']);
    assert.deepEqual(
      draft.skippedQuests.map((s) => [s.name, s.reason]),
      [
        ['Invoicing Off', 'invoicing is turned off for it'],
        ['Idle', 'nothing to bill yet'],
      ]
    );
    assert.ok(!JSON.stringify(draft.skippedQuests).includes('Not Theirs'), "another client's quest is not even mentioned");
  })
);

test(
  'client invoice: refuses clearly with no quests, or nothing to bill',
  withBusinessConfig(() => {
    const db = testDb();
    const client = mkClient(db);
    assert.throws(() => invoices.createDraftClientInvoice(db, client), /no quests linked yet/);

    mkQuest(db, client, 'Idle');
    logTime(db, mkQuest(db, client, 'Invoicing Off', { invoiceable: false }), 'Work', 60);
    assert.throws(() => invoices.createDraftClientInvoice(db, client), /nothing to invoice for "Acme Corp"/);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM invoices'), 0);

    assert.throws(
      () => invoices.createDraftClientInvoice(db, client, { itemizeTasks: 'yes' }),
      (err) => err instanceof ValidationError && /itemizeTasks/.test(err.message)
    );
  })
);

test(
  'client invoice: stamps every covered quest\'s time and expenses, leaves non-billable time alone, and bills nothing twice',
  withBusinessConfig(() => {
    const db = testDb();
    const client = mkClient(db);
    const alpha = mkQuest(db, client, 'Alpha');
    const beta = mkQuest(db, client, 'Beta');
    logTime(db, alpha, 'Work', 60);
    logTime(db, alpha, 'Freebie', 45, { billable: false });
    logTime(db, beta, 'Work', 30);
    const hosting = expenses.logExpense(db, alpha.id, { description: 'Hosting', amountCents: 1000 });

    const draft = invoices.createDraftClientInvoice(db, client);

    const stampOf = (title, questName) =>
      db
        .prepare(
          `SELECT te.invoice_id AS id FROM time_entries te
           JOIN tasks t ON t.id = te.task_id JOIN projects p ON p.id = t.project_id
           WHERE t.title = ? AND p.name = ?`
        )
        .get(title, questName).id;
    assert.equal(stampOf('Work', 'Alpha'), draft.id);
    assert.equal(stampOf('Work', 'Beta'), draft.id);
    assert.equal(stampOf('Freebie', 'Alpha'), null, 'non-billable time is never marked as billed');
    assert.equal(db.prepare('SELECT invoice_id AS id FROM expenses WHERE id = ?').get(hosting.id).id, draft.id);

    // Each quest's expenses sit right under that quest's own line, and name
    // the quest, since several quests share the table.
    assert.deepEqual(lineSummary(db, draft.id).map((l) => l[0]), ['Alpha', 'Hosting (Alpha)', 'Beta']);
    assert.equal(draft.subtotalCents, 6000 + 3000 + 1000);

    assert.throws(() => invoices.createDraftClientInvoice(db, client), /nothing to invoice/);
  })
);

test(
  'client invoice: itemizing adds an indented row per major task and changes no totals',
  withBusinessConfig(() => {
    const db = testDb();
    const client = mkClient(db);
    const alpha = mkQuest(db, client, 'Alpha', { defaultRateCents: 6000 });
    const beta = mkQuest(db, client, 'Beta', { defaultRateCents: 10000 });
    logTime(db, alpha, 'Build', 60);
    logTime(db, alpha, 'Docs', 25);
    logTime(db, beta, 'Design', 40); // 40/60 x $100 = 66.666... — the rounding case

    const plain = invoices.createDraftClientInvoice(db, client);
    const plainLines = lineSummary(db, plain.id);
    invoices.deleteInvoice(db, plain.id); // frees the time, so the same work can be drafted again

    const itemized = invoices.createDraftClientInvoice(db, client, { itemizeTasks: true });
    const itemizedLines = lineSummary(db, itemized.id);

    assert.equal(itemized.subtotalCents, plain.subtotalCents);
    assert.equal(itemized.totalCents, plain.totalCents);
    assert.equal(plain.subtotalCents, 8500 + 6667);
    assert.deepEqual(
      itemizedLines.filter((l) => l[1] === 0),
      plainLines,
      'the billed (level 0) lines are identical either way'
    );

    // Each quest's line is followed by its major tasks, indented, with time but no rate or amount.
    assert.deepEqual(itemizedLines, [
      ['Alpha', 0, 85, 6000, 8500],
      ['Build', 1, 60, null, 0],
      ['Docs', 1, 25, null, 0],
      ['Beta', 0, 40, 10000, 6667],
      ['Design', 1, 40, null, 0],
    ]);
  })
);

test(
  'client invoice: every problem across the quests comes back in one refusal, and nothing is written',
  withBusinessConfig(() => {
    const db = testDb();
    const client = mkClient(db);
    const alpha = mkQuest(db, client, 'Alpha');
    const beta = mkQuest(db, client, 'Beta', { defaultRateCents: 0 }); // never priced
    const gamma = mkQuest(db, client, 'Gamma');

    logTime(db, alpha, 'Real work', 60);
    const bare = tasks.createTask(db, { projectId: alpha.id, title: 'Bare major' });
    tasks.completeTask(db, bare.id, {}); // done, nothing logged under it
    logTime(db, beta, 'Priced at zero', 60);
    logTime(db, gamma, 'Fine', 60);

    assert.throws(
      () => invoices.createDraftClientInvoice(db, client),
      (err) => {
        assert.ok(err instanceof ValidationError);
        assert.match(err.message, /"Alpha": these completed major tasks have no time logged: "Bare major"/);
        assert.match(err.message, /"Beta": no hourly rate is set/);
        assert.doesNotMatch(err.message, /Gamma/, 'a quest with no problem is not blamed');
        return true;
      }
    );

    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM invoices'), 0);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM invoice_projects'), 0);
    assert.equal(
      count(db, 'SELECT COUNT(*) AS n FROM time_entries WHERE invoice_id IS NOT NULL'),
      0,
      "Gamma's time must not have been marked as billed by an invoice that never got created"
    );
  })
);

test(
  'client invoice: a quest with its own outstanding draft only contributes what is still unbilled',
  withBusinessConfig(() => {
    const db = testDb();
    const client = mkClient(db);
    const alpha = mkQuest(db, client, 'Alpha', { defaultRateCents: 6000 });
    const beta = mkQuest(db, client, 'Beta', { defaultRateCents: 6000 });
    logTime(db, alpha, 'First', 60);
    const questDraft = invoices.createDraftInvoice(db, alpha, {}); // marks Alpha's first hour as billed

    logTime(db, alpha, 'Second', 30);
    logTime(db, beta, 'Third', 30);

    const draft = invoices.createDraftClientInvoice(db, client);
    assert.deepEqual(lineSummary(db, draft.id), [
      ['Alpha', 0, 30, 6000, 3000],
      ['Beta', 0, 30, 6000, 3000],
    ]);
    assert.deepEqual(lineSummary(db, questDraft.id), [['First', 0, 60, 6000, 6000]], 'the earlier draft is untouched');
  })
);

test(
  'client invoice: deleting the draft frees every quest\'s time and expenses, so it can be drafted again',
  withBusinessConfig(() => {
    const db = testDb();
    const client = mkClient(db);
    const alpha = mkQuest(db, client, 'Alpha');
    const beta = mkQuest(db, client, 'Beta');
    logTime(db, alpha, 'Work', 60);
    logTime(db, beta, 'Work', 30);
    expenses.logExpense(db, beta.id, { description: 'Domain', amountCents: 2000 });

    const first = invoices.createDraftClientInvoice(db, client);
    invoices.deleteInvoice(db, first.id);

    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM time_entries WHERE invoice_id IS NOT NULL'), 0);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM expenses WHERE invoice_id IS NOT NULL'), 0);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM invoice_projects'), 0, 'the join rows go with the invoice');
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM invoice_lines'), 0);

    assert.equal(invoices.createDraftClientInvoice(db, client).subtotalCents, first.subtotalCents);
  })
);

test(
  'listInvoices: filters by quest (through the join), client and status; drafts first, then newest issue date; rows say who and what',
  withBusinessConfig(() => {
    const db = testDb();
    const acme = mkClient(db, 'Acme Corp');
    const other = mkClient(db, 'Other Co');
    const alpha = mkQuest(db, acme, 'Alpha');
    const beta = mkQuest(db, acme, 'Beta');
    const zed = mkQuest(db, other, 'Zed');

    logTime(db, zed, 'Z', 60);
    const z = invoices.issueInvoice(db, invoices.createDraftInvoice(db, zed, {}).id, { issueDate: '2026-01-01' });
    logTime(db, alpha, 'A1', 60);
    const a = invoices.issueInvoice(db, invoices.createDraftInvoice(db, alpha, {}).id, { issueDate: '2026-03-01' });
    logTime(db, alpha, 'A2', 30);
    logTime(db, beta, 'B1', 30);
    const c = invoices.createDraftClientInvoice(db, acme); // a draft covering Alpha and Beta

    const ids = (filters) => invoices.listInvoices(db, filters).map((i) => i.id);
    assert.deepEqual(ids({}), [c.id, a.id, z.id], 'the draft first, then the newer issue date');
    assert.deepEqual(ids({ projectId: alpha.id }), [c.id, a.id], 'an invoice by client lists under each quest it covers');
    assert.deepEqual(ids({ projectId: beta.id }), [c.id]);
    assert.deepEqual(ids({ projectId: zed.id }), [z.id]);
    assert.deepEqual(ids({ clientId: acme.id }), [c.id, a.id]);
    assert.deepEqual(ids({ clientId: other.id }), [z.id]);
    assert.deepEqual(ids({ status: 'draft' }), [c.id]);
    assert.deepEqual(ids({ projectId: alpha.id, status: 'issued' }), [a.id]);

    const listed = invoices.listInvoices(db, {});
    const byId = Object.fromEntries(listed.map((i) => [i.id, i]));
    assert.deepEqual(byId[c.id].quests.map((q) => q.name), ['Alpha', 'Beta']);
    assert.equal(byId[c.id].clientName, 'Acme Corp');
    assert.equal(byId[c.id].scope, 'client');
    assert.deepEqual(byId[a.id].quests.map((q) => q.name), ['Alpha']);
    assert.equal(byId[a.id].scope, 'quest');
    assert.equal(byId[z.id].clientName, 'Other Co');

    const detail = invoices.getInvoiceDetail(db, c.id);
    assert.equal(detail.clientName, 'Acme Corp');
    assert.deepEqual(detail.quests.map((q) => q.name), ['Alpha', 'Beta']);
    assert.equal(detail.lines.length, 2);
    assert.equal(invoices.getInvoiceDetail(db, 999999), null);
  })
);

test(
  'client invoice: issuing freezes every quest name, and tasks reach history only once it is issued',
  withBusinessConfig(() => {
    const db = testDb();
    const client = mkClient(db);
    const alpha = mkQuest(db, client, 'Alpha');
    const beta = mkQuest(db, client, 'Beta');
    logTime(db, alpha, 'A', 60);
    logTime(db, beta, 'B', 30);

    const historicalTitles = () =>
      [alpha, beta].flatMap((q) => tasks.getTaskTree(db, q.id).filter((n) => tasks.isTaskHistorical(n)).map((n) => n.title));

    const draft = invoices.createDraftClientInvoice(db, client);
    assert.deepEqual(historicalTitles(), [], 'a draft can still be discarded, so nothing has moved to history');
    assert.match(
      renderInvoiceHtml(invoices.getRenderData(db, draft.id)),
      /Services Rendered for:<\/span> <strong>Alpha, Beta<\/strong>/
    );

    const issued = invoices.issueInvoice(db, draft.id, { issueDate: '2026-06-15' });
    assert.equal(issued.number, '0001');
    assert.deepEqual(historicalTitles().sort(), ['A', 'B']);

    // Frozen: a quest renamed after issuing doesn't change what was sent.
    db.prepare("UPDATE projects SET name = 'Renamed' WHERE id = ?").run(beta.id);
    const frozen = invoices.getRenderData(db, issued.id);
    assert.deepEqual(frozen.quests.map((q) => q.name), ['Alpha', 'Beta']);
    assert.match(renderInvoiceHtml(frozen), /<strong>Alpha, Beta<\/strong>/);
  })
);

test(
  'a quest covered by a client invoice cannot be deleted — even when it is not the anchor — until the draft is gone',
  withBusinessConfig(() => {
    const db = testDb();
    const client = mkClient(db);
    const alpha = mkQuest(db, client, 'Alpha');
    const beta = mkQuest(db, client, 'Beta');
    logTime(db, alpha, 'A', 60);
    logTime(db, beta, 'B', 30);

    const draft = invoices.createDraftClientInvoice(db, client);
    assert.equal(draft.projectId, alpha.id);

    // Beta is not the anchor, so the old project_id-only check would have missed it and hit a raw FK error.
    for (const quest of [alpha, beta]) {
      assert.throws(
        () => quests.deleteQuest(db, quest.id),
        (err) => err instanceof ValidationError && new RegExp(`cannot delete "${quest.name}"`).test(err.message)
      );
    }

    invoices.deleteInvoice(db, draft.id);
    quests.deleteQuest(db, beta.id);
    assert.equal(quests.getQuestById(db, beta.id), null);
  })
);

test(
  "a quest's own invoice is scope quest with one invoice_projects row, and an uploaded invoice still lists under its quest",
  withBusinessConfig(() => {
    const db = testDb();
    const client = mkClient(db);
    const alpha = mkQuest(db, client, 'Alpha');
    logTime(db, alpha, 'A', 60);

    const own = invoices.createDraftInvoice(db, alpha, {});
    assert.equal(own.scope, 'quest');
    assert.equal(own.projectId, alpha.id);
    assert.deepEqual(invoices.getInvoiceQuests(db, own.id).map((q) => q.id), [alpha.id]);

    const uploaded = invoices.createUploadedInvoice(db, alpha, {
      file: { data: Buffer.from('%PDF-1.4 test'), originalFilename: 'theirs.pdf', mimeType: 'application/pdf' },
      externalNumber: 'EXT-1',
      issueDate: '2026-02-02',
      totalCents: 5000,
    });
    assert.equal(uploaded.scope, 'quest');
    assert.deepEqual(invoices.getInvoiceQuests(db, uploaded.id).map((q) => q.id), [alpha.id]);
    assert.deepEqual(
      invoices.listInvoices(db, { projectId: alpha.id }).map((i) => i.id).sort(),
      [own.id, uploaded.id].sort()
    );
  })
);

test(
  'a draft that read stale data fails instead of billing the same time twice (two connections, one file)',
  withBusinessConfig(() => {
    const a = openDb(); // a real file under TURNBASE_DATA_DIR: two connections is the whole point
    const b = openDb();
    try {
      const client = mkClient(a);
      const quest = mkQuest(a, client, 'Alpha');
      logTime(a, quest, 'Work', 60);

      // Simulates another process drafting the same quest between connection
      // A reading the unbilled time and A writing its invoice: just before A
      // inserts its invoice row, B drafts and commits one for the same time.
      let raced = false;
      const racing = new Proxy(a, {
        get(target, prop) {
          if (prop === 'prepare') {
            return (sql) => {
              if (!raced && sql.includes('INSERT INTO invoices')) {
                raced = true;
                invoices.createDraftInvoice(b, quest, {});
              }
              return target.prepare(sql);
            };
          }
          const value = target[prop];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      assert.throws(() => invoices.createDraftInvoice(racing, quest, {}));
      assert.equal(raced, true);

      // Only B's invoice exists, and it alone holds the time.
      assert.equal(count(a, 'SELECT COUNT(*) AS n FROM invoices'), 1);
      assert.equal(count(a, 'SELECT COUNT(*) AS n FROM invoice_lines'), 1);
      assert.equal(count(a, 'SELECT COUNT(DISTINCT invoice_id) AS n FROM time_entries'), 1);
    } finally {
      a.close();
      b.close();
    }
  })
);

test(
  'a draft whose stamps do not match its lines is refused and rolled back (the double-billing backstop)',
  withBusinessConfig(() => {
    const db = testDb();
    const client = mkClient(db);
    const quest = mkQuest(db, client, 'Alpha');
    logTime(db, quest, 'Work', 60);
    expenses.logExpense(db, quest.id, { description: 'Hosting', amountCents: 1000 });

    // A stamp that silently touches nothing — exactly what a lost race used to look like.
    const noOpWhen = (prefix) =>
      new Proxy(db, {
        get(target, prop) {
          if (prop === 'prepare') {
            return (sql) => (sql.trim().startsWith(prefix) ? { run: () => ({ changes: 0 }) } : target.prepare(sql));
          }
          const value = target[prop];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

    assert.throws(
      () => invoices.createDraftInvoice(noOpWhen('UPDATE time_entries SET invoice_id'), quest, {}),
      /could bill the same time twice/
    );
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM invoices'), 0, 'rolled back — no half-written invoice');
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM invoice_lines'), 0);

    assert.throws(
      () => invoices.createDraftInvoice(noOpWhen('UPDATE expenses SET invoice_id'), quest, {}),
      /already on another invoice/
    );
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM invoices'), 0);

    // And with nothing interfering, the very same quest drafts fine.
    assert.equal(invoices.createDraftInvoice(db, quest, {}).subtotalCents, 7000);
  })
);

test(
  'client invoice: flat-fee quests bill their fees with no time logged at all, rendered without Time or Rate columns',
  withBusinessConfig(() => {
    const db = testDb();
    const client = mkClient(db, 'Northwind Co');
    const main = mkQuest(db, client, 'Logo Design', { billingMode: 'flat', flatFeeCents: 120000 });
    const side = mkQuest(db, client, 'Print Brochure', { billingMode: 'flat', flatFeeCents: 45000 });
    // Logo Design: one done major task, never timed. Print Brochure: no tasks at all.
    tasks.completeTask(db, tasks.createTask(db, { projectId: main.id, title: 'Draw the logo' }).id, {});

    const draft = invoices.createDraftClientInvoice(db, client, { itemizeTasks: true });
    assert.equal(draft.billingMode, 'flat', 'nothing on it bills time');
    assert.deepEqual(draft.skippedQuests, []);
    assert.deepEqual(lineSummary(db, draft.id), [
      ['Logo Design — project fee', 0, null, null, 120000],
      ['Print Brochure — project fee', 0, null, null, 45000],
    ]);
    assert.equal(draft.subtotalCents, 165000);
    assert.deepEqual(invoices.getInvoiceQuests(db, draft.id).map((q) => q.name), ['Logo Design', 'Print Brochure']);

    const html = renderInvoiceHtml(invoices.getRenderData(db, draft.id));
    assert.match(html, /Logo Design — project fee/);
    assert.ok(!html.includes('<th class="doc-right">Time</th>'), 'the flat table: description and amount only');

    // Each fee now counts as billed — on its own quest's invoice too.
    assert.equal(invoices.flatFeeConsumed(db, main.id), true);
    assert.equal(invoices.flatFeeConsumed(db, side.id), true);
    assert.throws(() => invoices.createDraftInvoice(db, main, {}), /flat fee has already been invoiced/);
    assert.throws(() => invoices.createDraftClientInvoice(db, client), /nothing to invoice for "Northwind Co"/);

    // Discarding the draft frees both fees again.
    invoices.deleteInvoice(db, draft.id);
    assert.equal(invoices.flatFeeConsumed(db, main.id), false);
    assert.equal(invoices.flatFeeConsumed(db, side.id), false);
    assert.equal(invoices.createDraftClientInvoice(db, client).subtotalCents, 165000);
  })
);

test(
  "client invoice: flat fees and hourly quests share one invoice; a flat quest's time is marked billed but never counted as billed minutes",
  withBusinessConfig(() => {
    const db = testDb();
    const client = mkClient(db);
    const alpha = mkQuest(db, client, 'Alpha', { defaultRateCents: 6000 });
    const flat = mkQuest(db, client, 'Flat', { billingMode: 'flat', flatFeeCents: 50000 });
    logTime(db, alpha, 'Build', 60);
    logTime(db, flat, 'Design', 90); // tracked for interest — the fee doesn't bill it
    expenses.logExpense(db, flat.id, { description: 'Printing', amountCents: 2500 });

    // The double-billing backstop still holds on a mixed invoice: a time stamp
    // that silently touches nothing is refused, flat quest or not.
    const noOpTimeStamps = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql) =>
            sql.trim().startsWith('UPDATE time_entries SET invoice_id') ? { run: () => ({ changes: 0 }) } : target.prepare(sql);
        }
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    assert.throws(() => invoices.createDraftClientInvoice(noOpTimeStamps, client), /could bill the same time twice/);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM invoices'), 0);

    const draft = invoices.createDraftClientInvoice(db, client, { itemizeTasks: true });
    assert.equal(draft.billingMode, 'hourly', 'it bills time, so it keeps the Time and Rate columns');
    assert.deepEqual(lineSummary(db, draft.id), [
      ['Alpha', 0, 60, 6000, 6000],
      ['Build', 1, 60, null, 0],
      ['Flat — project fee', 0, null, null, 50000],
      ['Printing (Flat)', 0, null, null, 2500],
    ]);
    assert.equal(draft.subtotalCents, 58500);
    // Both quests' time is on the invoice — the flat quest's 90 minutes too,
    // so it never turns up later as unbilled.
    assert.equal(count(db, 'SELECT COALESCE(SUM(minutes), 0) AS n FROM time_entries WHERE invoice_id = ?', draft.id), 150);
    assert.equal(tasks.getTaskTree(db, flat.id)[0].uninvoicedMinutes, 0);

    const html = renderInvoiceHtml(invoices.getRenderData(db, draft.id));
    assert.match(html, /<th class="doc-right">Time<\/th>/);
    assert.match(html, /Flat — project fee/);
  })
);

test(
  'client invoice: a flat fee already on an invoice is not billed again (its new expenses are), and voiding frees it',
  withBusinessConfig(() => {
    const db = testDb();
    const client = mkClient(db);
    const flat = mkQuest(db, client, 'Flat', { billingMode: 'flat', flatFeeCents: 50000 });
    const own = invoices.issueInvoice(db, invoices.createDraftInvoice(db, flat, {}).id, { issueDate: '2026-03-01' });
    assert.throws(() => invoices.createDraftClientInvoice(db, client), /nothing to invoice/);

    const alpha = mkQuest(db, client, 'Alpha');
    logTime(db, alpha, 'Work', 60);
    let draft = invoices.createDraftClientInvoice(db, client);
    assert.deepEqual(
      draft.skippedQuests.map((s) => [s.name, s.reason]),
      [['Flat', 'its flat fee is already invoiced and there are no new billable expenses']]
    );
    invoices.deleteInvoice(db, draft.id);

    expenses.logExpense(db, flat.id, { description: 'Printing', amountCents: 2500 });
    draft = invoices.createDraftClientInvoice(db, client);
    assert.deepEqual(lineSummary(db, draft.id).map((l) => l[0]), ['Printing (Flat)', 'Alpha'], 'in quest order');
    assert.deepEqual(draft.skippedQuests, []);
    invoices.deleteInvoice(db, draft.id);

    // Voiding the quest's own invoice frees the fee for an invoice by client...
    invoices.voidInvoice(db, own.id);
    draft = invoices.createDraftClientInvoice(db, client);
    assert.ok(lineSummary(db, draft.id).some((l) => l[0] === 'Flat — project fee'));

    // ...and voiding that one frees it again.
    invoices.voidInvoice(db, invoices.issueInvoice(db, draft.id, { issueDate: '2026-04-01' }).id);
    assert.equal(invoices.flatFeeConsumed(db, flat.id), false);
  })
);

test(
  'client invoice: a flat-fee quest with no fee is refused alongside the hourly problems, and nothing is written',
  withBusinessConfig(() => {
    const db = testDb();
    const client = mkClient(db);
    const flat = mkQuest(db, client, 'Flat', { billingMode: 'flat', flatFeeCents: 50000 });
    // setQuestBilling refuses this, so only a hand-edited database gets here.
    db.prepare('UPDATE projects SET flat_fee_cents = NULL WHERE id = ?').run(flat.id);
    const alpha = mkQuest(db, client, 'Alpha');
    tasks.completeTask(db, tasks.createTask(db, { projectId: alpha.id, title: 'Bare' }).id, {});

    assert.throws(
      () => invoices.createDraftClientInvoice(db, client),
      (err) =>
        err instanceof ValidationError &&
        /"Flat": it is set to flat-fee billing but has no fee set/.test(err.message) &&
        /"Alpha": these completed major tasks have no time logged: "Bare"/.test(err.message)
    );
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM invoices'), 0);
  })
);

test(
  'migration 017 marks the fee line on every flat invoice already written, so fees billed before it stay billed',
  withBusinessConfig(() => {
    const { DatabaseSync } = require('node:sqlite');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnbase-upgrade-017-'));
    try {
      const file = path.join(dir, 'before.db');

      // The database as it stands before this migration.
      const raw = new DatabaseSync(file);
      raw.exec('PRAGMA foreign_keys = ON');
      raw.exec('CREATE TABLE schema_migrations (version TEXT NOT NULL PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)');
      const schemaDir = path.join(__dirname, '..', 'schema');
      for (const name of fs.readdirSync(schemaDir).filter((n) => n.endsWith('.sql')).sort()) {
        if (name >= '017') break;
        raw.exec(fs.readFileSync(path.join(schemaDir, name), 'utf8'));
        raw.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(name);
      }
      raw.exec(`
        INSERT INTO projects (slug, name, billing_mode, flat_fee_cents)
          VALUES ('flat', 'Flat', 'flat', 50000), ('voided', 'Voided', 'flat', 30000), ('hourly', 'Hourly', 'hourly', NULL);
        INSERT INTO clients (name) VALUES ('Old Client');
        -- 1: Flat's fee, issued, with an expense alongside it.
        INSERT INTO invoices (project_id, client_id, number, number_year, number_sequence, status, issue_date, billing_mode, subtotal_cents, total_cents)
          VALUES (1, 1, '2026-001', 2026, 1, 'issued', '2026-03-01', 'flat', 51000, 51000);
        INSERT INTO invoice_lines (invoice_id, kind, description, minutes, rate_cents, amount_cents, sort_order)
          VALUES (1, 'task', 'Flat — project fee', NULL, NULL, 50000, 0), (1, 'expense', 'Printing', NULL, NULL, 1000, 1);
        -- 2: a later expenses-only flat invoice on the same quest.
        INSERT INTO invoices (project_id, client_id, status, billing_mode, subtotal_cents, total_cents) VALUES (1, 1, 'draft', 'flat', 500, 500);
        INSERT INTO invoice_lines (invoice_id, kind, description, minutes, rate_cents, amount_cents, sort_order)
          VALUES (2, 'expense', 'More printing', NULL, NULL, 500, 0);
        -- 3: Voided's fee, on an invoice since voided.
        INSERT INTO invoices (project_id, client_id, number, number_year, number_sequence, status, issue_date, billing_mode, subtotal_cents, total_cents)
          VALUES (2, 1, '2026-002', 2026, 2, 'void', '2026-03-02', 'flat', 30000, 30000);
        INSERT INTO invoice_lines (invoice_id, kind, description, minutes, rate_cents, amount_cents, sort_order)
          VALUES (3, 'task', 'Voided — project fee', NULL, NULL, 30000, 0);
        -- 4: an hourly invoice.
        INSERT INTO invoices (project_id, client_id, status, billing_mode, subtotal_cents, total_cents) VALUES (3, 1, 'draft', 'hourly', 6000, 6000);
        INSERT INTO invoice_lines (invoice_id, kind, description, minutes, rate_cents, amount_cents, sort_order)
          VALUES (4, 'task', 'Work', 60, 6000, 6000, 0);
      `);
      raw.close();

      const db = openDb(file);
      try {
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
        assert.deepEqual(
          db.prepare('SELECT description, fee_project_id FROM invoice_lines ORDER BY id').all().map((r) => ({ ...r })),
          [
            { description: 'Flat — project fee', fee_project_id: 1 },
            { description: 'Printing', fee_project_id: null },
            { description: 'More printing', fee_project_id: null },
            { description: 'Voided — project fee', fee_project_id: 2 },
            { description: 'Work', fee_project_id: null },
          ]
        );
        assert.equal(invoices.flatFeeConsumed(db, 1), true, 'billed before the migration, still billed after it');
        assert.equal(invoices.flatFeeConsumed(db, 2), false, 'its only fee invoice is void');
        assert.equal(invoices.flatFeeConsumed(db, 3), false);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })
);

test(
  'migration 015 upgrades an existing database: every invoice gets its join row and nothing it was billed from is lost',
  withBusinessConfig(() => {
    const { DatabaseSync } = require('node:sqlite');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnbase-upgrade-015-'));
    try {
      const file = path.join(dir, 'before.db');

      // The database as it stands before this migration: everything that predates 015.
      const raw = new DatabaseSync(file);
      raw.exec('PRAGMA foreign_keys = ON');
      raw.exec('CREATE TABLE schema_migrations (version TEXT NOT NULL PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)');
      const schemaDir = path.join(__dirname, '..', 'schema');
      for (const name of fs.readdirSync(schemaDir).filter((n) => n.endsWith('.sql')).sort()) {
        if (name >= '015') break;
        raw.exec(fs.readFileSync(path.join(schemaDir, name), 'utf8'));
        raw.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(name);
      }
      raw.exec(`
        INSERT INTO projects (slug, name) VALUES ('legacy', 'Legacy'), ('second', 'Second');
        INSERT INTO clients (name) VALUES ('Old Client');
        INSERT INTO tasks (project_id, title, status) VALUES (1, 'Old task', 'done');
        INSERT INTO invoices (project_id, client_id, number, number_year, number_sequence, status, issue_date, subtotal_cents, total_cents)
          VALUES (1, 1, '2026-001', 2026, 1, 'issued', '2026-03-01', 6000, 6000);
        INSERT INTO invoice_lines (invoice_id, kind, description, minutes, rate_cents, amount_cents, sort_order)
          VALUES (1, 'task', 'Old task', 60, 6000, 6000, 0);
        INSERT INTO time_entries (task_id, minutes, invoice_id) VALUES (1, 60, 1);
        INSERT INTO invoices (project_id, client_id, status) VALUES (2, 1, 'draft');
        INSERT INTO invoices (project_id, client_id, status, source, external_number, issue_date, total_cents)
          VALUES (1, 1, 'issued', 'uploaded', 'EXT-9', '2026-02-01', 100);
      `);
      raw.close();

      const db = openDb(file);
      try {
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

        // Every invoice — issued, draft and uploaded — now has exactly its one join row.
        assert.equal(count(db, 'SELECT COUNT(*) AS n FROM invoices'), 3);
        assert.equal(count(db, 'SELECT COUNT(*) AS n FROM invoice_projects'), 3);
        assert.equal(
          count(db, 'SELECT COUNT(*) AS n FROM invoices i JOIN invoice_projects ip ON ip.invoice_id = i.id AND ip.project_id = i.project_id'),
          3
        );
        assert.equal(count(db, "SELECT COUNT(*) AS n FROM invoices WHERE scope = 'quest'"), 3);

        // The thing a table rebuild would have destroyed: lines and stamps are all still there.
        assert.equal(count(db, 'SELECT COUNT(*) AS n FROM invoice_lines WHERE invoice_id = 1 AND level = 0'), 1);
        assert.equal(count(db, 'SELECT COUNT(*) AS n FROM time_entries WHERE invoice_id = 1'), 1);

        assert.deepEqual(invoices.listInvoices(db, { projectId: 2 }).map((i) => i.id), [2]);
        assert.deepEqual(invoices.listInvoices(db, { projectId: 1 }).map((i) => i.id).sort(), [1, 3]);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })
);
