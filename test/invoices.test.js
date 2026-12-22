'use strict';

// Concurrent-safety of issueInvoice's number allocation (BEGIN IMMEDIATE
// racing across two real processes on the same file) was verified directly
// against that mechanism while designing this module — 200 allocations
// across two real child processes, zero duplicates, perfectly gapless. See
// HOW-IT-WORKS.md. issueInvoice uses that exact pattern, so what's tested
// here is the sequence/numbering *logic* itself, not re-proving the
// primitive.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { testDb, withBusinessConfig } = require('./fixtures');
const quests = require('../src/core/quests');
const tasks = require('../src/core/tasks');
const clients = require('../src/core/clients');
const expenses = require('../src/core/expenses');
const invoices = require('../src/core/invoices');
const { renderInvoiceHtml } = require('../src/render/invoice.html');
const { ValidationError, NotFoundError } = require('../src/core/errors');

function setupBillableQuest(db, { rateCents = 10000 } = {}) {
  let quest = quests.createQuest(db, { name: 'Invoice Quest', defaultRateCents: rateCents });
  const client = clients.createClient(db, { name: 'Acme Corp', contactName: 'Bob Smith', email: 'bob@acme.test' });
  quest = quests.linkQuestClient(db, quest.id, client.id);
  return { quest, client };
}

function logHours(db, projectId, title, hours) {
  const task = tasks.createTask(db, { projectId, title });
  tasks.completeTask(db, task.id, { hours });
  return task;
}

test(
  'createDraftInvoice: refuses with no client, nothing to bill, or a done-but-untimed task',
  withBusinessConfig(() => {
    const db = testDb();
    let quest = quests.createQuest(db, { name: 'No Client Yet' });
    assert.throws(() => invoices.createDraftInvoice(db, quest, {}), ValidationError);

    const client = clients.createClient(db, { name: 'Acme' });
    quest = quests.linkQuestClient(db, quest.id, client.id);
    assert.throws(() => invoices.createDraftInvoice(db, quest, {}), ValidationError);

    const task = tasks.createTask(db, { projectId: quest.id, title: 'Untimed' });
    tasks.completeTask(db, task.id, {});
    assert.throws(() => invoices.createDraftInvoice(db, quest, {}), ValidationError);
  })
);

test(
  "createDraftInvoice: a non-billable done-but-untimed task never trips the untimed-task refusal gate",
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db, { rateCents: 6000 });
    const freebie = tasks.createTask(db, { projectId: quest.id, title: 'Freebie', billable: false });
    tasks.completeTask(db, freebie.id, {}); // done, no time, non-billable

    // Nothing billable exists yet, so this still refuses — but for "nothing
    // to invoice," never "these completed tasks have no time logged."
    assert.throws(() => invoices.createDraftInvoice(db, quest, {}), /nothing to invoice/);

    logHours(db, quest.id, 'Real work', 1);
    const draft = invoices.createDraftInvoice(db, quest, {});
    assert.deepEqual(invoices.getInvoiceLines(db, draft.id).map((l) => l.description), ['Real work']);
  })
);

test(
  'createDraftInvoice: bills rolled-up minutes x rate, one line per top-level task',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db, { rateCents: 6000 }); // $60/hr
    const parent = tasks.createTask(db, { projectId: quest.id, title: 'Parent' });
    const child = tasks.createTask(db, { projectId: quest.id, parentId: parent.id, title: 'Child' });
    tasks.completeTask(db, child.id, { hours: 2 }); // rolls up into Parent's line, not its own
    logHours(db, quest.id, 'Sibling task', 1);

    const draft = invoices.createDraftInvoice(db, quest, {});
    const lines = invoices.getInvoiceLines(db, draft.id);
    assert.deepEqual(
      lines.map((l) => [l.description, l.minutes, l.amountCents]).sort(),
      [
        ['Parent', 120, 12000],
        ['Sibling task', 60, 6000],
      ].sort()
    );
    assert.equal(draft.subtotalCents, 18000);
    assert.equal(draft.status, 'draft');
    assert.equal(draft.number, null);
  })
);

test(
  'createDraftInvoice: a completed parent task with zero own time but timed, completed subtasks still invoices',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db, { rateCents: 6000 }); // $60/hr
    const parent = tasks.createTask(db, { projectId: quest.id, title: 'Parent' });
    const child = tasks.createTask(db, { projectId: quest.id, parentId: parent.id, title: 'Child' });
    tasks.completeTask(db, child.id, { minutes: 45 });
    // The regression case: the PARENT is also marked done, with no time of
    // its own — real work happened, tracked entirely at the subtask level,
    // which is completely normal. listUntimedTasks used to check
    // ownMinutes rather than the rolled-up totalMinutes, so this exact
    // shape wrongly refused to generate ANY invoice for the whole quest,
    // even though the UI plainly showed 45m rolled up onto "Parent".
    tasks.completeTask(db, parent.id, {});

    const draft = invoices.createDraftInvoice(db, quest, {});
    const lines = invoices.getInvoiceLines(db, draft.id);
    assert.deepEqual(lines.map((l) => [l.description, l.minutes, l.amountCents]), [['Parent', 45, 4500]]);
    assert.equal(draft.subtotalCents, 4500);
  })
);

