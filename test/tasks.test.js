'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { testDb } = require('./fixtures');
const quests = require('../src/core/quests');
const tasks = require('../src/core/tasks');
const { ValidationError, NotFoundError } = require('../src/core/errors');

function makeQuest(db, name = 'Quest') {
  return quests.createQuest(db, { name });
}

test('createTask: requires a title and a valid urgency/due date/quest', () => {
  const db = testDb();
  const quest = makeQuest(db);
  assert.throws(() => tasks.createTask(db, { projectId: quest.id, title: '' }), ValidationError);
  assert.throws(() => tasks.createTask(db, { projectId: quest.id, title: 'x', urgency: 'meh' }), ValidationError);
  assert.throws(() => tasks.createTask(db, { projectId: quest.id, title: 'x', dueDate: '2026-02-30' }), ValidationError);
  assert.throws(() => tasks.createTask(db, { projectId: 999, title: 'x' }), NotFoundError);
});

test('createTask: a subtask must belong to the same quest as its parent', () => {
  const db = testDb();
  const q1 = makeQuest(db, 'Q1');
  const q2 = makeQuest(db, 'Q2');
  const parent = tasks.createTask(db, { projectId: q1.id, title: 'Parent' });
  assert.throws(
    () => tasks.createTask(db, { projectId: q2.id, parentId: parent.id, title: 'Child' }),
    ValidationError
  );
});

test('time rollup: a parent totals its own time plus every descendant, to any depth', () => {
  const db = testDb();
  const quest = makeQuest(db);
  const top = tasks.createTask(db, { projectId: quest.id, title: 'Top' });
  const mid = tasks.createTask(db, { projectId: quest.id, parentId: top.id, title: 'Mid' });
  const leaf = tasks.createTask(db, { projectId: quest.id, parentId: mid.id, title: 'Leaf' });

  tasks.completeTask(db, leaf.id, { minutes: 45 });
  tasks.completeTask(db, mid.id, { hours: 1 }); // 60m of its own, plus the leaf's 45 below it

  const [topNode] = tasks.getTaskTree(db, quest.id);
  assert.equal(topNode.ownMinutes, 0);
  assert.equal(topNode.totalMinutes, 105);

  const midNode = topNode.children[0];
  assert.equal(midNode.ownMinutes, 60);
  assert.equal(midNode.totalMinutes, 105);

  const leafNode = midNode.children[0];
  assert.equal(leafNode.totalMinutes, 45);
});

test('actionable: a task is only actionable once none of its children are still open', () => {
  const db = testDb();
  const quest = makeQuest(db);
  const parent = tasks.createTask(db, { projectId: quest.id, title: 'Parent' });
  const child = tasks.createTask(db, { projectId: quest.id, parentId: parent.id, title: 'Child' });

  let [parentNode] = tasks.getTaskTree(db, quest.id);
  assert.equal(parentNode.actionable, false, 'the open child is the actionable one, not the parent');
  assert.equal(parentNode.children[0].actionable, true);

  tasks.completeTask(db, child.id, {});
  [parentNode] = tasks.getTaskTree(db, quest.id);
  assert.equal(parentNode.actionable, true, 'now that its only child is done, the parent is actionable');
});

test('overdue: only open tasks with a past due date are overdue; done tasks never are', () => {
  const db = testDb();
  const quest = makeQuest(db);
  const now = new Date('2026-06-15T12:00:00Z');
  const past = tasks.createTask(db, { projectId: quest.id, title: 'Past', dueDate: '2026-01-01' });
  const future = tasks.createTask(db, { projectId: quest.id, title: 'Future', dueDate: '2026-12-01' });

  const tree = tasks.getTaskTree(db, quest.id, { now });
  assert.equal(tree.find((t) => t.id === past.id).overdue, true);
  assert.equal(tree.find((t) => t.id === future.id).overdue, false);

  tasks.completeTask(db, past.id, {});
  const treeAfter = tasks.getTaskTree(db, quest.id, { now });
  assert.equal(treeAfter.find((t) => t.id === past.id).overdue, false);
});

test('completeTask: logging time is optional, per the brief', () => {
  const db = testDb();
  const quest = makeQuest(db);
  const task = tasks.createTask(db, { projectId: quest.id, title: 'X' });
  const done = tasks.completeTask(db, task.id, {});
  assert.equal(done.status, 'done');
  const [node] = tasks.getTaskTree(db, quest.id);
  assert.equal(node.ownMinutes, 0);
});

