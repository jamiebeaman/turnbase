'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { testDb, withBusinessConfig } = require('./fixtures');
const quests = require('../src/core/quests');
const tasks = require('../src/core/tasks');
const clients = require('../src/core/clients');
const invoices = require('../src/core/invoices');
const contracts = require('../src/core/contracts');
const { ValidationError, NotFoundError } = require('../src/core/errors');

test('createQuest: slugifies the name and rejects an empty one', () => {
  const db = testDb();
  const quest = quests.createQuest(db, { name: 'Café Website Redesign' });
  assert.equal(quest.slug, 'cafe-website-redesign');
  assert.equal(quest.status, 'active');
  assert.equal(quest.defaultRateCents, 0);
  assert.throws(() => quests.createQuest(db, { name: '   ' }), ValidationError);
});

test('createQuest: de-duplicates slugs from repeated names', () => {
  const db = testDb();
  const a = quests.createQuest(db, { name: 'Redesign' });
  const b = quests.createQuest(db, { name: 'Redesign' });
  const c = quests.createQuest(db, { name: 'Redesign' });
  assert.equal(a.slug, 'redesign');
  assert.equal(b.slug, 'redesign-2');
  assert.equal(c.slug, 'redesign-3');
});

test('createQuest: rejects a negative or non-integer rate', () => {
  const db = testDb();
  assert.throws(() => quests.createQuest(db, { name: 'X', defaultRateCents: -1 }), ValidationError);
  assert.throws(() => quests.createQuest(db, { name: 'X', defaultRateCents: 1.5 }), ValidationError);
});

test('listQuests / getQuestBySlug / getQuestById round-trip', () => {
  const db = testDb();
  const created = quests.createQuest(db, { name: 'Roundtrip', defaultRateCents: 9000 });
  assert.deepEqual(quests.getQuestBySlug(db, 'roundtrip'), created);
  assert.deepEqual(quests.getQuestById(db, created.id), created);
  assert.equal(quests.getQuestBySlug(db, 'nope'), null);
  assert.equal(quests.listQuests(db).length, 1);
});

test('listQuests: filters by status', () => {
  const db = testDb();
  quests.createQuest(db, { name: 'One' });
  assert.equal(quests.listQuests(db, { status: 'active' }).length, 1);
  assert.equal(quests.listQuests(db, { status: 'archived' }).length, 0);
});

test('getQuestSummary: reflects task counts, overdue count and rolled-up time', () => {
  const db = testDb();
  const quest = quests.createQuest(db, { name: 'Summary Quest', defaultRateCents: 5000 });
  const t1 = tasks.createTask(db, { projectId: quest.id, title: 'A', dueDate: '2020-01-01' });
  tasks.createTask(db, { projectId: quest.id, title: 'B' });
  tasks.completeTask(db, t1.id, { minutes: 30 });

  const summary = quests.getQuestSummary(db, quest);
  assert.equal(summary.taskCount, 2);
  assert.equal(summary.openTaskCount, 1);
  assert.equal(summary.overdueCount, 0); // t1 is done, so it's not overdue even with a past due date
  assert.equal(summary.totalMinutes, 30);
  assert.equal(summary.defaultRateFormatted, '$50.00');
  assert.equal(summary.clientName, null); // no client linked yet
});

test('getQuestSummary: carries the linked client\'s name, for the bounty board card', () => {
  const db = testDb();
  const quest = quests.createQuest(db, { name: 'Client Summary Quest' });
  const client = clients.createClient(db, { name: 'Acme Corp' });
  const linked = quests.linkQuestClient(db, quest.id, client.id);

  assert.equal(quests.getQuestSummary(db, linked).clientName, 'Acme Corp');
});

test('linkQuestDirectory: sets localDir, rejects empty, 404s on a missing quest', () => {
  const db = testDb();
  const quest = quests.createQuest(db, { name: 'Dir Quest' });

  const updated = quests.linkQuestDirectory(db, quest.id, '/home/user/Projects/dir-quest');
  assert.equal(updated.localDir, '/home/user/Projects/dir-quest');

  assert.throws(() => quests.linkQuestDirectory(db, quest.id, '   '), ValidationError);
  assert.throws(() => quests.linkQuestDirectory(db, 999, '/x'), NotFoundError);
});

test('deleteQuest: cascades to its tasks and time entries, 404s on a missing quest', () => {
  const db = testDb();
  const quest = quests.createQuest(db, { name: 'Doomed Quest' });
  const task = tasks.createTask(db, { projectId: quest.id, title: 'Doomed Task' });
  tasks.completeTask(db, task.id, { minutes: 15 });

  quests.deleteQuest(db, quest.id);

  assert.equal(quests.getQuestById(db, quest.id), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?').get(quest.id).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE task_id = ?').get(task.id).n, 0);
  assert.throws(() => quests.deleteQuest(db, quest.id), NotFoundError);
});