test(
  'createDraftInvoice: a done subtask with no time of its own no longer blocks, as long as its major task has time',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db, { rateCents: 6000 }); // $60/hr
    const major = tasks.createTask(db, { projectId: quest.id, title: 'Major' });
    const timedSub = tasks.createTask(db, { projectId: quest.id, parentId: major.id, title: 'Timed sub' });
    const untimedSub = tasks.createTask(db, { projectId: quest.id, parentId: major.id, title: 'Untimed sub' });
    tasks.completeTask(db, timedSub.id, { hours: 1 });
    tasks.completeTask(db, untimedSub.id, {}); // done, nothing logged — this used to block the whole quest
    tasks.completeTask(db, major.id, {});

    // An open major task whose only subtask is done-and-untimed: nothing
    // billable under it yet, and not a gap either — it simply has no line.
    const openMajor = tasks.createTask(db, { projectId: quest.id, title: 'Still open' });
    const openMajorSub = tasks.createTask(db, { projectId: quest.id, parentId: openMajor.id, title: 'Quiet sub' });
    tasks.completeTask(db, openMajorSub.id, {});

    const draft = invoices.createDraftInvoice(db, quest, {});
    assert.deepEqual(
      invoices.getInvoiceLines(db, draft.id).map((l) => [l.description, l.minutes, l.amountCents]),
      [['Major', 60, 6000]]
    );
  })
);

test(
  'createDraftInvoice: a done major task with no time still blocks, and the refusal names only major tasks',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db, { rateCents: 6000 });
    const bare = tasks.createTask(db, { projectId: quest.id, title: 'Bare major' });
    tasks.completeTask(db, bare.id, {}); // a major task with nothing logged anywhere under it

    // Also present, and NOT what should be named: a timed major task with a
    // done-but-untimed subtask beneath it.
    const timed = logHours(db, quest.id, 'Timed major', 1);
    const quietSub = tasks.createTask(db, { projectId: quest.id, parentId: timed.id, title: 'Quiet sub' });
    tasks.completeTask(db, quietSub.id, {});

    assert.throws(
      () => invoices.createDraftInvoice(db, quest, {}),
      (err) => {
        assert.ok(err instanceof ValidationError);
        assert.match(err.message, /completed major tasks have no time logged/);
        assert.match(err.message, /"Bare major"/);
        assert.doesNotMatch(err.message, /Quiet sub/);
        return true;
      }
    );

    // Logging time on the major task is all it takes to unblock it.
    tasks.setUnbilledTime(db, bare.id, { hours: 2 });
    const draft = invoices.createDraftInvoice(db, quest, {});
    assert.deepEqual(
      invoices.getInvoiceLines(db, draft.id).map((l) => [l.description, l.minutes]).sort(),
      [
        ['Bare major', 120],
        ['Timed major', 60],
      ]
    );
  })
);

test(
  'createDraftInvoice: refuses a $0 hourly rate once there is real billable time to charge for it',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db, { rateCents: 0 }); // never priced
    logHours(db, quest.id, 'Real work', 2);

    assert.throws(() => invoices.createDraftInvoice(db, quest, {}), /no hourly rate set/);

    // A per-task rate override still works even when the quest's own
    // default is $0 — the guard is specifically about the *effective*
    // rate for a line, not the quest's stored default in isolation.
    const task = tasks.createTask(db, { projectId: quest.id, title: 'Overridden' });
    tasks.completeTask(db, task.id, { hours: 1 });
    assert.throws(
      () => invoices.createDraftInvoice(db, quest, { rateOverridesByTaskId: { [task.id]: 0 } }),
      /no hourly rate set/
    );
  })
);

test(
  'createDraftInvoice / createUploadedInvoice: both refuse a quest with invoicing turned off',
  withBusinessConfig(() => {
    const db = testDb();
    let { quest } = setupBillableQuest(db, { rateCents: 6000 });
    // Real client, real rate, real billable time — proving it's the flag
    // refusing, not one of the other preconditions.
    logHours(db, quest.id, 'Real work', 2);
    quest = quests.setQuestFeatures(db, quest.id, { invoiceable: false });

    assert.throws(() => invoices.createDraftInvoice(db, quest, {}), /invoicing turned off/);
    assert.throws(
      () =>
        invoices.createUploadedInvoice(db, quest, {
          file: { data: Buffer.from('x'), originalFilename: 'x.pdf' },
          externalNumber: 'ACME-1',
          issueDate: '2026-01-01',
          totalCents: 1000,
        }),
      /invoicing turned off/
    );
  })
);