test('completeTask: rejects negative time', () => {
  const db = testDb();
  const quest = makeQuest(db);
  const task = tasks.createTask(db, { projectId: quest.id, title: 'X' });
  assert.throws(() => tasks.completeTask(db, task.id, { minutes: -5 }), ValidationError);
});

test('reopenTask: clears completion but keeps logged time', () => {
  const db = testDb();
  const quest = makeQuest(db);
  const task = tasks.createTask(db, { projectId: quest.id, title: 'X' });
  tasks.completeTask(db, task.id, { minutes: 90 });

  const reopened = tasks.reopenTask(db, task.id);
  assert.equal(reopened.status, 'open');
  assert.equal(reopened.completedAt, null);

  const [node] = tasks.getTaskTree(db, quest.id);
  assert.equal(node.ownMinutes, 90, 'reopening must not erase the time log');
});

test('setUnbilledTime: rejects a missing task or negative time, otherwise sets (not adds) without touching status', () => {
  const db = testDb();
  const quest = makeQuest(db);
  const task = tasks.createTask(db, { projectId: quest.id, title: 'X' });

  assert.throws(() => tasks.setUnbilledTime(db, 999, { hours: 1 }), NotFoundError);
  assert.throws(() => tasks.setUnbilledTime(db, task.id, { hours: -1 }), ValidationError);
  assert.throws(() => tasks.setUnbilledTime(db, task.id, { minutes: 'soon' }), ValidationError);

  // Nothing entered is a valid target here (unlike completeTask) — it means 0.
  const cleared = tasks.setUnbilledTime(db, task.id, {});
  let [node] = tasks.getTaskTree(db, quest.id);
  assert.equal(cleared.status, 'open');
  assert.equal(node.ownMinutes, 0);

  // The exact bug this fixes: a task completed with no time (fully valid —
  // see the test above) had no way back to add it short of reopening and
  // re-completing, which sat directly on the path to generating an invoice.
  const done = tasks.completeTask(db, task.id, {});
  assert.equal(done.status, 'done');

  const afterSet = tasks.setUnbilledTime(db, task.id, { hours: 2, minutes: 30, note: 'backfilled' });
  assert.equal(afterSet.status, 'done', 'setting time must not change completion status');
  [node] = tasks.getTaskTree(db, quest.id);
  assert.equal(node.ownMinutes, 150);

  // Setting again REPLACES the total, on an open task too — not additive.
  tasks.reopenTask(db, task.id);
  tasks.setUnbilledTime(db, task.id, { minutes: 15 });
  [node] = tasks.getTaskTree(db, quest.id);
  assert.equal(node.status, 'open');
  assert.equal(node.ownMinutes, 15, 'setting to 15m must replace the earlier 150m, not add to it');

  // And setting to exactly 0 clears it entirely.
  tasks.setUnbilledTime(db, task.id, {});
  [node] = tasks.getTaskTree(db, quest.id);
  assert.equal(node.ownMinutes, 0);
});

test('isTaskHistorical: only once the whole subtree is done and fully billed', () => {
  const db = testDb();
  const quest = makeQuest(db);
  const parent = tasks.createTask(db, { projectId: quest.id, title: 'Parent' });
  const child = tasks.createTask(db, { projectId: quest.id, parentId: parent.id, title: 'Child' });

  let [parentNode] = tasks.getTaskTree(db, quest.id);
  assert.equal(tasks.isTaskHistorical(parentNode), false, 'nothing done or billed yet');

  tasks.completeTask(db, parent.id, { hours: 1 });
  [parentNode] = tasks.getTaskTree(db, quest.id);
  assert.equal(tasks.isTaskHistorical(parentNode), false, 'parent done, but the child is still open');

  tasks.completeTask(db, child.id, { hours: 1 });
  [parentNode] = tasks.getTaskTree(db, quest.id);
  assert.equal(tasks.isTaskHistorical(parentNode), false, 'both done, but nothing has been billed yet');

  // Simulate billing by hand — invoices.js is what actually sets invoice_id,
  // but this module's own tests shouldn't need the full invoicing flow just
  // to prove isTaskHistorical reads the flag correctly. invoice_id has a
  // real foreign key to invoices(id) (FK enforcement is on), which itself
  // has a NOT NULL FK to clients(id) — a fabricated id like 999 would fail
  // with a real constraint violation, not act as a stand-in for "invoiced."
  const client = db.prepare('INSERT INTO clients (name) VALUES (?)').run('Test Client');
  // No explicit status -> defaults to 'draft' (schema/004-invoicing.sql).
  const invoice = db.prepare('INSERT INTO invoices (project_id, client_id) VALUES (?, ?)').run(quest.id, client.lastInsertRowid);
  db.prepare('UPDATE time_entries SET invoice_id = ?').run(invoice.lastInsertRowid);
  [parentNode] = tasks.getTaskTree(db, quest.id);
  // The regression this test guards against: createDraftInvoice() stamps
  // invoice_id the moment a draft exists, well before it's ever issued —
  // a draft alone must not send a task to history, since it's a freely
  // discardable preview, not proof anything's actually been billed.
  assert.equal(tasks.isTaskHistorical(parentNode), false, 'both done, but only billed on a still-draft invoice');

  db.prepare("UPDATE invoices SET status = 'issued' WHERE id = ?").run(invoice.lastInsertRowid);
  [parentNode] = tasks.getTaskTree(db, quest.id);
  assert.equal(tasks.isTaskHistorical(parentNode), true, 'both done, and the invoice has actually been issued');
});