test(
  'deleteQuest: refuses once the quest has an invoice, separately once it has a contract, and separately once it has only an uploaded contract',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Acme' });

    let quest = quests.createQuest(db, { name: 'Invoiced Quest', defaultRateCents: 5000 });
    quest = quests.linkQuestClient(db, quest.id, client.id);
    const task = tasks.createTask(db, { projectId: quest.id, title: 'Work' });
    tasks.completeTask(db, task.id, { hours: 1 });
    invoices.createDraftInvoice(db, quest, {});
    assert.throws(() => quests.deleteQuest(db, quest.id), /it has 1 invoice/);

    let other = quests.createQuest(db, { name: 'Contracted Quest' });
    other = quests.linkQuestClient(db, other.id, client.id);
    contracts.createDraftContract(db, other, { kind: 'flat', valueCents: 100000, scopeDescription: 'Build the thing' });
    assert.throws(() => quests.deleteQuest(db, other.id), /it has 1 contract/);

    // A third, independent case: uploaded_contracts is its own table, not
    // a status on contracts — a quest whose only paper trail is an
    // uploaded contract must be caught too, not silently deletable.
    let uploadedQuest = quests.createQuest(db, { name: 'Uploaded-Contract Quest' });
    uploadedQuest = quests.linkQuestClient(db, uploadedQuest.id, client.id);
    contracts.createUploadedContract(db, uploadedQuest, {
      file: { data: Buffer.from('x'), originalFilename: 'x.pdf' },
      title: 'Signed elsewhere',
    });
    assert.throws(() => quests.deleteQuest(db, uploadedQuest.id), /it has 1 uploaded contract/);
  })
);

test('archiveQuest / unarchiveQuest: round-trip status and archivedAt, refuse the wrong direction', () => {
  const db = testDb();
  const quest = quests.createQuest(db, { name: 'Archivable Quest' });
  assert.equal(quest.status, 'active');
  assert.equal(quest.archivedAt, null);

  assert.throws(() => quests.unarchiveQuest(db, quest.id), /isn't archived/);

  const archived = quests.archiveQuest(db, quest.id);
  assert.equal(archived.status, 'archived');
  assert.ok(archived.archivedAt);

  assert.throws(() => quests.archiveQuest(db, quest.id), /already archived/);

  const restored = quests.unarchiveQuest(db, quest.id);
  assert.equal(restored.status, 'active');
  assert.equal(restored.archivedAt, null);

  assert.throws(() => quests.archiveQuest(db, 999), NotFoundError);
  assert.throws(() => quests.unarchiveQuest(db, 999), NotFoundError);
});

test(
  'archiveQuest: runs no invoice/contract guard — deleteQuest keeps refusing the exact same quest afterward',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Acme' });
    let quest = quests.createQuest(db, { name: 'Billed Quest', defaultRateCents: 5000 });
    quest = quests.linkQuestClient(db, quest.id, client.id);
    const task = tasks.createTask(db, { projectId: quest.id, title: 'Work' });
    tasks.completeTask(db, task.id, { hours: 1 });
    invoices.createDraftInvoice(db, quest, {});

    // Archiving must succeed unconditionally, even though deleteQuest would
    // refuse this exact quest — that's the whole point of "only archived"
    // in deleteQuest's own error message.
    const archived = quests.archiveQuest(db, quest.id);
    assert.equal(archived.status, 'archived');

    // And permanently deleting it afterward still hits the same guard,
    // unweakened.
    assert.throws(() => quests.deleteQuest(db, quest.id), /it has 1 invoice/);
  })
);

test('listQuests: excludes archived by default, includeArchived opts back in, status:archived sorts newest-first', () => {
  const db = testDb();
  const a = quests.createQuest(db, { name: 'Alpha' });
  const b = quests.createQuest(db, { name: 'Beta' });
  quests.archiveQuest(db, a.id);

  assert.deepEqual(quests.listQuests(db).map((q) => q.name), ['Beta']);
  assert.deepEqual(
    quests.listQuests(db, { includeArchived: true }).map((q) => q.name).sort(),
    ['Alpha', 'Beta']
  );
  assert.deepEqual(quests.listQuests(db, { status: 'archived' }).map((q) => q.name), ['Alpha']);
  // Archiving a second quest after the first should sort it first — newest
  // archived, not oldest created.
  quests.archiveQuest(db, b.id);
  assert.deepEqual(quests.listQuests(db, { status: 'archived' }).map((q) => q.name), ['Beta', 'Alpha']);
});