test(
  'createDraftInvoice: a non-billable top-level task produces no line at all',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db, { rateCents: 6000 });
    const freebie = tasks.createTask(db, { projectId: quest.id, title: 'Freebie', billable: false });
    tasks.completeTask(db, freebie.id, { hours: 2 });
    logHours(db, quest.id, 'Real work', 1);

    const draft = invoices.createDraftInvoice(db, quest, {});
    const lines = invoices.getInvoiceLines(db, draft.id);
    assert.deepEqual(lines.map((l) => l.description), ['Real work']);
    assert.equal(draft.subtotalCents, 6000); // just the 1h — the 2h freebie never bills

    // The non-billable task's time is genuinely untouched — not silently
    // swallowed into an invoice that never actually billed it.
    const tree = tasks.getTaskTree(db, quest.id);
    const freebieNode = tree.find((n) => n.id === freebie.id);
    assert.equal(freebieNode.uninvoicedOwnMinutes, 120);
  })
);

test(
  'createDraftInvoice: a non-billable subtask is excluded from its billable parent\'s line, and stays uninvoiced',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db, { rateCents: 6000 }); // $60/hr
    const parent = tasks.createTask(db, { projectId: quest.id, title: 'Parent' });
    const billableChild = tasks.createTask(db, { projectId: quest.id, parentId: parent.id, title: 'Billable child' });
    const nonBillableChild = tasks.createTask(db, {
      projectId: quest.id,
      parentId: parent.id,
      title: 'Non-billable child',
      billable: false,
    });
    tasks.completeTask(db, billableChild.id, { hours: 1 });
    tasks.completeTask(db, nonBillableChild.id, { hours: 3 });

    const draft = invoices.createDraftInvoice(db, quest, {});
    const lines = invoices.getInvoiceLines(db, draft.id);
    // One line, named after the top-level task, but for only the billable
    // child's hour — the non-billable child's 3h never counts, no matter
    // that its parent (and sibling) are billable.
    assert.deepEqual(lines.map((l) => [l.description, l.minutes, l.amountCents]), [['Parent', 60, 6000]]);

    // This is the case that actually catches a missed taskIdsInSubtree
    // filter: the non-billable child's time entry must still show
    // invoice_id IS NULL afterward, not silently marked consumed by an
    // invoice that never billed it.
    const row = db.prepare('SELECT invoice_id FROM time_entries WHERE task_id = ?').get(nonBillableChild.id);
    assert.equal(row.invoice_id, null);
  })
);

test(
  "createDraftInvoice: doesn't re-bill time an earlier invoice already covered",
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db, { rateCents: 10000 }); // $100/hr
    const task = logHours(db, quest.id, 'Design homepage', 3);

    const draft1 = invoices.createDraftInvoice(db, quest, {});
    assert.equal(invoices.getInvoiceLines(db, draft1.id)[0].minutes, 180);
    invoices.issueInvoice(db, draft1.id, { issueDate: '2026-06-01' });

    // Nothing new logged — the 3h from before is already invoiced.
    assert.throws(() => invoices.createDraftInvoice(db, quest, {}), ValidationError);

    tasks.reopenTask(db, task.id);
    tasks.completeTask(db, task.id, { hours: 1 }); // +1h, a second time entry on the same task

    const draft2 = invoices.createDraftInvoice(db, quest, {});
    const lines2 = invoices.getInvoiceLines(db, draft2.id);
    assert.equal(lines2.length, 1);
    assert.equal(lines2[0].minutes, 60); // exactly the new hour, not 180+60
    assert.equal(lines2[0].amountCents, 10000);
  })
);

test(
  'createDraftInvoice: expense billable/taxable flags carry onto the line; non-billable is excluded',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db);
    logHours(db, quest.id, 'Work', 1);
    expenses.logExpense(db, quest.id, { description: 'Taxable expense', amountCents: 1000, taxable: true });
    expenses.logExpense(db, quest.id, { description: 'Non-taxable expense', amountCents: 2000, taxable: false });
    expenses.logExpense(db, quest.id, { description: 'Not billable', amountCents: 5000, billable: false });

    const draft = invoices.createDraftInvoice(db, quest, { chargeGst: true });
    const expenseLines = invoices.getInvoiceLines(db, draft.id).filter((l) => l.kind === 'expense');
    assert.deepEqual(
      expenseLines.map((l) => l.description).sort(),
      ['Non-taxable expense', 'Taxable expense']
    );

    const uninvoiced = expenses.listExpenses(db, quest.id, { uninvoicedOnly: true });
    assert.deepEqual(uninvoiced.map((e) => e.description), ['Not billable']);
  })
);

test(
  'tax math: GST/PST on/off combinations, taxable flag respected',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db, { rateCents: 10000 });
    logHours(db, quest.id, 'Work', 1); // $100, taxable

    const neither = invoices.createDraftInvoice(db, quest, { chargeGst: false, chargePst: false });
    assert.equal(neither.gstCents, 0);
    assert.equal(neither.pstCents, 0);
    assert.equal(neither.totalCents, 10000);
    invoices.deleteInvoice(db, neither.id);

    const gstOnly = invoices.createDraftInvoice(db, quest, { chargeGst: true, chargePst: false });
    assert.equal(gstOnly.gstCents, 500); // 5% of 10000
    assert.equal(gstOnly.pstCents, 0);
    assert.equal(gstOnly.totalCents, 10500);
    invoices.deleteInvoice(db, gstOnly.id);

    const both = invoices.createDraftInvoice(db, quest, { chargeGst: true, chargePst: true });
    assert.equal(both.gstCents, 500);
    assert.equal(both.pstCents, 700); // 7% of 10000
    assert.equal(both.totalCents, 11200);
  })
);