test("isTaskHistorical: a non-billable descendant's logged time never blocks history, since it can never be billed", () => {
  const db = testDb();
  const quest = makeQuest(db);
  const parent = tasks.createTask(db, { projectId: quest.id, title: 'Parent' });
  const freeChild = tasks.createTask(db, { projectId: quest.id, parentId: parent.id, title: 'Free child', billable: false });
  tasks.completeTask(db, parent.id, { hours: 1 });
  tasks.completeTask(db, freeChild.id, { hours: 1 });

  // Bill and issue only the parent's own time — a non-billable child's time
  // is never stamped to any invoice by design (invoices.js's
  // taskIdsInSubtree filters), so freeChild.time_entries.invoice_id stays
  // NULL here exactly as it would in real use, not as a test shortcut.
  const client = db.prepare('INSERT INTO clients (name) VALUES (?)').run('Test Client');
  const invoice = db
    .prepare("INSERT INTO invoices (project_id, client_id, status) VALUES (?, ?, 'issued')")
    .run(quest.id, client.lastInsertRowid);
  db.prepare('UPDATE time_entries SET invoice_id = ? WHERE task_id = ?').run(invoice.lastInsertRowid, parent.id);

  let [parentNode] = tasks.getTaskTree(db, quest.id);
  assert.equal(
    tasks.isTaskHistorical(parentNode),
    true,
    "the free child's unbilled (and unbillable) time must not strand the parent in the active list forever"
  );

  // Sanity check on the fixture itself: if that same child were billable,
  // the same unbilled-time state WOULD correctly block history — proving
  // the above is really about the billable flag, not a loophole that
  // ignores any child with invoice_id IS NULL.
  db.prepare('UPDATE tasks SET billable = 1 WHERE id = ?').run(freeChild.id);
  [parentNode] = tasks.getTaskTree(db, quest.id);
  assert.equal(tasks.isTaskHistorical(parentNode), false, 'the same unbilled time, but now on a billable child, correctly blocks it');
});

test('updateTask: cannot become its own parent, or move under its own descendant', () => {
  const db = testDb();
  const quest = makeQuest(db);
  const a = tasks.createTask(db, { projectId: quest.id, title: 'A' });
  const b = tasks.createTask(db, { projectId: quest.id, parentId: a.id, title: 'B' });

  assert.throws(() => tasks.updateTask(db, a.id, { parentId: a.id }), ValidationError);
  assert.throws(() => tasks.updateTask(db, a.id, { parentId: b.id }), ValidationError);
});

test('listActionableTasks: ranks most-overdue first, then urgency, then due date', () => {
  const db = testDb();
  const quest = makeQuest(db);
  const now = new Date('2026-06-15T12:00:00Z');

  tasks.createTask(db, {
    projectId: quest.id,
    title: 'Very overdue, normal',
    dueDate: '2026-01-01',
    urgency: 'normal',
  });
  tasks.createTask(db, {
    projectId: quest.id,
    title: 'Barely overdue, critical',
    dueDate: '2026-06-10',
    urgency: 'critical',
  });
  tasks.createTask(db, {
    projectId: quest.id,
    title: 'Not overdue, high',
    dueDate: '2026-12-01',
    urgency: 'high',
  });
  tasks.createTask(db, { projectId: quest.id, title: 'No due date, low', urgency: 'low' });

  const ranked = tasks.listActionableTasks(db, { now }).map((t) => t.title);
  assert.deepEqual(ranked, [
    'Very overdue, normal', // most overdue wins regardless of urgency
    'Barely overdue, critical', // still overdue, just less so
    'Not overdue, high', // not overdue: urgency order takes over
    'No due date, low',
  ]);
});

