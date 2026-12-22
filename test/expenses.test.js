'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { testDb, withBusinessConfig } = require('./fixtures');
const quests = require('../src/core/quests');
const clients = require('../src/core/clients');
const tasks = require('../src/core/tasks');
const expenses = require('../src/core/expenses');
const invoices = require('../src/core/invoices');
const { ValidationError, NotFoundError } = require('../src/core/errors');

function makeQuest(db) {
  return quests.createQuest(db, { name: 'Expense Quest' });
}

test('logExpense: validates description, amount, and date', () => {
  const db = testDb();
  const quest = makeQuest(db);

  assert.throws(() => expenses.logExpense(db, quest.id, { description: '', amountCents: 500 }), ValidationError);
  assert.throws(
    () => expenses.logExpense(db, quest.id, { description: 'x', amountCents: 0 }),
    ValidationError
  );
  assert.throws(
    () => expenses.logExpense(db, quest.id, { description: 'x', amountCents: -100 }),
    ValidationError
  );
  assert.throws(
    () => expenses.logExpense(db, quest.id, { description: 'x', amountCents: 500, incurredOn: 'not-a-date' }),
    ValidationError
  );
  assert.throws(() => expenses.logExpense(db, 999, { description: 'x', amountCents: 500 }), NotFoundError);

  const expense = expenses.logExpense(db, quest.id, { description: 'Domain renewal', amountCents: 1999, incurredOn: '2026-01-15' });
  assert.equal(expense.amountCentsFormatted, '$19.99');
  assert.equal(expense.billable, true); // default
  assert.equal(expense.taxable, true); // default
  assert.equal(expense.taxCategory, null); // uncategorized by default, not an error
  assert.equal(expense.taxCategoryLabel, null);

  assert.throws(
    () => expenses.logExpense(db, quest.id, { description: 'x', amountCents: 100, taxCategory: 'not_a_real_category' }),
    ValidationError
  );

  const categorized = expenses.logExpense(db, quest.id, {
    description: 'Laptop stand',
    amountCents: 4999,
    taxCategory: 'office_expenses',
  });
  assert.equal(categorized.taxCategory, 'office_expenses');
  assert.equal(categorized.taxCategoryLabel, 'Office expenses');
});

test('logExpense: refuses a quest with expenses turned off, but an expense logged before that stays editable and deletable', () => {
  const db = testDb();
  const quest = makeQuest(db);

  const beforeToggle = expenses.logExpense(db, quest.id, { description: 'Domain renewal', amountCents: 1999 });
  quests.setQuestFeatures(db, quest.id, { expensesEnabled: false });

  assert.throws(
    () => expenses.logExpense(db, quest.id, { description: 'New expense', amountCents: 500 }),
    /expenses turned off/
  );

  // Existing data stays fully manageable — turning the flag off only
  // refuses NEW expenses, never traps ones already logged.
  const updated = expenses.updateExpense(db, beforeToggle.id, { description: 'Domain renewal (updated)' });
  assert.equal(updated.description, 'Domain renewal (updated)');
  expenses.deleteExpense(db, beforeToggle.id);
  assert.equal(expenses.listExpenses(db, quest.id).length, 0);
});

// invoice_id has a real foreign key onto invoices(id) — "already invoiced"
// has to mean a real invoice row exists, not just any id. Inserted
// directly rather than through invoices.createDraftInvoice(), since these
// tests only need a valid id to reference, not a business config and a
// fully-realistic draft.
function insertMinimalInvoice(db, quest, client) {
  return db
    .prepare("INSERT INTO invoices (project_id, client_id, status) VALUES (?, ?, 'draft')")
    .run(quest.id, client.id).lastInsertRowid;
}

test('listExpenses: uninvoicedOnly filters out expenses already on an invoice', () => {
  const db = testDb();
  const quest = makeQuest(db);
  const client = clients.createClient(db, { name: 'Acme' });
  const invoiceId = insertMinimalInvoice(db, quest, client);

  expenses.logExpense(db, quest.id, { description: 'A', amountCents: 100 });
  const b = expenses.logExpense(db, quest.id, { description: 'B', amountCents: 200 });

  assert.equal(expenses.listExpenses(db, quest.id, { uninvoicedOnly: true }).length, 2);

  db.prepare('UPDATE expenses SET invoice_id = ? WHERE id = ?').run(invoiceId, b.id);
  const uninvoiced = expenses.listExpenses(db, quest.id, { uninvoicedOnly: true });
  assert.deepEqual(uninvoiced.map((e) => e.description), ['A']);
  assert.equal(expenses.listExpenses(db, quest.id).length, 2); // full list still shows both
});