test(
  'deleteInvoice: only a draft, frees expenses and time back to uninvoiced, 404s on a missing id',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db);
    const task = logHours(db, quest.id, 'Work', 1);
    const expense = expenses.logExpense(db, quest.id, { description: 'Thing', amountCents: 500 });

    const draft = invoices.createDraftInvoice(db, quest, {});
    assert.equal(expenses.getExpense(db, expense.id).invoiceId, draft.id);

    invoices.deleteInvoice(db, draft.id);
    assert.equal(invoices.getInvoice(db, draft.id), null);
    assert.equal(expenses.getExpense(db, expense.id).invoiceId, null);

    // Freed time is billable again — a fresh draft covers the same hour.
    const draft2 = invoices.createDraftInvoice(db, quest, {});
    assert.equal(invoices.getInvoiceLines(db, draft2.id)[0].minutes, 60);

    invoices.issueInvoice(db, draft2.id, { issueDate: '2026-06-01' });
    assert.throws(() => invoices.deleteInvoice(db, draft2.id), ValidationError);
    assert.throws(() => invoices.deleteInvoice(db, 999), NotFoundError);
  })
);

test(
  'issueInvoice: numbers sequentially with one counter that never resets, computes a due date from paymentTermsDays',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db);
    logHours(db, quest.id, 'A', 1);
    const draftA = invoices.createDraftInvoice(db, quest, {});
    const issuedA = invoices.issueInvoice(db, draftA.id, { issueDate: '2026-03-01' });
    assert.equal(issuedA.number, '0001');
    assert.equal(issuedA.dueDate, '2026-03-16'); // +15 days

    logHours(db, quest.id, 'B', 1);
    const draftB = invoices.createDraftInvoice(db, quest, {});
    const issuedB = invoices.issueInvoice(db, draftB.id, { issueDate: '2026-03-05' });
    assert.equal(issuedB.number, '0002');

    // A new year does NOT restart the counter — the number has no year in it.
    logHours(db, quest.id, 'C', 1);
    const draftC = invoices.createDraftInvoice(db, quest, {});
    const issuedC = invoices.issueInvoice(db, draftC.id, { issueDate: '2027-01-10' });
    assert.equal(issuedC.number, '0003');
  })
);

test(
  'issueInvoice: refuses on a non-draft; getRenderData is live for a draft, frozen once issued',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db);
    const task = logHours(db, quest.id, 'Original title', 2);
    const draft = invoices.createDraftInvoice(db, quest, {});

    const draftView = invoices.getRenderData(db, draft.id);
    assert.equal(draftView.isDraft, true);

    const issued = invoices.issueInvoice(db, draft.id, { issueDate: '2026-06-15' });
    assert.throws(() => invoices.issueInvoice(db, issued.id, {}), ValidationError);

    // IMMUTABILITY: rename the task and add a huge new one after issuing.
    tasks.updateTask(db, task.id, { title: 'RENAMED — should not appear' });
    const sneaky = tasks.createTask(db, { projectId: quest.id, title: 'Sneaky' });
    tasks.completeTask(db, sneaky.id, { hours: 1000 });

    const frozen = invoices.getRenderData(db, issued.id);
    assert.equal(frozen.isDraft, false);
    assert.deepEqual(frozen.lines.map((l) => l.description), ['Original title']);
    assert.equal(frozen.totalCents, issued.totalCents);
  })
);

test(
  'renderInvoiceHtml: "Services Rendered for" shows the escaped quest name on a draft and once issued, but not on a snapshot frozen before it existed',
  withBusinessConfig(() => {
    const db = testDb();
    let quest = quests.createQuest(db, { name: 'Alpha <b>&</b> Co', defaultRateCents: 10000 });
    const client = clients.createClient(db, { name: 'Acme' });
    quest = quests.linkQuestClient(db, quest.id, client.id);
    logHours(db, quest.id, 'Work', 1);
    const draft = invoices.createDraftInvoice(db, quest, {});

    const draftHtml = renderInvoiceHtml(invoices.getRenderData(db, draft.id));
    assert.match(draftHtml, /Services Rendered for:<\/span> <strong>Alpha &lt;b&gt;&amp;&lt;\/b&gt; Co<\/strong>/);
    assert.doesNotMatch(draftHtml, /<b>&<\/b>/, 'a quest name must never reach the document unescaped');

    const issued = invoices.issueInvoice(db, draft.id, { issueDate: '2026-06-15' });
    assert.match(renderInvoiceHtml(invoices.getRenderData(db, issued.id)), /<section class="doc-services">/);

    // An invoice issued before this header existed has only the older single
    // quest: { name } in its frozen snapshot. Strip `quests` to simulate one:
    // it has to keep rendering exactly as it was sent, header-free. (Asserts
    // on the element, not the phrase — the phrase also appears in a CSS
    // comment in the document's inlined stylesheet.)
    db.prepare("UPDATE invoices SET snapshot_json = json_remove(snapshot_json, '$.quests') WHERE id = ?").run(issued.id);
    const oldHtml = renderInvoiceHtml(invoices.getRenderData(db, issued.id));
    assert.doesNotMatch(oldHtml, /<section class="doc-services">/);
    assert.match(oldHtml, /<section class="doc-billto">/, 'the rest of the old document still renders');
  })
);

