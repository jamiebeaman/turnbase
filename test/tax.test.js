'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { testDb, withBusinessConfig } = require('./fixtures');
const quests = require('../src/core/quests');
const clients = require('../src/core/clients');
const tasks = require('../src/core/tasks');
const expenses = require('../src/core/expenses');
const invoices = require('../src/core/invoices');
const tax = require('../src/core/tax');

function setupBillableQuest(db, { rateCents = 10000 } = {}) {
  let quest = quests.createQuest(db, { name: 'Tax Quest', defaultRateCents: rateCents });
  const client = clients.createClient(db, { name: 'Acme Corp' });
  quest = quests.linkQuestClient(db, quest.id, client.id);
  return { quest, client };
}

function issueAndMaybePay(db, quest, { issueDate, paidDate, chargeGst = false, chargePst = false } = {}) {
  const draft = invoices.createDraftInvoice(db, quest, { chargeGst, chargePst });
  const issued = invoices.issueInvoice(db, draft.id, { issueDate });
  if (paidDate) return invoices.markPaid(db, issued.id, { paidDate });
  return issued;
}

test(
  'getWorksheetData: empty year has every category present at zero, not just absent',
  withBusinessConfig(() => {
    const db = testDb();
    const data = tax.getWorksheetData(db, { year: 2026 });
    assert.equal(data.year, 2026);
    assert.equal(data.grossRevenueCents, 0);
    assert.equal(data.totalExpensesCents, 0);
    assert.equal(data.netIncomeCents, 0);
    assert.equal(data.invoices.length, 0);
    assert.equal(data.expenseCategories.length, 20); // every T2125 category, always present
    assert.ok(data.expenseCategories.every((c) => c.totalCents === 0));
  })
);

test(
  'getWorksheetData: gross revenue counts only paid invoices, bucketed by paid_date not issue_date',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db, { rateCents: 10000 });

    const task1 = tasks.createTask(db, { projectId: quest.id, title: 'A' });
    tasks.completeTask(db, task1.id, { hours: 1 }); // $100
    issueAndMaybePay(db, quest, { issueDate: '2026-03-01', paidDate: '2026-03-15' }); // paid IN 2026

    const task2 = tasks.createTask(db, { projectId: quest.id, title: 'B' });
    tasks.completeTask(db, task2.id, { hours: 2 }); // $200
    issueAndMaybePay(db, quest, { issueDate: '2026-12-20' }); // issued in 2026, never paid — excluded

    const task3 = tasks.createTask(db, { projectId: quest.id, title: 'C' });
    tasks.completeTask(db, task3.id, { hours: 3 }); // $300
    issueAndMaybePay(db, quest, { issueDate: '2026-12-28', paidDate: '2027-01-10' }); // issued 2026, paid 2027

    const data2026 = tax.getWorksheetData(db, { year: 2026 });
    assert.equal(data2026.grossRevenueCents, 10000); // only the $100 invoice paid within 2026

    const data2027 = tax.getWorksheetData(db, { year: 2027 });
    assert.equal(data2027.grossRevenueCents, 30000); // the $300 invoice, paid in 2027

    // The register lists every issued invoice by issue_date's year, paid or not.
    assert.equal(data2026.invoices.length, 3);
    assert.equal(data2027.invoices.length, 0);
  })
);

test(
  'getWorksheetData: GST/PST collected uses the same cash-basis window as gross revenue',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db, { rateCents: 10000 });
    const task = tasks.createTask(db, { projectId: quest.id, title: 'A' });
    tasks.completeTask(db, task.id, { hours: 1 }); // $100
    issueAndMaybePay(db, quest, { issueDate: '2026-03-01', paidDate: '2026-03-15', chargeGst: true, chargePst: true });

    const data = tax.getWorksheetData(db, { year: 2026 });
    assert.equal(data.gstCollectedCents, 500); // 5% of 10000
    assert.equal(data.pstCollectedCents, 700); // 7% of 10000
  })
);