test('listActionableTasks: only considers active quests when no quest is specified', () => {
  const db = testDb();
  const active = makeQuest(db, 'Active');
  const onHold = quests.createQuest(db, { name: 'On Hold' });
  db.prepare("UPDATE projects SET status = 'on_hold' WHERE id = ?").run(onHold.id);

  tasks.createTask(db, { projectId: active.id, title: 'Visible' });
  tasks.createTask(db, { projectId: onHold.id, title: 'Hidden' });

  const ranked = tasks.listActionableTasks(db).map((t) => t.title);
  assert.deepEqual(ranked, ['Visible']);
});

test('listUntimedTasks: done tasks with no time of their own, across every quest by default', () => {
  const db = testDb();
  const quest = makeQuest(db);
  const onHold = quests.createQuest(db, { name: 'On Hold' });
  db.prepare("UPDATE projects SET status = 'on_hold' WHERE id = ?").run(onHold.id);

  const timed = tasks.createTask(db, { projectId: quest.id, title: 'Timed' });
  tasks.completeTask(db, timed.id, { minutes: 30 });

  const untimed = tasks.createTask(db, { projectId: quest.id, title: 'Untimed' });
  tasks.completeTask(db, untimed.id, {});

  const stillOpen = tasks.createTask(db, { projectId: quest.id, title: 'Still open' });

  // Untimed, but on a non-active quest — must still show up: this is an
  // auditing question, not a "what should I work on" ranking.
  const untimedOnHold = tasks.createTask(db, { projectId: onHold.id, title: 'Untimed on hold' });
  tasks.completeTask(db, untimedOnHold.id, {});

  const titles = tasks.listUntimedTasks(db).map((t) => t.title);
  assert.deepEqual(new Set(titles), new Set(['Untimed', 'Untimed on hold']));
  assert.ok(!titles.includes('Timed'));
  assert.ok(!titles.includes('Still open')); // not done, so not "untimed work" yet
});

test('listUntimedTasks: excludes a non-billable untimed done task', () => {
  const db = testDb();
  const quest = makeQuest(db);

  const nonBillable = tasks.createTask(db, { projectId: quest.id, title: 'Freebie', billable: false });
  tasks.completeTask(db, nonBillable.id, {});

  const billableUntimed = tasks.createTask(db, { projectId: quest.id, title: 'Untimed' });
  tasks.completeTask(db, billableUntimed.id, {});

  const titles = tasks.listUntimedTasks(db).map((t) => t.title);
  assert.deepEqual(titles, ['Untimed'], 'a non-billable task has nothing to bill, so it is not a gap to flag');
});

test('createTask/updateTask: billable defaults to true, is always editable', () => {
  const db = testDb();
  const quest = makeQuest(db);

  const defaultTask = tasks.createTask(db, { projectId: quest.id, title: 'Default' });
  assert.equal(defaultTask.billable, true);

  const nonBillable = tasks.createTask(db, { projectId: quest.id, title: 'Explicit', billable: false });
  assert.equal(nonBillable.billable, false);

  const flippedBack = tasks.updateTask(db, nonBillable.id, { billable: true });
  assert.equal(flippedBack.billable, true);
});

test('listUntimedTasks: a parent with time only on its (also done) children is not untimed itself', () => {
  const db = testDb();
  const quest = makeQuest(db);
  const parent = tasks.createTask(db, { projectId: quest.id, title: 'Parent' });
  const child = tasks.createTask(db, { projectId: quest.id, parentId: parent.id, title: 'Child' });
  tasks.completeTask(db, child.id, { minutes: 20 });
  tasks.completeTask(db, parent.id, {});

  // Regression case: this used to check ownMinutes, so a parent whose only
  // time is on its children was wrongly flagged here — which made
  // computeDraftLines() refuse to invoice the whole quest even though the
  // rolled-up total was right there in the UI. totalMinutes (the rollup)
  // is what actually answers "was there ever real time logged in this
  // subtree" — the parent's own 0 doesn't mean anything went unlogged.
  const titles = tasks.listUntimedTasks(db).map((t) => t.title);
  assert.deepEqual(titles, [], "the child's logged time covers the parent — nothing here is actually untimed");
});