test(
  'renderInvoiceHtml: both tables carry doc-lines, and an indented itemization row never prints a rate or an amount',
  () => {
    const base = {
      business: { fullName: 'Jane Doe', jobTitle: 'Contractor', address: '1 Main St', paymentInstructions: 'Pay up.' },
      client: { name: 'Acme' },
      number: null,
      issueDate: null,
      dueDate: null,
      isDraft: true,
      quests: [{ name: 'Alpha' }],
      subtotalCents: 6000,
      gstCents: 0,
      pstCents: 0,
      totalCents: 6000,
      chargeGst: false,
      chargePst: false,
    };
    const hourly = renderInvoiceHtml({
      ...base,
      billingMode: 'hourly',
      lines: [
        { kind: 'task', description: 'Alpha', minutes: 60, rateCents: 6000, amountCents: 6000, level: 0 },
        { kind: 'task', description: 'Design pass', minutes: 40, rateCents: null, amountCents: 0, level: 1 },
        // A line frozen before `level` existed has none at all.
        { kind: 'task', description: 'Legacy line', minutes: 30, rateCents: 6000, amountCents: 3000 },
      ],
    });
    assert.match(hourly, /<table class="doc-lines">/);
    const subRow = hourly.match(/<tr class="doc-line--sub">[\s\S]*?<\/tr>/)[0];
    assert.match(subRow, /Design pass/);
    assert.doesNotMatch(subRow, /\$/, 'an itemization row must not show a rate or amount');
    assert.doesNotMatch(hourly.match(/<tr>\s*<td>Legacy line[\s\S]*?<\/tr>/)[0], /doc-line--sub/);

    const flat = renderInvoiceHtml({
      ...base,
      billingMode: 'flat',
      lines: [{ kind: 'task', description: 'Alpha — project fee', minutes: null, rateCents: null, amountCents: 6000 }],
    });
    assert.match(flat, /<table class="doc-lines">/);
  }
);

test('renderInvoiceHtml: the totals and payment instructions are one block after the table, for hourly and flat alike', () => {
  const base = {
    business: { fullName: 'Jane Doe', jobTitle: 'Contractor', address: '1 Main St', paymentInstructions: 'Pay up.' },
    client: { name: 'Acme' },
    number: '0001',
    issueDate: '2026-06-15',
    dueDate: '2026-06-30',
    isDraft: false,
    quests: [{ name: 'Alpha' }],
    subtotalCents: 10000,
    gstCents: 500,
    pstCents: 0,
    totalCents: 10500,
    chargeGst: true,
    chargePst: false,
    gstRatePercent: 5,
    pstRatePercent: 7,
  };
  const lines = [{ kind: 'task', description: 'Work', minutes: 60, rateCents: 10000, amountCents: 10000, level: 0 }];

  for (const billingMode of ['hourly', 'flat']) {
    const html = renderInvoiceHtml({ ...base, billingMode, lines });
    const body = html.slice(html.indexOf('<body>')); // not the stylesheet, whose comments mention tfoot
    assert.doesNotMatch(body, /<tfoot/, `${billingMode}: totals are no longer table-footer rows`);

    // One block, holding the totals AND the payment instructions — so the print rule that keeps it whole keeps both.
    const end = body.match(/<div class="doc-end">[\s\S]*?<footer class="doc-footer">[\s\S]*?<\/footer>\s*<\/div>/);
    assert.ok(end, `${billingMode}: expected one .doc-end block ending in the payment footer`);
    for (const expected of ['Subtotal', '$100.00', 'GST (5%)', '$5.00', 'Total', '$105.00', 'Pay up.']) {
      assert.ok(end[0].includes(expected), `${billingMode}: the end block should contain ${expected}`);
    }
    assert.doesNotMatch(end[0], /PST/, `${billingMode}: PST was not charged, so it has no line`);
    assert.ok(body.indexOf('</table>') < body.indexOf('<div class="doc-end">'), `${billingMode}: the block follows the table`);
  }
});

test(
  'markPaid / voidInvoice: only from the right status',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db);
    logHours(db, quest.id, 'Work', 1);
    const draft = invoices.createDraftInvoice(db, quest, {});

    assert.throws(() => invoices.markPaid(db, draft.id, {}), ValidationError); // still draft
    assert.throws(() => invoices.voidInvoice(db, draft.id), ValidationError);

    const issued = invoices.issueInvoice(db, draft.id, { issueDate: '2026-06-01' });
    const voided = invoices.voidInvoice(db, issued.id);
    assert.equal(voided.status, 'void');
    assert.throws(() => invoices.markPaid(db, voided.id, {}), ValidationError);
    assert.throws(() => invoices.voidInvoice(db, voided.id), ValidationError); // already void
  })
);