test('listActionableTasks: excludes an archived quest\'s tasks entirely', () => {
  const db = testDb();
  const quest = quests.createQuest(db, { name: 'Soon Archived' });
  tasks.createTask(db, { projectId: quest.id, title: 'Still open' });

  assert.equal(tasks.listActionableTasks(db).length, 1);
  quests.archiveQuest(db, quest.id);
  assert.equal(tasks.listActionableTasks(db).length, 0);
});

test('setQuestBilling: hourly requires a non-negative rate (0 is fine), flat requires a positive fee', () => {
  const db = testDb();
  const quest = quests.createQuest(db, { name: 'Billing Quest' });
  assert.equal(quest.billingMode, 'hourly');
  assert.equal(quest.flatFeeCents, null);

  // Hourly at 0 is legitimate — a quest not priced yet, same as createQuest's own default.
  const stillZero = quests.setQuestBilling(db, quest.id, { billingMode: 'hourly', defaultRateCents: 0 });
  assert.equal(stillZero.defaultRateCents, 0);

  assert.throws(
    () => quests.setQuestBilling(db, quest.id, { billingMode: 'flat', flatFeeCents: 0 }),
    ValidationError
  );
  assert.throws(
    () => quests.setQuestBilling(db, quest.id, { billingMode: 'flat', flatFeeCents: -100 }),
    ValidationError
  );
  assert.throws(() => quests.setQuestBilling(db, quest.id, { billingMode: 'weekly' }), ValidationError);
  assert.throws(() => quests.setQuestBilling(db, 999, { billingMode: 'hourly' }), NotFoundError);
});

test('setQuestBilling: switching modes preserves the other mode\'s amount', () => {
  const db = testDb();
  const quest = quests.createQuest(db, { name: 'Switching Quest', defaultRateCents: 8000 });

  const flat = quests.setQuestBilling(db, quest.id, { billingMode: 'flat', flatFeeCents: 500000 });
  assert.equal(flat.billingMode, 'flat');
  assert.equal(flat.flatFeeCents, 500000);
  assert.equal(flat.defaultRateCents, 8000, 'the hourly rate must still be there, just unused while flat');

  // Switching back to hourly without resending a rate must not touch it.
  const hourly = quests.setQuestBilling(db, quest.id, { billingMode: 'hourly' });
  assert.equal(hourly.billingMode, 'hourly');
  assert.equal(hourly.defaultRateCents, 8000);
  assert.equal(hourly.flatFeeCents, 500000, 'flipping back to hourly must not discard the flat fee either');
});

test('getQuestSummary: flatFeeFormatted is null until a fee is actually set', () => {
  const db = testDb();
  const quest = quests.createQuest(db, { name: 'Format Quest' });
  assert.equal(quests.getQuestSummary(db, quest).flatFeeFormatted, null);

  const flat = quests.setQuestBilling(db, quest.id, { billingMode: 'flat', flatFeeCents: 250000 });
  assert.equal(quests.getQuestSummary(db, flat).flatFeeFormatted, '$2,500.00');
});

test('createQuest: can be posted as flat-fee directly, or hourly (the default)', () => {
  const db = testDb();
  const hourly = quests.createQuest(db, { name: 'Hourly Quest', defaultRateCents: 8000 });
  assert.equal(hourly.billingMode, 'hourly');
  assert.equal(hourly.flatFeeCents, null);

  const flat = quests.createQuest(db, { name: 'Flat Quest', billingMode: 'flat', flatFeeCents: 500000 });
  assert.equal(flat.billingMode, 'flat');
  assert.equal(flat.flatFeeCents, 500000);

  // Same rule setQuestBilling enforces — flat with no fee at all is invalid
  // from the very first save, not just when switching modes later.
  assert.throws(() => quests.createQuest(db, { name: 'Underpriced Quest', billingMode: 'flat' }), ValidationError);
});

test('createQuest: the three feature flags default on, can each be posted off, and reject a non-boolean', () => {
  const db = testDb();
  const quest = quests.createQuest(db, { name: 'Default Quest' });
  assert.equal(quest.invoiceable, true);
  assert.equal(quest.contractsEnabled, true);
  assert.equal(quest.expensesEnabled, true);

  const restricted = quests.createQuest(db, {
    name: 'Restricted Quest',
    invoiceable: false,
    contractsEnabled: false,
    expensesEnabled: false,
  });
  assert.equal(restricted.invoiceable, false);
  assert.equal(restricted.contractsEnabled, false);
  assert.equal(restricted.expensesEnabled, false);

  assert.throws(() => quests.createQuest(db, { name: 'Bad Flag Quest', invoiceable: 'yes' }), ValidationError);
});