test(
  'getWorksheetData: expenses group by category, bucket separately from uncategorized, fall back to created_at when incurred_on is missing',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db);

    expenses.logExpense(db, quest.id, {
      description: 'Domain',
      amountCents: 2000,
      incurredOn: '2026-05-01',
      taxCategory: 'office_expenses',
    });
    expenses.logExpense(db, quest.id, {
      description: 'More office stuff',
      amountCents: 1000,
      incurredOn: '2026-06-01',
      taxCategory: 'office_expenses',
    });
    expenses.logExpense(db, quest.id, {
      description: 'Truly miscellaneous',
      amountCents: 500,
      incurredOn: '2026-07-01',
      taxCategory: 'other',
    });
    expenses.logExpense(db, quest.id, { description: 'Never categorized', amountCents: 300, incurredOn: '2026-08-01' });
    expenses.logExpense(db, quest.id, { description: 'Outside the year', amountCents: 9999, incurredOn: '2025-12-31' });

    // No incurred_on at all — must still count, via created_at's date,
    // not silently vanish from the total.
    const noDate = expenses.logExpense(db, quest.id, { description: 'No date given', amountCents: 400 });
    db.prepare("UPDATE expenses SET created_at = '2026-09-01T00:00:00.000Z' WHERE id = ?").run(noDate.id);

    const data = tax.getWorksheetData(db, { year: 2026 });
    const office = data.expenseCategories.find((c) => c.key === 'office_expenses');
    const other = data.expenseCategories.find((c) => c.key === 'other');
    assert.equal(office.totalCents, 3000);
    assert.equal(office.count, 2);
    assert.equal(office.lineNumber, '8810');
    assert.equal(other.totalCents, 500);
    assert.equal(data.uncategorizedExpenses.totalCents, 700); // 300 (dated) + 400 (fallback to created_at)
    assert.equal(data.uncategorizedExpenses.count, 2);
    assert.equal(data.totalExpensesCents, 4200); // everything above except the 2025 one
    assert.equal(data.netIncomeCents, -4200); // no revenue logged in this test
  })
);

test('getWorksheetData: rejects a bad year', () => {
  const db = testDb();
  assert.throws(() => tax.getWorksheetData(db, { year: 'not-a-year' }));
  assert.throws(() => tax.getWorksheetData(db, { year: 1.5 }));
});

test(
  'getWorksheetData: uploaded invoices are excluded from gross revenue, bucketed separately once paid, and still appear in the register',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupBillableQuest(db, { rateCents: 10000 });

    const task = tasks.createTask(db, { projectId: quest.id, title: 'A' });
    tasks.completeTask(db, task.id, { hours: 1 }); // $100 generated
    issueAndMaybePay(db, quest, { issueDate: '2026-03-01', paidDate: '2026-03-15' });

    const paidUpload = invoices.createUploadedInvoice(db, quest, {
      file: { data: Buffer.from('x'), originalFilename: 'x.pdf' },
      externalNumber: 'ACME-77',
      issueDate: '2026-04-01',
      subtotalCents: 20000,
    });
    invoices.markPaid(db, paidUpload.id, { paidDate: '2026-04-10' });

    // Issued but never paid — must still show up in the register (which
    // lists by issue_date, not payment status) but not count toward
    // externalInvoices' totals (which, like gross revenue, is cash-basis).
    invoices.createUploadedInvoice(db, quest, {
      file: { data: Buffer.from('y'), originalFilename: 'y.pdf' },
      externalNumber: 'ACME-78',
      issueDate: '2026-05-01',
      subtotalCents: 5000,
    });

    const data = tax.getWorksheetData(db, { year: 2026 });
    assert.equal(data.grossRevenueCents, 10000, 'the paid upload\'s $200 is excluded from gross revenue');
    assert.equal(data.externalInvoices.count, 1, 'only the paid upload counts');
    assert.equal(data.externalInvoices.totalCents, 20000);

    // Both uploads still appear in the register, flagged, sorted by
    // issue_date since neither has a `number` to sort by.
    assert.equal(data.invoices.length, 3);
    const uploadedRows = data.invoices.filter((i) => i.source === 'uploaded');
    assert.equal(uploadedRows.length, 2);
    assert.deepEqual(uploadedRows.map((i) => i.externalNumber), ['ACME-77', 'ACME-78']);
    assert.ok(uploadedRows.every((i) => i.number === null));
  })
);

test(
  'getWorksheetData: defaults to the current year when none is given',
  withBusinessConfig(() => {
    const db = testDb();
    const data = tax.getWorksheetData(db, {});
    assert.equal(data.year, new Date().getFullYear());
  })
);