test(
  'revenueSummary: sums issued+paid subtotals (not tax) within the trailing window, ignores draft/void',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db, { rateCents: 500_00 }); // $500/hr for round numbers

    logHours(db, quest.id, 'Old work', 2); // $1000, outside the window
    const oldDraft = invoices.createDraftInvoice(db, quest, { chargeGst: true });
    invoices.issueInvoice(db, oldDraft.id, { issueDate: '2020-01-01' });

    logHours(db, quest.id, 'Recent work', 1); // $500, inside the window
    const recentDraft = invoices.createDraftInvoice(db, quest, { chargeGst: true });
    const recentIssued = invoices.issueInvoice(db, recentDraft.id, { issueDate: '2026-06-01' });
    invoices.markPaid(db, recentIssued.id, { paidDate: '2026-06-10' });

    logHours(db, quest.id, 'Voided work', 1);
    const voidedDraft = invoices.createDraftInvoice(db, quest, {});
    const voidedIssued = invoices.issueInvoice(db, voidedDraft.id, { issueDate: '2026-06-05' });
    invoices.voidInvoice(db, voidedIssued.id);

    // Deliberately the opposite of tax.paidInvoiceTotals()'s T2125 gross
    // revenue figure: this threshold check must count real external
    // income too, inside the window, or it could tell the user they're
    // safely under the small-supplier threshold when they're not.
    invoices.createUploadedInvoice(db, quest, {
      file: { data: Buffer.from('x'), originalFilename: 'x.pdf' },
      externalNumber: 'EXT-1',
      issueDate: '2026-06-20',
      subtotalCents: 20000,
    });

    const summary = invoices.revenueSummary(db, { asOfDate: '2026-07-01' });
    assert.equal(summary.totalCents, 70000); // the $500 paid invoice + the $200 uploaded one — no GST, no old, no void
    assert.equal(summary.thresholdCents, 3_000_000);
    assert.equal(summary.overThreshold, false);
  })
);

test(
  "setUnbilledTime: never touches a task's already-invoiced time entries, whichever direction it's set",
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db, { rateCents: 10000 }); // $100/hr
    const task = logHours(db, quest.id, 'Work', 2); // 2h, about to be invoiced

    const draft = invoices.createDraftInvoice(db, quest, {});
    invoices.issueInvoice(db, draft.id, { issueDate: '2026-06-01' });

    // The 2h is now locked in an issued invoice. Setting unbilled time to
    // anything — including 0 — must leave that 2h alone; only a fresh,
    // separate, uninvoiced entry can appear or disappear alongside it.
    tasks.setUnbilledTime(db, task.id, { hours: 1 });
    let [node] = tasks.getTaskTree(db, quest.id);
    assert.equal(node.totalMinutes, 180, 'the invoiced 120m is still there, plus the new 60m');
    assert.equal(node.uninvoicedMinutes, 60);

    tasks.setUnbilledTime(db, task.id, {}); // set unbilled back to 0
    [node] = tasks.getTaskTree(db, quest.id);
    assert.equal(node.totalMinutes, 120, 'only the invoiced 120m remains — the invoice itself is untouched');
    assert.equal(node.uninvoicedMinutes, 0);

    // The issued invoice's own frozen figures never moved.
    const issued = invoices.getInvoice(db, draft.id);
    assert.equal(issued.totalCents, 20000);
  })
);

test(
  'computeFlatDraftLines: refuses a flat-mode quest with no fee set (belt-and-braces against a hand-edited DB)',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Acme' });
    let quest = quests.createQuest(db, { name: 'No Fee Yet' });
    quest = quests.linkQuestClient(db, quest.id, client.id);
    // setQuestBilling would already refuse mode:'flat' with no fee — this
    // bypasses it to reach a state the public API can't otherwise produce.
    db.prepare("UPDATE projects SET billing_mode = 'flat' WHERE id = ?").run(quest.id);
    quest = quests.getQuestById(db, quest.id);

    assert.throws(() => invoices.createDraftInvoice(db, quest, {}), /has no fee set/);
  })
);