test('setQuestFeatures: patches only the flags passed, leaves the others alone, 404s on a bogus id', () => {
  const db = testDb();
  const quest = quests.createQuest(db, { name: 'Feature Quest' });
  assert.equal(quest.invoiceable, true);

  const invoicingOff = quests.setQuestFeatures(db, quest.id, { invoiceable: false });
  assert.equal(invoicingOff.invoiceable, false);
  assert.equal(invoicingOff.contractsEnabled, true, 'omitted flags must fall back to stored, not clear to false');
  assert.equal(invoicingOff.expensesEnabled, true);

  const contractsOff = quests.setQuestFeatures(db, quest.id, { contractsEnabled: false });
  assert.equal(contractsOff.invoiceable, false, 'still off from the previous call — not reset by this one');
  assert.equal(contractsOff.contractsEnabled, false);
  assert.equal(contractsOff.expensesEnabled, true);

  assert.throws(() => quests.setQuestFeatures(db, 999, { invoiceable: true }), NotFoundError);
  assert.throws(() => quests.setQuestFeatures(db, quest.id, { invoiceable: 'true' }), ValidationError);
});

test('renameQuest: changes the name only, trims it, keeps the slug, refuses a blank name, 404s on a bogus id', () => {
  const db = testDb();
  const quest = quests.createQuest(db, { name: 'Community Garden Websit', defaultRateCents: 6000 });

  const renamed = quests.renameQuest(db, quest.id, '  Community Garden Website  ');
  assert.equal(renamed.name, 'Community Garden Website');
  assert.equal(renamed.slug, 'community-garden-websit', 'the slug is the quest\'s address — it never moves');
  assert.equal(quests.getQuestBySlug(db, quest.slug).name, 'Community Garden Website');
  assert.equal(renamed.defaultRateCents, 6000, 'nothing else changes');

  for (const blank of ['', '   ', null, undefined]) {
    assert.throws(() => quests.renameQuest(db, quest.id, blank), ValidationError);
  }
  assert.equal(quests.getQuestById(db, quest.id).name, 'Community Garden Website', 'a refused rename writes nothing');
  assert.throws(() => quests.renameQuest(db, 999, 'Nope'), NotFoundError);

  // A new quest with the old name gets the next free slug, as it would have anyway.
  assert.equal(quests.createQuest(db, { name: 'Community Garden Websit' }).slug, 'community-garden-websit-2');
});

test(
  'renameQuest: an issued invoice keeps the name it was issued under; a draft heading follows the new one',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Acme' });
    let quest = quests.createQuest(db, { name: 'Old Name', billingMode: 'flat', flatFeeCents: 50000 });
    quest = quests.linkQuestClient(db, quest.id, client.id);
    const issued = invoices.issueInvoice(db, invoices.createDraftInvoice(db, quest, {}).id, { issueDate: '2026-03-01' });

    let other = quests.createQuest(db, { name: 'Draft Quest', billingMode: 'flat', flatFeeCents: 1000 });
    other = quests.linkQuestClient(db, other.id, client.id);
    const draft = invoices.createDraftInvoice(db, other, {});

    quests.renameQuest(db, quest.id, 'New Name');
    quests.renameQuest(db, other.id, 'Renamed Draft Quest');

    const frozen = invoices.getRenderData(db, issued.id);
    assert.deepEqual(frozen.quests, [{ name: 'Old Name' }]);
    assert.equal(frozen.lines[0].description, 'Old Name — project fee');

    const live = invoices.getRenderData(db, draft.id);
    assert.deepEqual(live.quests, [{ name: 'Renamed Draft Quest' }], 'a draft is not final, so its heading is live');
    assert.equal(live.lines[0].description, 'Draft Quest — project fee', 'its lines were written when it was drafted');
  })
);

test('the feature flags round-trip through getQuestBySlug/getQuestSummary as real booleans', () => {
  const db = testDb();
  quests.createQuest(db, { name: 'Roundtrip Flag Quest', invoiceable: false });

  const fetched = quests.getQuestBySlug(db, 'roundtrip-flag-quest');
  assert.equal(fetched.invoiceable, false);
  assert.notEqual(fetched.invoiceable, undefined);

  const summary = quests.getQuestSummary(db, fetched);
  assert.equal(summary.invoiceable, false);
  assert.equal(summary.contractsEnabled, true);
  assert.equal(summary.expensesEnabled, true);
});