test('deleteExpense: works when uninvoiced, refuses once invoiced, 404s on a missing id', () => {
  const db = testDb();
  const quest = makeQuest(db);
  const client = clients.createClient(db, { name: 'Acme' });
  const invoiceId = insertMinimalInvoice(db, quest, client);
  const expense = expenses.logExpense(db, quest.id, { description: 'A', amountCents: 100 });

  db.prepare('UPDATE expenses SET invoice_id = ? WHERE id = ?').run(invoiceId, expense.id);
  assert.throws(() => expenses.deleteExpense(db, expense.id), ValidationError);

  db.prepare('UPDATE expenses SET invoice_id = NULL WHERE id = ?').run(expense.id);
  expenses.deleteExpense(db, expense.id);
  assert.equal(expenses.getExpense(db, expense.id), null);
  assert.throws(() => expenses.deleteExpense(db, expense.id), NotFoundError);
});

test('updateExpense: taxCategory stays editable once invoiced; every other field freezes', () => {
  const db = testDb();
  const quest = makeQuest(db);
  const client = clients.createClient(db, { name: 'Acme' });
  const expense = expenses.logExpense(db, quest.id, { description: 'A', amountCents: 100 });

  // While uninvoiced, everything is editable.
  const edited = expenses.updateExpense(db, expense.id, { description: 'A (fixed)', amountCents: 150 });
  assert.equal(edited.description, 'A (fixed)');
  assert.equal(edited.amountCents, 150);

  const invoiceId = insertMinimalInvoice(db, quest, client);
  db.prepare('UPDATE expenses SET invoice_id = ? WHERE id = ?').run(invoiceId, expense.id);

  // Once invoiced, the billed-relevant fields are frozen...
  assert.throws(() => expenses.updateExpense(db, expense.id, { description: 'nope' }), ValidationError);
  assert.throws(() => expenses.updateExpense(db, expense.id, { amountCents: 999 }), ValidationError);
  assert.throws(() => expenses.updateExpense(db, expense.id, { billable: false }), ValidationError);

  // ...but re-categorizing for the owner's own tax worksheet is still fine —
  // it's bookkeeping metadata, unrelated to what was actually billed.
  const recategorized = expenses.updateExpense(db, expense.id, { taxCategory: 'supplies' });
  assert.equal(recategorized.taxCategory, 'supplies');
  assert.equal(recategorized.description, 'A (fixed)'); // untouched

  assert.throws(() => expenses.updateExpense(db, expense.id, { taxCategory: 'nonsense' }), ValidationError);
  assert.throws(() => expenses.updateExpense(db, 999, { taxCategory: 'rent' }), NotFoundError);
});

test(
  'billable/taxable flags carry through onto the invoice line, non-billable expenses are excluded',
  withBusinessConfig(() => {
    const db = testDb();
    let quest = makeQuest(db);
    // A quest with no rate set can no longer bill logged time at all
    // (invoices.js now refuses a $0 rate once there's real billable time
    // to charge for) — a nominal $1/hr just needs to exist so the task
    // line is present alongside the expense lines below; its own dollar
    // amount isn't what this test is about.
    quest = quests.setQuestBilling(db, quest.id, { billingMode: 'hourly', defaultRateCents: 100 });
    const client = clients.createClient(db, { name: 'Acme' });
    quest = quests.linkQuestClient(db, quest.id, client.id);
    const task = tasks.createTask(db, { projectId: quest.id, title: 'Work' });
    tasks.completeTask(db, task.id, { hours: 1 }); // 1h @ $1/hr = 100 cents, taxable like any task line

    expenses.logExpense(db, quest.id, { description: 'Billable taxable', amountCents: 1000, billable: true, taxable: true });
    expenses.logExpense(db, quest.id, { description: 'Billable non-taxable', amountCents: 2000, billable: true, taxable: false });
    expenses.logExpense(db, quest.id, { description: 'Not billable', amountCents: 5000, billable: false });

    const draft = invoices.createDraftInvoice(db, quest, { chargeGst: true });
    const lines = invoices.getInvoiceLines(db, draft.id);
    const expenseLines = lines.filter((l) => l.kind === 'expense');

    assert.deepEqual(
      expenseLines.map((l) => l.description).sort(),
      ['Billable non-taxable', 'Billable taxable']
    );
    assert.equal(expenseLines.find((l) => l.description === 'Billable taxable').taxable, true);
    assert.equal(expenseLines.find((l) => l.description === 'Billable non-taxable').taxable, false);

    // GST on the taxable expense line (1000) + the task line (100, $1/hr x 1h) = 1100 taxable cents
    assert.equal(draft.gstCents, Math.round(1100 * 0.05));
  })
);