test(
  'createDraftInvoice (flat): a single project-fee line covers the whole quest; a non-billable subtask stays unstamped',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Acme' });
    let quest = quests.createQuest(db, { name: 'Flat Quest', billingMode: 'flat', flatFeeCents: 500000 });
    quest = quests.linkQuestClient(db, quest.id, client.id);

    const parent = tasks.createTask(db, { projectId: quest.id, title: 'Build the thing' });
    const billableChild = tasks.createTask(db, { projectId: quest.id, parentId: parent.id, title: 'Billable part' });
    const freeChild = tasks.createTask(db, {
      projectId: quest.id,
      parentId: parent.id,
      title: 'Freebie part',
      billable: false,
    });
    tasks.completeTask(db, billableChild.id, { hours: 3 });
    tasks.completeTask(db, freeChild.id, { hours: 2 }); // logged time, but non-billable

    const draft = invoices.createDraftInvoice(db, quest, {});
    const lines = invoices.getInvoiceLines(db, draft.id);
    assert.equal(lines.length, 1, 'no per-task time itemization under a flat fee — just the one fee line');

    const [fee] = lines;
    assert.equal(fee.description, 'Flat Quest — project fee');
    assert.equal(fee.minutes, null);
    assert.equal(fee.rateCents, null);
    assert.equal(fee.amountCents, 500000);

    // Same taskIdsInSubtree filter the hourly path uses — a non-billable
    // descendant's time entries must stay unstamped even though the fee
    // line "covers" the whole quest.
    const billableEntry = db.prepare('SELECT invoice_id FROM time_entries WHERE task_id = ?').get(billableChild.id);
    const freeEntry = db.prepare('SELECT invoice_id FROM time_entries WHERE task_id = ?').get(freeChild.id);
    assert.equal(billableEntry.invoice_id, draft.id);
    assert.equal(freeEntry.invoice_id, null);
  })
);

test(
  'createDraftInvoice (flat): needs no time logged — no tasks at all, or a done major task never timed, both bill the fee',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Acme' });
    for (const withTask of [false, true]) {
      let quest = quests.createQuest(db, {
        name: withTask ? 'Untimed Task' : 'No Tasks',
        billingMode: 'flat',
        flatFeeCents: 80000,
      });
      quest = quests.linkQuestClient(db, quest.id, client.id);
      if (withTask) tasks.completeTask(db, tasks.createTask(db, { projectId: quest.id, title: 'Run it' }).id, {});

      const draft = invoices.createDraftInvoice(db, quest, {});
      assert.equal(draft.billingMode, 'flat');
      assert.equal(draft.subtotalCents, 80000);
      assert.equal(invoices.flatFeeConsumed(db, quest.id), true);
    }
  })
);

test(
  'flat fee lifecycle: history waits for issue, void frees the fee and the time, deleting a draft frees the fee, switching to hourly bills only what no issued invoice covers',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Acme' });
    let quest = quests.createQuest(db, { name: 'Lifecycle Quest', billingMode: 'flat', flatFeeCents: 500000 });
    quest = quests.linkQuestClient(db, quest.id, client.id);
    const task = tasks.createTask(db, { projectId: quest.id, title: 'Everything' });
    tasks.completeTask(db, task.id, { hours: 5 });

    assert.equal(invoices.flatFeeConsumed(db, quest.id), false);

    const draft1 = invoices.createDraftInvoice(db, quest, {});
    assert.equal(
      invoices.flatFeeConsumed(db, quest.id),
      true,
      'a draft counts as consumed too, so a second draft cannot double-bill the same fee while the first is undecided'
    );
    assert.throws(() => invoices.createDraftInvoice(db, quest, {}), /already been invoiced/);

    // Not yet issued — the done task must still be active, not historical
    // (the Chunk 8 rule: a draft alone never graduates it).
    let [node] = tasks.getTaskTree(db, quest.id);
    assert.equal(tasks.isTaskHistorical(node), false);

    const issued1 = invoices.issueInvoice(db, draft1.id, { issueDate: '2026-06-01' });
    [node] = tasks.getTaskTree(db, quest.id);
    assert.equal(tasks.isTaskHistorical(node), true, 'issuing is what actually graduates it to history');

    invoices.voidInvoice(db, issued1.id);
    assert.equal(
      invoices.flatFeeConsumed(db, quest.id),
      false,
      'voiding frees the fee back up — a stored boolean would get this wrong'
    );
    // ...and the time it had covered: the voided invoice no longer holds it,
    // so the task is active again rather than history.
    [node] = tasks.getTaskTree(db, quest.id);
    assert.equal(tasks.isTaskHistorical(node), false, 'a voided invoice releases its work, so the task is active again');

    const draft2 = invoices.createDraftInvoice(db, quest, {});
    const lines2 = invoices.getInvoiceLines(db, draft2.id);
    assert.equal(lines2.length, 1);
    assert.equal(lines2[0].amountCents, 500000, 'the same flat amount, billed again after the void');

    invoices.deleteInvoice(db, draft2.id);
    assert.equal(invoices.flatFeeConsumed(db, quest.id), false, 'deleting a draft frees it too, same as before it existed');

    // Issue the flat fee again. Now the 5h IS covered by a real, issued
    // invoice, so switching to hourly must find nothing of it left to bill —
    // an hourly draft can bill only time logged since.
    const issued2 = invoices.issueInvoice(db, invoices.createDraftInvoice(db, quest, {}).id, { issueDate: '2026-06-15' });
    assert.notEqual(issued2.number, issued1.number, 'the voided invoice keeps its number; the reissue gets a new one');
    quest = quests.setQuestBilling(db, quest.id, { billingMode: 'hourly', defaultRateCents: 8000 });
    assert.throws(() => invoices.createDraftInvoice(db, quest, {}), /nothing to invoice/);

    tasks.setUnbilledTime(db, task.id, { hours: 1 }); // genuinely new time, logged after the switch
    const hourlyDraft = invoices.createDraftInvoice(db, quest, {});
    const hourlyLines = invoices.getInvoiceLines(db, hourlyDraft.id);
    assert.equal(hourlyLines.length, 1);
    assert.equal(hourlyLines[0].minutes, 60, 'only the new hour — not the 5h already covered by the issued flat invoice');
    assert.equal(hourlyLines[0].amountCents, 8000);
  })
);