test('listUntimedTasks: a leaf task with genuinely no time anywhere under it is still untimed', () => {
  const db = testDb();
  const quest = makeQuest(db);
  const parent = tasks.createTask(db, { projectId: quest.id, title: 'Parent' });
  const child = tasks.createTask(db, { projectId: quest.id, parentId: parent.id, title: 'Untimed child' });
  tasks.completeTask(db, child.id, {});
  tasks.completeTask(db, parent.id, {});

  // Both done, neither has logged time anywhere — totalMinutes is 0 for
  // both, so the fix above must not swallow this real gap along with it.
  const titles = tasks.listUntimedTasks(db).map((t) => t.title).sort();
  assert.deepEqual(titles, ['Parent', 'Untimed child']);
});

test('listUntimedTasks: topLevelOnly leaves subtasks out, and every result says whether it is a major task', () => {
  const db = testDb();
  const quest = makeQuest(db);

  // A done subtask with no time under a major task that DOES have time.
  const timedMajor = tasks.createTask(db, { projectId: quest.id, title: 'Timed major' });
  const quietSub = tasks.createTask(db, { projectId: quest.id, parentId: timedMajor.id, title: 'Quiet sub' });
  const timedSub = tasks.createTask(db, { projectId: quest.id, parentId: timedMajor.id, title: 'Timed sub' });
  tasks.completeTask(db, quietSub.id, {});
  tasks.completeTask(db, timedSub.id, { minutes: 30 });

  // A done major task with nothing logged anywhere under it.
  const bareMajor = tasks.createTask(db, { projectId: quest.id, title: 'Bare major' });
  tasks.completeTask(db, bareMajor.id, {});

  const all = tasks.listUntimedTasks(db, { projectId: quest.id });
  assert.deepEqual(
    all.map((t) => [t.title, t.isMajorTask]).sort(),
    [
      ['Bare major', true],
      ['Quiet sub', false],
    ]
  );

  const majorsOnly = tasks.listUntimedTasks(db, { projectId: quest.id, topLevelOnly: true });
  assert.deepEqual(majorsOnly.map((t) => t.title), ['Bare major']);
});

test('listUntimedTasks: a flat-fee quest never needs time, so its done tasks are left out until it goes hourly', () => {
  const db = testDb();
  const hourly = makeQuest(db, 'Hourly');
  const flat = quests.createQuest(db, { name: 'Flat', billingMode: 'flat', flatFeeCents: 80000 });
  tasks.completeTask(db, tasks.createTask(db, { projectId: hourly.id, title: 'Hourly task' }).id, {});
  tasks.completeTask(db, tasks.createTask(db, { projectId: flat.id, title: 'Flat task' }).id, {});

  assert.deepEqual(tasks.listUntimedTasks(db).map((t) => t.title), ['Hourly task']);
  assert.deepEqual(tasks.listUntimedTasks(db, { projectId: flat.id }), []);

  // Switched to hourly, the same task would now block an invoice, so it's back.
  quests.setQuestBilling(db, flat.id, { billingMode: 'hourly', defaultRateCents: 6000 });
  assert.deepEqual(tasks.listUntimedTasks(db, { projectId: flat.id }).map((t) => t.title), ['Flat task']);
});

test('deleteTask: cascades to subtasks and their time entries, 404s on a missing task', () => {
  const db = testDb();
  const quest = makeQuest(db);
  const parent = tasks.createTask(db, { projectId: quest.id, title: 'Parent' });
  const child = tasks.createTask(db, { projectId: quest.id, parentId: parent.id, title: 'Child' });
  tasks.completeTask(db, child.id, { minutes: 10 });

  tasks.deleteTask(db, parent.id);

  assert.equal(tasks.getTask(db, parent.id), null);
  assert.equal(tasks.getTask(db, child.id), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE task_id = ?').get(child.id).n, 0);
  assert.throws(() => tasks.deleteTask(db, parent.id), NotFoundError);
});

test('serializeTaskNode: adds formatted time strings without mutating the input tree', () => {
  const db = testDb();
  const quest = makeQuest(db);
  const task = tasks.createTask(db, { projectId: quest.id, title: 'X' });
  tasks.completeTask(db, task.id, { minutes: 90 });

  const [node] = tasks.getTaskTree(db, quest.id);
  const serialized = tasks.serializeTaskNode(node);

  assert.equal(serialized.totalMinutesFormatted, '1h 30m');
  assert.equal(serialized.ownMinutesFormatted, '1h 30m');
  assert.equal(node.totalMinutesFormatted, undefined); // original node untouched
});
