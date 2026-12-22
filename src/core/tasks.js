'use strict';

// Major tasks and subtasks both live in the "tasks" table (schema/001-initial.sql);
// a subtask is just a task whose parent_id points at another task, to whatever
// depth the user wants. This module owns that tree: creating, editing,
// completing, reopening, rolling logged time up through parents, and ranking
// what's actionable right now.

const { combineToMinutes, parseTimeToMinutes, formatMinutes } = require('./money');
const { ValidationError, NotFoundError } = require('./errors');

const VALID_URGENCY = ['low', 'normal', 'high', 'critical'];
const URGENCY_RANK = { critical: 0, high: 1, normal: 2, low: 3 };

function isValidIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  // Date normalizes overflow (e.g. Feb 30 -> Mar 2) instead of rejecting it,
  // so round-trip the parts to catch that rather than silently accepting it.
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function todayIso(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function toUtcMillis(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function daysBetween(fromIso, toIso) {
  return Math.round((toUtcMillis(toIso) - toUtcMillis(fromIso)) / 86400000);
}

function mapTaskRow(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    parentId: row.parent_id,
    title: row.title,
    urgency: row.urgency,
    dueDate: row.due_date,
    sortOrder: row.sort_order,
    status: row.status,
    completedAt: row.completed_at,
    note: row.note,
    billable: Boolean(row.billable),
    createdAt: row.created_at,
  };
}

function getTask(db, taskId) {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  return row ? mapTaskRow(row) : null;
}

function requireTask(db, taskId) {
  const task = getTask(db, taskId);
  if (!task) throw new NotFoundError(`no task with id ${taskId}`);
  return task;
}

function nextSortOrder(db, projectId, parentId) {
  const row =
    parentId == null
      ? db
          .prepare(
            'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM tasks WHERE project_id = ? AND parent_id IS NULL'
          )
          .get(projectId)
      : db
          .prepare(
            'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM tasks WHERE project_id = ? AND parent_id = ?'
          )
          .get(projectId, parentId);
  return row.next;
}

/** True if `targetId` is `rootId` itself or appears anywhere in its subtree. */
function subtreeContains(db, rootId, targetId) {
  if (rootId === targetId) return true;
  const children = db.prepare('SELECT id FROM tasks WHERE parent_id = ?').all(rootId);
  return children.some((child) => subtreeContains(db, child.id, targetId));
}

function createTask(
  db,
  { projectId, parentId = null, title, urgency = 'normal', dueDate = null, sortOrder, billable = true } = {}
) {
  const trimmedTitle = (title || '').trim();
  if (!trimmedTitle) throw new ValidationError('a task needs a title');
  if (!VALID_URGENCY.includes(urgency)) {
    throw new ValidationError(`urgency must be one of ${VALID_URGENCY.join(', ')}`);
  }
  if (dueDate != null && !isValidIsoDate(dueDate)) {
    throw new ValidationError(`dueDate must be an ISO date (YYYY-MM-DD), got "${dueDate}"`);
  }

  const project = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
  if (!project) throw new NotFoundError(`no quest with id ${projectId}`);

  if (parentId != null) {
    const parent = db.prepare('SELECT id, project_id FROM tasks WHERE id = ?').get(parentId);
    if (!parent) throw new NotFoundError(`no task with id ${parentId}`);
    if (parent.project_id !== projectId) {
      throw new ValidationError('a subtask must belong to the same quest as its parent');
    }
  }

  const order = sortOrder ?? nextSortOrder(db, projectId, parentId);

  const result = db
    .prepare(
      `INSERT INTO tasks (project_id, parent_id, title, urgency, due_date, sort_order, billable)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(projectId, parentId, trimmedTitle, urgency, dueDate, order, billable ? 1 : 0);

  return getTask(db, result.lastInsertRowid);
}

function updateTask(db, taskId, patch = {}) {
  const existing = requireTask(db, taskId);
  const next = { ...existing };

  if (patch.title !== undefined) {
    const title = (patch.title || '').trim();
    if (!title) throw new ValidationError('title cannot be empty');
    next.title = title;
  }
  if (patch.urgency !== undefined) {
    if (!VALID_URGENCY.includes(patch.urgency)) {
      throw new ValidationError(`urgency must be one of ${VALID_URGENCY.join(', ')}`);
    }
    next.urgency = patch.urgency;
  }
  if (patch.dueDate !== undefined) {
    if (patch.dueDate !== null && !isValidIsoDate(patch.dueDate)) {
      throw new ValidationError(`dueDate must be an ISO date (YYYY-MM-DD), got "${patch.dueDate}"`);
    }
    next.dueDate = patch.dueDate;
  }
  if (patch.note !== undefined) {
    next.note = patch.note;
  }
  if (patch.sortOrder !== undefined) {
    if (!Number.isInteger(patch.sortOrder)) throw new ValidationError('sortOrder must be an integer');
    next.sortOrder = patch.sortOrder;
  }
  if (patch.parentId !== undefined) {
    if (patch.parentId !== null) {
      if (patch.parentId === taskId) throw new ValidationError('a task cannot be its own parent');
      const parent = getTask(db, patch.parentId);
      if (!parent) throw new NotFoundError(`no task with id ${patch.parentId}`);
      if (parent.projectId !== existing.projectId) {
        throw new ValidationError('a task can only be reparented within the same quest');
      }
      if (subtreeContains(db, taskId, patch.parentId)) {
        throw new ValidationError('cannot move a task under its own descendant');
      }
    }
    next.parentId = patch.parentId;
  }
  // Deliberately always editable, unlike an invoiced expense's own
  // billable flag (which locks once invoiced) — an invoice line is
  // already a frozen copy by the time it exists, so flipping this
  // afterward changes nothing about any already-issued invoice; it only
  // affects what a *future* draft would bill.
  if (patch.billable !== undefined) {
    next.billable = Boolean(patch.billable);
  }

  db.prepare(
    `UPDATE tasks SET title = ?, urgency = ?, due_date = ?, note = ?, sort_order = ?, parent_id = ?, billable = ?
     WHERE id = ?`
  ).run(
    next.title,
    next.urgency,
    next.dueDate,
    next.note,
    next.sortOrder,
    next.parentId,
    next.billable ? 1 : 0,
    taskId
  );

  return getTask(db, taskId);
}

/**
 * Marks a task done. Logging time is optional here on purpose — the brief
 * treats it as something the user *may* do at completion, not something
 * required — so `hours`/`minutes` may both be left empty. A task completed
 * without time is simply untimed; nothing else in the app requires it
 * retroactively except generating an invoice.
 */
function completeTask(db, taskId, { hours, minutes, note = null } = {}) {
  requireTask(db, taskId);
  const totalMinutes = combineToMinutes(hours, minutes); // null if both empty

  // A SAVEPOINT rather than BEGIN: this needs to stay atomic (the time
  // entry and the status flip land together or not at all) whether it's
  // called standalone or from inside a caller's own already-open
  // transaction — e.g. MCP's create_tasks batch-creating a tree with some
  // nodes pre-marked completed. A plain BEGIN fails outright if a
  // transaction is already open; a SAVEPOINT nests correctly either way.
  db.exec('SAVEPOINT complete_task');
  try {
    if (totalMinutes !== null) {
      db.prepare('INSERT INTO time_entries (task_id, minutes, note) VALUES (?, ?, ?)').run(
        taskId,
        totalMinutes,
        note
      );
    }
    db.prepare(
      `UPDATE tasks SET status = 'done', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?`
    ).run(taskId);
    db.exec('RELEASE SAVEPOINT complete_task');
  } catch (err) {
    db.exec('ROLLBACK TO SAVEPOINT complete_task');
    db.exec('RELEASE SAVEPOINT complete_task');
    throw err;
  }

  return getTask(db, taskId);
}

/**
 * Sets a task's own *unbilled* logged time to exactly this amount — not an
 * addition. Works whether the task is open or done, and never touches
 * status. Only ever deletes/inserts rows where invoice_id IS NULL; a time
 * entry that's already attached to an invoice is permanent and this
 * function can't see it, let alone change it — the same immutability
 * guarantee an issued invoice's own snapshot already has, extended down to
 * the entries that fed it.
 *
 * This exists because completing a task without time (allowed, and common —
 * see the file header) previously had no way back to add it short of
 * reopening and re-completing the task, and even then only ever *added* a
 * new entry on top rather than letting a wrong number be corrected. A done
 * task with zero own time is exactly what invoices.computeDraftLines()
 * refuses to bill, so that gap sat directly on the path to generating an
 * invoice. This is the fix: whatever's unbilled becomes exactly what you
 * say, in either direction, until the moment it's actually billed — at
 * which point it's locked for good.
 */
function setUnbilledTime(db, taskId, { hours, minutes, note = null } = {}) {
  requireTask(db, taskId);
  const totalMinutes = parseTimeToMinutes(hours, minutes);

  // SAVEPOINT, not BEGIN — same reasoning as completeTask: this needs to
  // stay atomic on its own without breaking if a caller ever runs it inside
  // an already-open transaction.
  db.exec('SAVEPOINT set_unbilled_time');
  try {
    db.prepare('DELETE FROM time_entries WHERE task_id = ? AND invoice_id IS NULL').run(taskId);
    if (totalMinutes > 0) {
      db.prepare('INSERT INTO time_entries (task_id, minutes, note) VALUES (?, ?, ?)').run(taskId, totalMinutes, note);
    }
    db.exec('RELEASE SAVEPOINT set_unbilled_time');
  } catch (err) {
    db.exec('ROLLBACK TO SAVEPOINT set_unbilled_time');
    db.exec('RELEASE SAVEPOINT set_unbilled_time');
    throw err;
  }

  return getTask(db, taskId);
}

/**
 * Reopens a done task. Deliberately does not touch time_entries — time
 * already logged stays logged; reopening only clears the completed state.
 */
function reopenTask(db, taskId) {
  requireTask(db, taskId);
  db.prepare(`UPDATE tasks SET status = 'open', completed_at = NULL WHERE id = ?`).run(taskId);
  return getTask(db, taskId);
}

/**
 * Builds the full task tree for a quest, with time rolled up through
 * parents (a parent's totalMinutes includes every descendant's), plus two
 * derived flags used for ranking and display:
 *
 *   - actionable: open, and none of its children are still open — i.e. this
 *     is where the real work is, not a parent waiting on a subtask.
 *   - overdue: open, with a due date in the past.
 *
 * Also rolls up uninvoicedMinutes alongside totalMinutes — the same sum,
 * but only over time_entries not yet attached to an invoice (see
 * schema/004-invoicing.sql). invoices.computeDraftLines() bills against
 * this, not totalMinutes, so a second draft for the same quest can't
 * re-bill time an earlier invoice already covered.
 *
 * unissuedMinutes is a third, similar rollup: uninvoicedMinutes plus any
 * minutes attached to an invoice that's still a draft. A draft is a
 * discardable preview, not proof anything's actually been billed — see
 * isTaskHistorical() below, which is the one thing that reads this field.
 */
function getTaskTree(db, projectId, { now = new Date() } = {}) {
  const rows = db.prepare('SELECT * FROM tasks WHERE project_id = ?').all(projectId);
  const tasks = rows.map(mapTaskRow);

  const ownMinutesByTask = new Map();
  const uninvoicedOwnMinutesByTask = new Map();
  const unissuedOwnMinutesByTask = new Map();
  if (tasks.length > 0) {
    const placeholders = tasks.map(() => '?').join(',');
    const taskIds = tasks.map((t) => t.id);

    const sums = db
      .prepare(
        `SELECT task_id, SUM(minutes) AS total FROM time_entries WHERE task_id IN (${placeholders}) GROUP BY task_id`
      )
      .all(...taskIds);
    for (const row of sums) ownMinutesByTask.set(row.task_id, row.total);

    const uninvoicedSums = db
      .prepare(
        `SELECT task_id, SUM(minutes) AS total FROM time_entries
         WHERE task_id IN (${placeholders}) AND invoice_id IS NULL GROUP BY task_id`
      )
      .all(...taskIds);
    for (const row of uninvoicedSums) uninvoicedOwnMinutesByTask.set(row.task_id, row.total);

    // Same shape as uninvoicedSums above, but a time entry stamped onto a
    // still-draft invoice counts too — createDraftInvoice() stamps
    // invoice_id the moment a draft is created (schema/004-invoicing.sql),
    // well before it's ever issued, so uninvoicedOwnMinutes alone hits zero
    // too early for isTaskHistorical()'s purposes: a draft is a discardable
    // preview, not proof anything's actually been billed. 'void' needs no
    // mention here: voiding an invoice clears the stamps on its time
    // (invoices.voidInvoice, schema/016), so a voided invoice holds no time
    // for this query to see — its work is plain unbilled, same as a deleted
    // draft's, and a task it had graduated to history is active again.
    const unissuedSums = db
      .prepare(
        `SELECT te.task_id, SUM(te.minutes) AS total
           FROM time_entries te
           LEFT JOIN invoices i ON i.id = te.invoice_id
          WHERE te.task_id IN (${placeholders}) AND (te.invoice_id IS NULL OR i.status = 'draft')
          GROUP BY te.task_id`
      )
      .all(...taskIds);
    for (const row of unissuedSums) unissuedOwnMinutesByTask.set(row.task_id, row.total);
  }

  const nodesById = new Map();
  for (const task of tasks) {
    const uninvoicedOwn = uninvoicedOwnMinutesByTask.get(task.id) || 0;
    nodesById.set(task.id, {
      ...task,
      ownMinutes: ownMinutesByTask.get(task.id) || 0,
      uninvoicedOwnMinutes: uninvoicedOwn,
      unissuedOwnMinutes: unissuedOwnMinutesByTask.get(task.id) || 0,
      // A derived value, not a fourth SQL query — billable lives on the
      // task itself, not on time_entries, so this is just "this task's own
      // uninvoiced time, or zero if this task isn't billable." Each node's
      // own contribution depends only on its own flag, never a parent's or
      // child's — see the rollup below and computeDraftLines()'s stamping
      // for why that's the right shape (a non-billable task under a
      // billable parent must not have its time silently bill anyway, and
      // a non-billable parent must not suppress a billable child's time).
      billableUninvoicedOwnMinutes: task.billable ? uninvoicedOwn : 0,
      // Same billable-gating as billableUninvoicedOwnMinutes above, applied
      // to unissuedOwnMinutes instead — isTaskHistorical() below needs this,
      // not the plain unissuedMinutes rollup: a non-billable task's time can
      // never be stamped to an invoice at all (see computeDraftLines()'s and
      // computeFlatDraftLines()'s taskIdsInSubtree filters), so its
      // unissuedOwnMinutes never reaches zero — checking the ungated rollup
      // would keep a done, fully-issued task permanently "active" for as
      // long as it ever had any non-billable time logged anywhere in its
      // subtree, which contradicts "every minute has been billed" (a minute
      // that was never going to be billed can't be the thing blocking that).
      billableUnissuedOwnMinutes: task.billable ? (unissuedOwnMinutesByTask.get(task.id) || 0) : 0,
      totalMinutes: 0,
      uninvoicedMinutes: 0,
      unissuedMinutes: 0,
      billableUninvoicedMinutes: 0,
      billableUnissuedMinutes: 0,
      actionable: false,
      overdue: false,
      children: [],
    });
  }

  const roots = [];
  for (const node of nodesById.values()) {
    if (node.parentId != null && nodesById.has(node.parentId)) {
      nodesById.get(node.parentId).children.push(node);
    } else {
      roots.push(node);
    }
  }

  const sortSiblings = (list) => {
    list.sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);
    for (const node of list) sortSiblings(node.children);
  };
  sortSiblings(roots);

  const today = todayIso(now);
  const finalize = (node) => {
    let total = node.ownMinutes;
    let uninvoicedTotal = node.uninvoicedOwnMinutes;
    let unissuedTotal = node.unissuedOwnMinutes;
    let billableUninvoicedTotal = node.billableUninvoicedOwnMinutes;
    let billableUnissuedTotal = node.billableUnissuedOwnMinutes;
    let anyOpenChild = false;
    for (const child of node.children) {
      finalize(child);
      total += child.totalMinutes;
      uninvoicedTotal += child.uninvoicedMinutes;
      unissuedTotal += child.unissuedMinutes;
      billableUninvoicedTotal += child.billableUninvoicedMinutes;
      billableUnissuedTotal += child.billableUnissuedMinutes;
      if (child.status === 'open') anyOpenChild = true;
    }
    node.totalMinutes = total;
    node.uninvoicedMinutes = uninvoicedTotal;
    node.unissuedMinutes = unissuedTotal;
    node.billableUninvoicedMinutes = billableUninvoicedTotal;
    node.billableUnissuedMinutes = billableUnissuedTotal;
    node.actionable = node.status === 'open' && !anyOpenChild;
    node.overdue = node.status === 'open' && node.dueDate != null && node.dueDate < today;
  };
  for (const root of roots) finalize(root);

  return roots;
}

function flattenTree(nodes, out = []) {
  for (const node of nodes) {
    out.push(node);
    flattenTree(node.children, out);
  }
  return out;
}

/**
 * Adds display-formatted time strings to a task tree (recursively), so
 * every caller that wants to show a tree — the web UI, an MCP tool result —
 * gets the same formatting without re-implementing it. Takes the output of
 * getTaskTree() (or one of its nodes) and returns a new tree; doesn't
 * mutate the input.
 *
 * invoicedMinutes (derived, not stored) is totalMinutes minus
 * uninvoicedMinutes — how much of this task's rolled-up time has already
 * gone out on an invoice. The tavern UI shows uninvoicedMinutes as a task
 * row's primary time (the "active" figure that goes back to zero the
 * moment everything's billed) and invoicedMinutes as a secondary "Billed"
 * note, rather than the all-time total — see HOW-IT-WORKS.md.
 */
function serializeTaskNode(node) {
  const invoicedMinutes = node.totalMinutes - node.uninvoicedMinutes;
  return {
    ...node,
    totalMinutesFormatted: formatMinutes(node.totalMinutes),
    ownMinutesFormatted: formatMinutes(node.ownMinutes),
    uninvoicedMinutesFormatted: formatMinutes(node.uninvoicedMinutes),
    unissuedMinutesFormatted: formatMinutes(node.unissuedMinutes),
    billableUninvoicedMinutesFormatted: formatMinutes(node.billableUninvoicedMinutes),
    billableUnissuedMinutesFormatted: formatMinutes(node.billableUnissuedMinutes),
    invoicedMinutes,
    invoicedMinutesFormatted: formatMinutes(invoicedMinutes),
    children: node.children.map(serializeTaskNode),
  };
}

/**
 * True if this task and every task in its subtree are done, have logged
 * time, and have nothing left that's still just a draft invoice away from
 * being real — the point at which the tavern UI moves a top-level task
 * (and everything under it) out of the active list and into task history,
 * as one unit. A done top-level task with an open subtask, or with any
 * unissued time anywhere in it, stays active — this only ever fires once
 * there is truly nothing left to do, and every minute has actually been
 * issued (or paid — not merely drafted; a voided invoice's time is released,
 * so it counts as unissued again).
 *
 * Deliberately checks billableUnissuedMinutes, not uninvoicedMinutes or
 * plain unissuedMinutes:
 *
 *   - Not uninvoicedMinutes: a draft invoice already stamps
 *     time_entries.invoice_id the moment it's created
 *     (invoices.createDraftInvoice), well before it's ever issued, so
 *     uninvoicedMinutes alone would send a task to history the instant a
 *     draft exists — even though a draft is a freely discardable preview,
 *     not a document that's actually gone out.
 *   - Not plain unissuedMinutes: that counts a non-billable task's time too,
 *     but non-billable time can never be stamped to an invoice at all (see
 *     computeDraftLines()'s and computeFlatDraftLines()'s taskIdsInSubtree
 *     filters in invoices.js), so it would never reach zero — permanently
 *     stranding an otherwise fully-issued task in the active list for as
 *     long as it, or any descendant, ever had non-billable time logged.
 *     billableUnissuedMinutes is the same rollup with a non-billable node's
 *     own contribution forced to zero, so it only ever waits on time that
 *     was actually going to be billed.
 */
function isTaskHistorical(node) {
  return (
    node.status === 'done' &&
    node.totalMinutes > 0 &&
    node.billableUnissuedMinutes === 0 &&
    node.children.every(isTaskHistorical)
  );
}

/**
 * Done tasks with genuinely no time logged anywhere in their own subtree —
 * the backlog `list_untimed_tasks` (MCP) surfaces before an invoice can be
 * generated. Deliberately not restricted to active quests, unlike
 * listActionableTasks: this is an auditing question ("did I log everything
 * before closing this out"), which matters most for a quest that's
 * on_hold or completed, not one still actively being worked.
 *
 * Checks totalMinutes (own + every descendant's, rolled up), not
 * ownMinutes. A parent whose own time is 0 but whose children logged real
 * time is not missing anything — the work happened, it's just tracked at
 * the subtask level, which is completely normal. Checking ownMinutes here
 * was a real bug (present since Phase 2): a parent task marked done with
 * all its actual time on subtasks — the "major task with rolled-up
 * subtask time" shape — was wrongly flagged as untimed, which made
 * computeDraftLines() refuse to generate ANY invoice for the whole quest,
 * even though the UI plainly showed the rolled-up total on that task. For
 * a leaf task (no children), totalMinutes and ownMinutes are the same
 * value, so this changes nothing for the common case — it only fixes
 * parents with timed children.
 *
 * Excludes non-billable tasks: a done, untimed, non-billable task is a
 * completely unremarkable state (there's nothing to log, since nothing
 * about it will ever be billed), not a gap to flag before invoicing — and
 * `computeDraftLines()`'s billable-aware rollup never trips over it either.
 *
 * `topLevelOnly` is what the invoice gate passes: an invoice bills one line
 * per major (top-level) task, with its subtasks' time rolled up into it, so
 * only a major task with nothing at all under it is a real gap on the bill.
 * A done, untimed *subtask* beneath a major task that does have time just
 * means that piece of the work wasn't tracked separately — it can't leave
 * anything off the invoice. The default (every depth) stays as it was for
 * the auditing use above; each result says whether it's a major task, so a
 * caller listing them all can tell which ones actually block invoicing.
 *
 * Excludes flat-fee quests entirely: a flat fee isn't billed by the hour, so
 * a done task with no time on one isn't missing anything — it neither blocks
 * an invoice (computeFlatDraftLines never asks) nor needs logging before the
 * quest is closed out. Should the quest switch to hourly later, its untimed
 * tasks show up here again, since by then they would block an invoice.
 */
function listUntimedTasks(db, { projectId, topLevelOnly = false } = {}) {
  const projects = projectId
    ? [db.prepare("SELECT id, slug, name FROM projects WHERE id = ? AND billing_mode != 'flat'").get(projectId)].filter(
        Boolean
      )
    : db.prepare("SELECT id, slug, name FROM projects WHERE billing_mode != 'flat'").all();

  const results = [];
  for (const project of projects) {
    const tree = getTaskTree(db, project.id);
    // getTaskTree's roots are exactly the top-level tasks.
    for (const node of topLevelOnly ? tree : flattenTree(tree)) {
      if (node.status === 'done' && node.totalMinutes === 0 && node.billable) {
        results.push({
          ...node,
          isMajorTask: node.parentId == null,
          questSlug: project.slug,
          questName: project.name,
        });
      }
    }
  }
  return results;
}

/**
 * Deletes a task and (via ON DELETE CASCADE, schema/001-initial.sql) every
 * subtask and time entry beneath it. Plain and ungated — the brief's "don't
 * delete without permission" restriction is specifically about Claude, so
 * that confirmation gate belongs in the MCP adapter (mcp/tools.js), not
 * here; the web UI has no reason to need the same friction.
 */
function deleteTask(db, taskId) {
  requireTask(db, taskId);
  db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
}

/**
 * Cross-quest (or single-quest) ranked list of actionable tasks — the
 * "what's next" view. Only quests with status 'active' are considered when
 * no projectId is given, so a completed or archived quest's leftovers don't
 * clutter the ranking. Order: most-overdue first, then urgency, then
 * soonest due date, then oldest first.
 */
function listActionableTasks(db, { projectId, now = new Date() } = {}) {
  const projects = projectId
    ? [db.prepare('SELECT id, slug, name FROM projects WHERE id = ?').get(projectId)].filter(Boolean)
    : db.prepare("SELECT id, slug, name FROM projects WHERE status = 'active'").all();

  const today = todayIso(now);
  const results = [];
  for (const project of projects) {
    const tree = getTaskTree(db, project.id, { now });
    for (const node of flattenTree(tree)) {
      if (node.actionable) {
        results.push({ ...node, questSlug: project.slug, questName: project.name });
      }
    }
  }

  const overdueDays = (task) => (task.overdue ? daysBetween(task.dueDate, today) : 0);

  results.sort((a, b) => {
    const overdueDiff = overdueDays(b) - overdueDays(a);
    if (overdueDiff !== 0) return overdueDiff;
    const urgencyDiff = URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency];
    if (urgencyDiff !== 0) return urgencyDiff;
    const dueA = a.dueDate || '9999-12-31';
    const dueB = b.dueDate || '9999-12-31';
    if (dueA !== dueB) return dueA < dueB ? -1 : 1;
    return new Date(a.createdAt) - new Date(b.createdAt);
  });

  return results;
}

module.exports = {
  VALID_URGENCY,
  isValidIsoDate,
  todayIso,
  getTask,
  createTask,
  updateTask,
  completeTask,
  setUnbilledTime,
  reopenTask,
  deleteTask,
  getTaskTree,
  flattenTree,
  serializeTaskNode,
  isTaskHistorical,
  listActionableTasks,
  listUntimedTasks,
};