test(
  'createUploadedInvoice: validates client, file, external number, issue date, and amounts',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db);
    const noClientQuest = quests.createQuest(db, { name: 'No Client' });
    const validFile = { data: Buffer.from('pdf bytes'), originalFilename: 'invoice.pdf', mimeType: 'application/pdf' };

    assert.throws(
      () =>
        invoices.createUploadedInvoice(db, noClientQuest, {
          file: validFile,
          externalNumber: 'EXT-1',
          issueDate: '2026-06-01',
        }),
      /no client linked/
    );
    assert.throws(
      () => invoices.createUploadedInvoice(db, quest, { externalNumber: 'EXT-1', issueDate: '2026-06-01' }),
      /needs file data/
    );
    assert.throws(
      () => invoices.createUploadedInvoice(db, quest, { file: validFile, issueDate: '2026-06-01' }),
      /needs its own \(external\) invoice number/
    );
    assert.throws(
      () => invoices.createUploadedInvoice(db, quest, { file: validFile, externalNumber: 'EXT-1' }),
      /needs a valid issue date/
    );
    assert.throws(
      () =>
        invoices.createUploadedInvoice(db, quest, {
          file: validFile,
          externalNumber: 'EXT-1',
          issueDate: 'not-a-date',
        }),
      /needs a valid issue date/
    );
    assert.throws(
      () =>
        invoices.createUploadedInvoice(db, quest, {
          file: validFile,
          externalNumber: 'EXT-1',
          issueDate: '2026-06-01',
          subtotalCents: -100,
        }),
      /subtotalCents must be a non-negative integer/
    );
  })
);

test(
  'createUploadedInvoice: round-trips as issued/uploaded with no generated number, writes the file to disk',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db);

    const uploaded = invoices.createUploadedInvoice(db, quest, {
      file: { data: Buffer.from('pdf bytes'), originalFilename: 'invoice.pdf', mimeType: 'application/pdf' },
      externalNumber: 'ACME-0042',
      issueDate: '2026-06-01',
      subtotalCents: 10000,
      gstCents: 500,
    });

    assert.equal(uploaded.status, 'issued');
    assert.equal(uploaded.source, 'uploaded');
    assert.equal(uploaded.number, null);
    assert.equal(uploaded.externalNumber, 'ACME-0042');
    assert.equal(uploaded.totalCents, 10500, 'defaults to subtotal+gst+pst when totalCents is not given explicitly');
    assert.equal(uploaded.originalFilename, 'invoice.pdf');

    const absolutePath = invoices.resolveUploadedInvoiceFilePath(uploaded);
    assert.ok(fs.existsSync(absolutePath));
    assert.equal(fs.readFileSync(absolutePath, 'utf8'), 'pdf bytes');

    // A generated invoice has nothing to resolve a file for.
    assert.equal(invoices.resolveUploadedInvoiceFilePath({ source: 'generated', filePath: null }), null);
  })
);

test(
  'createUploadedInvoice: issueInvoice and getRenderData both refuse it; markPaid/voidInvoice/deleteInvoice do not',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db);
    const uploaded = invoices.createUploadedInvoice(db, quest, {
      file: { data: Buffer.from('x'), originalFilename: 'x.pdf' },
      externalNumber: 'EXT-1',
      issueDate: '2026-06-01',
      totalCents: 5000,
    });

    assert.throws(() => invoices.issueInvoice(db, uploaded.id, {}), /already issued/);
    assert.throws(() => invoices.getRenderData(db, uploaded.id), /no generated document to render/);

    // markPaid/voidInvoice need no source-aware branch at all — both only
    // ever check status, and an uploaded invoice is already 'issued'.
    const paid = invoices.markPaid(db, uploaded.id, { paidDate: '2026-06-15' });
    assert.equal(paid.status, 'paid');
    invoices.deleteInvoice(db, paid.id); // regardless of status: this one is 'paid', not 'draft'
    assert.equal(invoices.getInvoice(db, paid.id), null);

    const secondUpload = invoices.createUploadedInvoice(db, quest, {
      file: { data: Buffer.from('y'), originalFilename: 'y.pdf' },
      externalNumber: 'EXT-2',
      issueDate: '2026-06-01',
      totalCents: 1000,
    });
    const voided = invoices.voidInvoice(db, secondUpload.id);
    assert.equal(voided.status, 'void');
    invoices.deleteInvoice(db, voided.id); // also regardless of status: this one is 'void'
    assert.equal(invoices.getInvoice(db, voided.id), null);
  })
);
