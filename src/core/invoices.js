'use strict';

// Invoices, drafted from a quest's logged time and uninvoiced expenses,
// issued with a number from the profile's numbering convention (a counting-
// up counter or a random code — see schema/014-invoice-numbering.sql), and
// immutable from that point on (schema/004-invoicing.sql explains why
// numbering happens at issue time, not draft-creation time). This module is
// the only place that touches invoices/invoice_lines directly — everything
// else (the web API, MCP tools) goes through it.

const crypto = require('node:crypto');
const path = require('node:path');
const tasksCore = require('./tasks');
const expensesCore = require('./expenses');
const clientsCore = require('./clients');
const quests = require('./quests');
const { resolvePaths } = require('./paths');
const { storeContentAddressedFile } = require('./documents');
const { loadBusinessConfig, loadJurisdiction } = require('./config');
const { formatCents } = require('./money');
const { ValidationError, NotFoundError } = require('./errors');

const VALID_STATUSES = ['draft', 'issued', 'paid', 'void'];

function mapInvoiceRow(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    clientId: row.client_id,
    number: row.number,
    status: row.status,
    billingMode: row.billing_mode,
    // 'quest' (one quest) or 'client' (an invoice by client, covering several
    // — see createDraftClientInvoice). `projectId` above is, for a client
    // invoice, only an anchor; invoice_projects says which quests it covers.
    scope: row.scope,
    // source/externalNumber/file* only ever populated for source='uploaded'
    // (see createUploadedInvoice) — a generated invoice's own number lives
    // in `number` above, allocated by issueInvoice(), never here.
    source: row.source,
    externalNumber: row.external_number,
    filePath: row.file_path,
    fileMimeType: row.file_mime_type,
    originalFilename: row.original_filename,
    issueDate: row.issue_date,
    dueDate: row.due_date,
    paidDate: row.paid_date,
    subtotalCents: row.subtotal_cents,
    gstCents: row.gst_cents,
    pstCents: row.pst_cents,
    totalCents: row.total_cents,
    totalCentsFormatted: formatCents(row.total_cents),
    chargeGst: Boolean(row.charge_gst),
    chargePst: Boolean(row.charge_pst),
    createdAt: row.created_at,
  };
}

/** Absolute path to an uploaded invoice's stored file, or null if this isn't one. */
function resolveUploadedInvoiceFilePath(invoice) {
  if (invoice.source !== 'uploaded' || !invoice.filePath) return null;
  return path.join(resolvePaths().outDir, invoice.filePath);
}

function mapLineRow(row) {
  return {
    id: row.id,
    invoiceId: row.invoice_id,
    kind: row.kind,
    description: row.description,
    minutes: row.minutes,
    rateCents: row.rate_cents,
    amountCents: row.amount_cents,
    taxable: Boolean(row.taxable),
    sortOrder: row.sort_order,
    // 0 = a billed line; 1 = an indented itemization row under a quest's line
    // (amount 0, informational — see schema/015-client-invoices.sql).
    level: row.level,
  };
}

function getInvoice(db, id) {
  const row = db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);
  return row ? mapInvoiceRow(row) : null;
}

function requireInvoice(db, id) {
  const invoice = getInvoice(db, id);
  if (!invoice) throw new NotFoundError(`no invoice with id ${id}`);
  return invoice;
}

function getInvoiceLines(db, invoiceId) {
  return db
    .prepare('SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY sort_order, id')
    .all(invoiceId)
    .map(mapLineRow);
}

/**
 * The quests an invoice covers, via invoice_projects — the one place that
 * answers "which quest(s)", since invoices.project_id is only an anchor for an
 * invoice by client. Falls back to that anchor for an invoice somehow missing
 * its join rows, so a render never ends up with no quest name at all.
 */
function getInvoiceQuests(db, invoiceId) {
  const rows = db
    .prepare(
      `SELECT p.id, p.slug, p.name FROM invoice_projects ip
       JOIN projects p ON p.id = ip.project_id
       WHERE ip.invoice_id = ? ORDER BY p.name, p.id`
    )
    .all(invoiceId)
    .map((r) => ({ id: r.id, slug: r.slug, name: r.name }));
  if (rows.length > 0) return rows;
  const anchor = db
    .prepare('SELECT p.id, p.slug, p.name FROM invoices i JOIN projects p ON p.id = i.project_id WHERE i.id = ?')
    .get(invoiceId);
  return anchor ? [{ id: anchor.id, slug: anchor.slug, name: anchor.name }] : [];
}

/**
 * Invoices, newest first with drafts pinned on top (a draft has no issue date
 * yet, and it's the one thing waiting on a decision), then by issue date.
 * Every row also carries `clientName` and `quests` ([{id, slug, name}]) so a
 * caller listing invoices across quests doesn't need a lookup per row.
 *
 * Filters: `projectId` matches every invoice COVERING that quest — through
 * invoice_projects, so an invoice by client shows under each of its quests,
 * with invoices.project_id (the anchor) as a fallback; `clientId`; `status`.
 */
function listInvoices(db, { projectId, clientId, status } = {}) {
  const conditions = [];
  const params = [];
  if (projectId != null) {
    conditions.push(
      `(i.project_id = ? OR EXISTS (SELECT 1 FROM invoice_projects ip WHERE ip.invoice_id = i.id AND ip.project_id = ?))`
    );
    params.push(projectId, projectId);
  }
  if (clientId != null) {
    conditions.push('i.client_id = ?');
    params.push(clientId);
  }
  if (status) {
    conditions.push('i.status = ?');
    params.push(status);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const invoiceRows = db
    .prepare(
      `SELECT i.* FROM invoices i ${where}
       ORDER BY (i.issue_date IS NULL) DESC, i.issue_date DESC, i.created_at DESC, i.id DESC`
    )
    .all(...params);
  if (invoiceRows.length === 0) return [];

  const ids = invoiceRows.map((r) => r.id);
  const marks = ids.map(() => '?').join(',');
  const questsByInvoice = new Map();
  for (const r of db
    .prepare(
      `SELECT ip.invoice_id, p.id, p.slug, p.name FROM invoice_projects ip
       JOIN projects p ON p.id = ip.project_id
       WHERE ip.invoice_id IN (${marks}) ORDER BY p.name, p.id`
    )
    .all(...ids)) {
    if (!questsByInvoice.has(r.invoice_id)) questsByInvoice.set(r.invoice_id, []);
    questsByInvoice.get(r.invoice_id).push({ id: r.id, slug: r.slug, name: r.name });
  }
  const clientIds = [...new Set(invoiceRows.map((r) => r.client_id))];
  const clientNames = new Map(
    db
      .prepare(`SELECT id, name FROM clients WHERE id IN (${clientIds.map(() => '?').join(',')})`)
      .all(...clientIds)
      .map((c) => [c.id, c.name])
  );

  return invoiceRows.map((row) => ({
    ...mapInvoiceRow(row),
    clientName: clientNames.get(row.client_id) ?? null,
    quests: questsByInvoice.get(row.id) ?? [],
  }));
}

/** One invoice with its lines, the quests it covers, and its client's name — null if there's no such invoice. */
function getInvoiceDetail(db, id) {
  const invoice = getInvoice(db, id);
  if (!invoice) return null;
  return {
    ...invoice,
    clientName: clientsCore.getClientById(db, invoice.clientId)?.name ?? null,
    quests: getInvoiceQuests(db, id),
    lines: getInvoiceLines(db, id),
  };
}

/**
 * Why an hourly quest can't be drafted right now: [] when nothing stops it,
 * otherwise one entry per problem, each with a `reason` that reads on its own
 * (an invoice by client lists these quest by quest) and the `message` a
 * single-quest draft throws.
 *
 * - A done-but-untimed *major* (top-level) task, anywhere among the quest's
 *   tasks — not just among those with something to bill. A major task with no
 *   time anywhere under it would otherwise just be silently omitted from the
 *   invoice instead of raising the gap, which is a worse failure than
 *   refusing. Only major tasks gate this: each one is a line on the bill with
 *   its subtasks' time rolled up into it, so a done subtask that has no time
 *   of its own beneath a major task that does can't leave anything off the
 *   invoice, and doesn't block it.
 * - A rate of exactly 0 once there's billable time to charge for. That's a
 *   different situation from "not set yet" — 0 is a valid rate, but billing
 *   real logged time at $0/hr produces a real $0.00 invoice line with nothing
 *   to flag it. A quest that's simply unpriced with nothing logged against it
 *   yet never trips this.
 */
function hourlyBlockers(db, quest, tree, rateOverridesByTaskId = {}) {
  const blockers = [];

  const untimed = tasksCore.listUntimedTasks(db, { projectId: quest.id, topLevelOnly: true });
  if (untimed.length > 0) {
    const titles = untimed.map((t) => `"${t.title}"`).join(', ');
    const reason = `these completed major tasks have no time logged: ${titles}`;
    blockers.push({ reason, message: `cannot generate an invoice — ${reason}` });
  }

  const hasUnpricedWork = tree.some(
    (task) =>
      task.billableUninvoicedMinutes > 0 && (rateOverridesByTaskId[task.id] ?? quest.defaultRateCents) === 0
  );
  if (hasUnpricedWork) {
    const fix = 'set an hourly rate on the quest (or switch it to a flat fee) before invoicing billable work';
    blockers.push({
      reason: `no hourly rate is set — ${fix}`,
      message: `"${quest.name}" has no hourly rate set — ${fix}`,
    });
  }

  return blockers;
}

/**
 * One line per top-level task (rolled-up minutes x rate, rate overridable per
 * task) — the time half of an hourly invoice. Pure: writes nothing. Throws
 * if hourlyBlockers() finds anything wrong. Shared by computeDraftLines (a
 * quest's own invoice) and createDraftClientInvoice (which rolls these up
 * into one line per quest).
 */
function computeTaskLines(db, quest, { rateOverridesByTaskId = {} } = {}) {
  const tree = tasksCore.getTaskTree(db, quest.id);
  const blockers = hourlyBlockers(db, quest, tree, rateOverridesByTaskId);
  if (blockers.length > 0) throw new ValidationError(blockers[0].message);

  const lines = [];
  let sortOrder = 0;

  for (const topLevelTask of tree) {
    // billableUninvoicedMinutes, not uninvoicedMinutes — a non-billable
    // task's own time (own only; a billable descendant under a
    // non-billable parent still counts, and a non-billable descendant
    // under a billable parent still doesn't — see the rollup comment in
    // tasks.getTaskTree()) never bills, no matter where in the subtree it
    // sits. Separately: not totalMinutes either — a task's all-time total
    // would re-bill time an earlier invoice already covered the moment a
    // second draft got created for the same quest. Nothing new logged
    // under a task since the last invoice just means it doesn't appear
    // this time, same as never having been worked at all — not an error
    // either way.
    if (topLevelTask.billableUninvoicedMinutes <= 0) continue;
    const rateCents = rateOverridesByTaskId[topLevelTask.id] ?? quest.defaultRateCents;
    if (!Number.isInteger(rateCents) || rateCents < 0) {
      throw new ValidationError(`rate for task "${topLevelTask.title}" must be a non-negative integer number of cents`);
    }
    // (A rate of exactly 0 with billable time was already refused up front,
    // by hourlyBlockers — it never reaches this line.)
    const amountCents = Math.round((topLevelTask.billableUninvoicedMinutes / 60) * rateCents);
    lines.push({
      kind: 'task',
      description: topLevelTask.title,
      minutes: topLevelTask.billableUninvoicedMinutes,
      rateCents,
      amountCents,
      taxable: true,
      level: 0,
      sortOrder: sortOrder++,
      // Every BILLABLE task in this subtree, so a non-billable task's time
      // is never marked consumed — it stays available to show as unbilled
      // on that task's own row, since this invoice never actually billed
      // it. Consumed by insertDraft, not stored on the line.
      taskIdsInSubtree: tasksCore.flattenTree([topLevelTask])
        .filter((n) => n.billable)
        .map((n) => n.id),
    });
  }

  return lines;
}

/**
 * Computes what a draft invoice's lines would be right now — one line per
 * top-level task (see computeTaskLines), plus one line per not-yet-invoiced
 * billable expense. Pure: writes nothing. createDraftInvoice calls this
 * itself, inside the same transaction that writes the invoice.
 */
function computeDraftLines(db, quest, { rateOverridesByTaskId = {} } = {}) {
  const lines = computeTaskLines(db, quest, { rateOverridesByTaskId });
  lines.push(...buildExpenseLines(db, quest, lines.length));

  const subtotalCents = lines.reduce((sum, line) => sum + line.amountCents, 0);
  return { lines, subtotalCents };
}

/**
 * One line per not-yet-invoiced billable expense, sort-ordered starting
 * from startSortOrder — shared between computeDraftLines (hourly) and
 * computeFlatDraftLines (flat) below, so expenses invoice identically on
 * top of either billing mode and the two paths can't drift apart on this
 * shared behavior. `nameQuest` appends the quest's name to each description —
 * for an invoice by client, where lines from several quests share one table
 * and "Hosting" alone wouldn't say whose hosting it was.
 */
function buildExpenseLines(db, quest, startSortOrder, { nameQuest = false } = {}) {
  const lines = [];
  let sortOrder = startSortOrder;
  for (const expense of expensesCore.listExpenses(db, quest.id, { uninvoicedOnly: true })) {
    if (!expense.billable) continue;
    lines.push({
      kind: 'expense',
      description: nameQuest ? `${expense.description} (${quest.name})` : expense.description,
      minutes: null,
      rateCents: null,
      amountCents: expense.amountCents,
      taxable: expense.taxable,
      sortOrder: sortOrder++,
      expenseId: expense.id, // consumed by createDraftInvoice, not stored on the line itself
    });
  }
  return lines;
}

/**
 * Sibling of computeDraftLines, for a flat-fee quest (quest.billingMode
 * === 'flat'): no per-task time itemization at all. Emits at most one
 * line for the fee itself — billed exactly once per quest, ever, derived
 * from flatFeeConsumed() below rather than a stored flag — plus the same
 * billable-expense lines computeDraftLines gets, since expenses invoice
 * identically on top of a flat fee.
 *
 * Deliberately skips listUntimedTasks() entirely: under a flat fee, time
 * isn't what's being billed, so a done-but-untimed task — or no tasks or
 * time at all — blocks nothing here the way it does for computeDraftLines.
 */
function computeFlatDraftLines(db, quest) {
  const blocker = flatBlocker(quest);
  if (blocker) throw new ValidationError(blocker.message);

  const lines = [];
  const feeLine = buildFlatFeeLine(db, quest, 0);
  if (feeLine) lines.push(feeLine);
  lines.push(...buildExpenseLines(db, quest, lines.length));

  const subtotalCents = lines.reduce((sum, line) => sum + line.amountCents, 0);
  return { lines, subtotalCents };
}

/**
 * Why a flat-fee quest can't be drafted right now, or null — the flat
 * counterpart of hourlyBlockers, same { reason, message } shape. The only
 * thing that stops one is having no fee to bill: setQuestBilling already
 * refuses flat mode without a fee, so this is belt-and-braces against a
 * hand-edited database. Time never comes into it.
 */
function flatBlocker(quest) {
  if (Number.isInteger(quest.flatFeeCents) && quest.flatFeeCents > 0) return null;
  const reason = 'it is set to flat-fee billing but has no fee set — set one before invoicing';
  return { reason, message: `"${quest.name}" is set to flat-fee billing but has no fee set — set one before invoicing` };
}

/**
 * The line that bills a flat-fee quest's fee, or null once the fee is
 * already on an invoice (flatFeeConsumed). Shared by a quest's own flat
 * invoice and an invoice by client, so the fee bills the same way on both.
 *
 * `feeProjectId` is stored on the line (invoice_lines.fee_project_id) and is
 * what flatFeeConsumed looks for — it's how a fee on an invoice by client,
 * whose project_id is only an anchor, still counts as billed.
 *
 * `taskIdsInSubtree` is every billable task in the quest, not just one
 * subtree — a flat fee covers the whole quest, so any time logged on it gets
 * marked billed together, the same way an hourly line's taskIdsInSubtree
 * covers its own subtree. Tasks with no time logged are harmless to include:
 * the stamping UPDATE only ever touches rows that actually exist.
 */
function buildFlatFeeLine(db, quest, sortOrder) {
  if (flatFeeConsumed(db, quest.id)) return null;
  const billableTaskIds = tasksCore
    .flattenTree(tasksCore.getTaskTree(db, quest.id))
    .filter((n) => n.billable)
    .map((n) => n.id);
  return {
    kind: 'task',
    description: `${quest.name} — project fee`,
    minutes: null,
    rateCents: null,
    amountCents: quest.flatFeeCents,
    taxable: true,
    level: 0,
    sortOrder,
    feeProjectId: quest.id,
    taskIdsInSubtree: billableTaskIds,
  };
}

/**
 * True once this quest's flat fee has already been billed — a fee line for
 * it (invoice_lines.fee_project_id, schema/017) on any invoice that isn't
 * void, whether that's the quest's own invoice or an invoice by client.
 * Derived, never stored, matching this codebase's rule that "already
 * consumed" always comes from real rows, never a boolean flag (the same
 * reasoning tasks.js's unissuedMinutes rollup applies to time). A draft
 * counts too, so a second draft can't be created to double-bill the same
 * fee while the first is still sitting there undecided — deleting that
 * draft frees the fee back up automatically, since its lines simply stop
 * existing. Voiding frees it too, deliberately: void-and-reissue is this
 * app's documented way to fix a mistaken invoice (see voidInvoice), and a
 * flat fee that stayed permanently "consumed" after its only invoice was
 * voided would make that fee unbillable forever. voidInvoice releases the
 * time the fee line stamped as well, the same as it does for hourly lines,
 * so the whole quest is billable again.
 */
function flatFeeConsumed(db, questId) {
  const { n } = db
    .prepare(
      `SELECT COUNT(*) AS n FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
       WHERE l.fee_project_id = ? AND i.status != 'void'`
    )
    .get(questId);
  return n > 0;
}

function computeTax(subtaxableCents, ratePercent) {
  return Math.round((subtaxableCents * ratePercent) / 100);
}

/**
 * Business config + jurisdiction + which taxes this draft charges. Loaded
 * before any transaction opens (it reads files, and throws a ValidationError
 * if the business config isn't set up yet). chargeGst/chargePst default to
 * the jurisdiction's own defaults (both false for ca-bc — see
 * config/jurisdictions/ca-bc.js) rather than true, matching the brief:
 * GST/PST are optional extras the user turns on, not an assumed default.
 */
function loadTaxSetup({ chargeGst, chargePst } = {}) {
  const businessConfig = loadBusinessConfig();
  const jurisdiction = loadJurisdiction(businessConfig.jurisdiction);
  const gstTax = jurisdiction.taxes.find((t) => t.code === 'GST');
  const pstTax = jurisdiction.taxes.find((t) => t.code === 'PST');
  return {
    gstTax,
    pstTax,
    willChargeGst: chargeGst ?? gstTax?.defaultOn ?? false,
    willChargePst: chargePst ?? pstTax?.defaultOn ?? false,
  };
}

/**
 * The one place a draft invoice gets written, for a quest's own invoice and
 * an invoice by client alike. `compute()` returns { lines, subtotalCents,
 * projectIds } — the quests the invoice covers — and is called INSIDE the
 * transaction, on purpose.
 *
 * Why inside: the lines are built from time and expenses that aren't yet on
 * any invoice, and the stamps further down mark that same time as taken. If
 * the lines were computed first and the transaction opened after, two
 * processes (the tavern web server and the MCP server are separate ones) could
 * both read the same unbilled time, and the second's stamp — which only
 * touches rows still unstamped — would quietly stamp nothing while its lines
 * went on billing those minutes again. Computing inside means the whole read
 * belongs to one snapshot: if another process commits an overlapping invoice
 * in the meantime, this one's first write fails (SQLITE_BUSY) and rolls back,
 * instead of double-billing.
 *
 * Two more guards on the same hazard: an expense is stamped only if it's still
 * unstamped (and exactly one row must change), and for an hourly invoice the
 * minutes stamped onto the invoice must equal the minutes on its billed lines.
 * Either one failing is a bug or a race, never a normal outcome, so it throws
 * a plain Error and rolls everything back.
 *
 * SAVEPOINT, not BEGIN: this needs to stay atomic (the invoice row, its
 * lines, and every stamp land together or not at all) whether it's called
 * standalone or from inside a caller's own already-open transaction — the same
 * reasoning as tasks.completeTask (see HOW-IT-WORKS.md). issueInvoice below is
 * different: BEGIN IMMEDIATE there is deliberately the outermost transaction,
 * since acquiring the write lock immediately is the whole point of that one.
 */
function insertDraft(db, { clientId, scope, billingMode, tax, compute }) {
  db.exec('SAVEPOINT create_draft_invoice');
  try {
    const computed = compute();
    const { lines, subtotalCents, projectIds } = computed;
    // An invoice by client decides its own mode from what it ended up billing
    // (see createDraftClientInvoice); a quest's own invoice takes the quest's.
    const resolvedBillingMode = computed.billingMode ?? billingMode;

    const taxableCents = lines.filter((l) => l.taxable).reduce((sum, l) => sum + l.amountCents, 0);
    const gstCents = tax.willChargeGst ? computeTax(taxableCents, tax.gstTax.ratePercent) : 0;
    const pstCents = tax.willChargePst ? computeTax(taxableCents, tax.pstTax.ratePercent) : 0;
    const totalCents = subtotalCents + gstCents + pstCents;

    // invoices.project_id is required (see schema/015); for a client invoice
    // it's an anchor — the lowest-id quest covered. invoice_projects is the
    // real answer to "which quests".
    const anchorProjectId = Math.min(...projectIds);
    const result = db
      .prepare(
        `INSERT INTO invoices
           (project_id, client_id, scope, status, billing_mode, subtotal_cents, gst_cents, pst_cents, total_cents, charge_gst, charge_pst)
         VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        anchorProjectId,
        clientId,
        scope,
        resolvedBillingMode,
        subtotalCents,
        gstCents,
        pstCents,
        totalCents,
        tax.willChargeGst ? 1 : 0,
        tax.willChargePst ? 1 : 0
      );
    const invoiceId = result.lastInsertRowid;

    for (const projectId of projectIds) {
      db.prepare('INSERT INTO invoice_projects (invoice_id, project_id) VALUES (?, ?)').run(invoiceId, projectId);
    }

    for (const line of lines) {
      db.prepare(
        `INSERT INTO invoice_lines (invoice_id, kind, description, minutes, rate_cents, amount_cents, taxable, sort_order, level, fee_project_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        invoiceId,
        line.kind,
        line.description,
        line.minutes,
        line.rateCents,
        line.amountCents,
        line.taxable ? 1 : 0,
        line.sortOrder,
        line.level ?? 0,
        line.feeProjectId ?? null
      );

      if (line.expenseId) {
        const stamped = db
          .prepare('UPDATE expenses SET invoice_id = ? WHERE id = ? AND invoice_id IS NULL')
          .run(invoiceId, line.expenseId);
        if (stamped.changes !== 1) {
          throw new Error(`expense ${line.expenseId} was already on another invoice — refusing to bill it twice`);
        }
      }
      if (line.taskIdsInSubtree) {
        const placeholders = line.taskIdsInSubtree.map(() => '?').join(',');
        db.prepare(
          `UPDATE time_entries SET invoice_id = ? WHERE task_id IN (${placeholders}) AND invoice_id IS NULL`
        ).run(invoiceId, ...line.taskIdsInSubtree);
      }
    }

    // Every minute stamped onto this invoice must be a minute one of its
    // lines bills. Time on a flat-fee quest is the exception: its fee line
    // stamps whatever time the quest has (so it isn't offered again later)
    // but bills a fee, not minutes, so that time is left out of the count —
    // which is also what lets a fee and hourly lines share an invoice by
    // client. Level-1 itemization rows are excluded too: they repeat minutes
    // already counted on their quest's line.
    const feeProjectIds = lines.filter((l) => l.feeProjectId != null).map((l) => l.feeProjectId);
    const stampedMinutes = db
      .prepare(
        `SELECT COALESCE(SUM(te.minutes), 0) AS m FROM time_entries te JOIN tasks t ON t.id = te.task_id
         WHERE te.invoice_id = ? AND t.project_id NOT IN (${feeProjectIds.map(() => '?').join(',')})`
      )
      .get(invoiceId, ...feeProjectIds).m;
    const billedMinutes = db
      .prepare("SELECT COALESCE(SUM(minutes), 0) AS m FROM invoice_lines WHERE invoice_id = ? AND level = 0 AND kind = 'task'")
      .get(invoiceId).m;
    if (stampedMinutes !== billedMinutes) {
      throw new Error(
        `invoice would bill ${billedMinutes} minutes but only ${stampedMinutes} were marked as billed — ` +
          'refusing to save a draft that could bill the same time twice'
      );
    }

    db.exec('RELEASE SAVEPOINT create_draft_invoice');
    return getInvoice(db, invoiceId);
  } catch (err) {
    db.exec('ROLLBACK TO SAVEPOINT create_draft_invoice');
    db.exec('RELEASE SAVEPOINT create_draft_invoice');
    throw err;
  }
}

/**
 * Creates a draft invoice for one quest. The quest needs invoicing turned on
 * and a client linked first — there's nowhere else for that to come from.
 */
function createDraftInvoice(db, quest, { rateOverridesByTaskId = {}, chargeGst, chargePst } = {}) {
  // Checked before clientId, and entirely separate from computeDraftLines'
  // own $0-rate refusal: a quest can independently be
  // invoiceable-and-unpriced or non-invoiceable-and-priced. This is the
  // more fundamental of the two guards — no point telling someone to link a
  // client for a quest that can never be invoiced at all.
  if (!quest.invoiceable) {
    throw new ValidationError(`"${quest.name}" has invoicing turned off — turn it on in the quest's settings first`);
  }
  if (!quest.clientId) {
    throw new ValidationError(`"${quest.name}" has no client linked yet — link one before invoicing it`);
  }

  return insertDraft(db, {
    clientId: quest.clientId,
    scope: 'quest',
    billingMode: quest.billingMode,
    tax: loadTaxSetup({ chargeGst, chargePst }),
    compute() {
      const { lines, subtotalCents } =
        quest.billingMode === 'flat'
          ? computeFlatDraftLines(db, quest)
          : computeDraftLines(db, quest, { rateOverridesByTaskId });
      if (lines.length === 0) {
        const reason =
          quest.billingMode === 'flat'
            ? 'the flat fee has already been invoiced and there are no new billable expenses'
            : 'no logged time or billable expenses';
        throw new ValidationError(`nothing to invoice for "${quest.name}" yet — ${reason}`);
      }
      return { lines, subtotalCents, projectIds: [quest.id] };
    },
  });
}

/**
 * Creates a draft invoice BY CLIENT: every invoiceable quest linked to the
 * client (archived ones included) billed on one invoice, plus those quests'
 * unbilled billable expenses.
 *
 * - An hourly quest gets one line — its name, its total unbilled time, its own
 *   rate — instead of one line per major task. With `itemizeTasks`, that line
 *   is followed by an indented row per major task showing its time (level 1,
 *   amount 0, so the totals are identical either way — the quest line is
 *   rounded once, from its total minutes, whichever way it's shown).
 * - A flat-fee quest gets its project-fee line, the same one its own invoice
 *   would carry (buildFlatFeeLine), if the fee hasn't been billed yet. No time
 *   is needed for that — a flat fee isn't billed by the hour — and
 *   `itemizeTasks` doesn't apply to it. Once the fee is on an invoice, the
 *   quest only shows up again for new billable expenses.
 *
 * The invoice's billing mode follows what it bills: 'hourly' if any line bills
 * time, 'flat' if it bills only flat fees (and maybe expenses) — so an invoice
 * of nothing but fees renders without empty Time and Rate columns.
 *
 * Quests it leaves out are reported in `skippedQuests` (name and reason), not
 * silently dropped: ones with invoicing turned off, and ones with nothing to
 * bill yet.
 *
 * A quest it WOULD bill but can't — a done major task with no time logged, or
 * billable time at a $0 rate, on an hourly quest; no fee set on a flat one —
 * is the opposite case: dropping it would hand the client an invoice that
 * quietly omits real work. So every such problem, across all the quests,
 * comes back in a single refusal, and nothing is written.
 *
 * Time and expenses are stamped onto the invoice exactly as for a quest's own
 * (see insertDraft) — each task's rolled-up time, once, so billing a client
 * twice finds nothing new the second time.
 */
function createDraftClientInvoice(db, client, { itemizeTasks = false, chargeGst, chargePst } = {}) {
  if (typeof itemizeTasks !== 'boolean') throw new ValidationError('itemizeTasks must be true or false');

  const linked = quests.listQuestsByClient(db, client.id);
  if (linked.length === 0) {
    throw new ValidationError(`"${client.name}" has no quests linked yet — link a quest to this client first`);
  }

  const skippedQuests = [];
  const skip = (quest, reason) => skippedQuests.push({ id: quest.id, slug: quest.slug, name: quest.name, reason });

  const invoice = insertDraft(db, {
    clientId: client.id,
    scope: 'client',
    billingMode: 'hourly',
    tax: loadTaxSetup({ chargeGst, chargePst }),
    compute() {
      const eligible = [];
      for (const quest of linked) {
        if (!quest.invoiceable) skip(quest, 'invoicing is turned off for it');
        else eligible.push(quest);
      }

      const problems = [];
      for (const quest of eligible) {
        const reasons =
          quest.billingMode === 'flat'
            ? [flatBlocker(quest)].filter(Boolean).map((b) => b.reason)
            : hourlyBlockers(db, quest, tasksCore.getTaskTree(db, quest.id)).map((b) => b.reason);
        if (reasons.length > 0) problems.push(`"${quest.name}": ${reasons.join(' and ')}`);
      }
      if (problems.length > 0) {
        throw new ValidationError(`cannot generate an invoice for "${client.name}" yet — ${problems.join('; ')}`);
      }

      const lines = [];
      const covered = [];
      let sortOrder = 0;
      for (const quest of eligible) {
        const expenseLines = buildExpenseLines(db, quest, 0, { nameQuest: true });

        if (quest.billingMode === 'flat') {
          const feeLine = buildFlatFeeLine(db, quest, 0);
          if (!feeLine && expenseLines.length === 0) {
            skip(quest, 'its flat fee is already invoiced and there are no new billable expenses');
            continue;
          }
          covered.push(quest);
          if (feeLine) lines.push({ ...feeLine, sortOrder: sortOrder++ });
          for (const expenseLine of expenseLines) lines.push({ ...expenseLine, level: 0, sortOrder: sortOrder++ });
          continue;
        }

        const taskLines = computeTaskLines(db, quest);
        if (taskLines.length === 0 && expenseLines.length === 0) {
          skip(quest, 'nothing to bill yet');
          continue;
        }
        covered.push(quest);

        if (taskLines.length > 0) {
          const minutes = taskLines.reduce((sum, l) => sum + l.minutes, 0);
          lines.push({
            kind: 'task',
            description: quest.name,
            minutes,
            rateCents: quest.defaultRateCents,
            amountCents: Math.round((minutes / 60) * quest.defaultRateCents),
            taxable: true,
            level: 0,
            sortOrder: sortOrder++,
            taskIdsInSubtree: taskLines.flatMap((l) => l.taskIdsInSubtree),
          });
          if (itemizeTasks) {
            for (const taskLine of taskLines) {
              lines.push({
                kind: 'task',
                description: taskLine.description,
                minutes: taskLine.minutes,
                rateCents: null,
                amountCents: 0,
                taxable: true,
                level: 1,
                sortOrder: sortOrder++,
              });
            }
          }
        }
        for (const expenseLine of expenseLines) lines.push({ ...expenseLine, level: 0, sortOrder: sortOrder++ });
      }

      if (lines.length === 0) {
        throw new ValidationError(
          `nothing to invoice for "${client.name}" yet — no logged time, unbilled flat fees or billable expenses ` +
            'on its invoiceable quests'
        );
      }
      const billsTime = lines.some((l) => l.kind === 'task' && l.minutes != null);
      const billsFee = lines.some((l) => l.feeProjectId != null);
      const subtotalCents = lines.reduce((sum, line) => sum + line.amountCents, 0);
      return {
        lines,
        subtotalCents,
        projectIds: covered.map((q) => q.id),
        billingMode: billsFee && !billsTime ? 'flat' : 'hourly',
      };
    },
  });

  return { ...invoice, skippedQuests };
}

/**
 * Records an invoice created and sent outside Turnbase entirely — the
 * real document already exists somewhere else; this just files a copy and
 * logs it for the tax register. Unlike createDraftInvoice, there's no
 * draft stage: it writes status='issued' immediately, with no
 * invoice_lines and no snapshot_json, since there's nothing generated
 * here to freeze or render (issueInvoice() and getRenderData() both
 * refuse on source='uploaded' for exactly that reason — see below; the
 * stored file is served directly instead, via the download route).
 *
 * issueDate is required, not defaulted to today the way createDraftInvoice
 * defaults it at issue time — an uploaded invoice with no issue date would
 * be invisible to tax.invoiceRegister()'s date-windowed query, silently
 * dropping it from the tax year it actually belongs to. externalNumber is
 * required for the same reason a generated invoice always has `number` by
 * the time anything displays it: the tavern UI's invoice list and the tax
 * register both need *something* to show as this invoice's own identifier,
 * and an uploaded invoice never gets one allocated by issueInvoice().
 *
 * subtotalCents/gstCents/pstCents/totalCents are independent inputs, not
 * derived from each other the way createDraftInvoice computes totalCents
 * — the real document's own numbers are authoritative here, and this
 * app doesn't model everything that could make a real invoice's total not
 * equal subtotal+tax (a discount, a rounding convention from whatever
 * produced it). totalCents defaults to the sum of the other three only
 * when it isn't given explicitly.
 */
function createUploadedInvoice(
  db,
  quest,
  { file, externalNumber, issueDate, subtotalCents = 0, gstCents = 0, pstCents = 0, totalCents } = {}
) {
  // Same guard as createDraftInvoice, checked before clientId for the same
  // reason — an uploaded invoice is still an invoice for this quest, so
  // "invoicing turned off" applies to it too, not just generated ones.
  if (!quest.invoiceable) {
    throw new ValidationError(`"${quest.name}" has invoicing turned off — turn it on in the quest's settings first`);
  }
  if (!quest.clientId) {
    throw new ValidationError(`"${quest.name}" has no client linked yet — link one before recording an invoice for it`);
  }
  if (!file || !file.data || !file.data.length) {
    throw new ValidationError('an uploaded invoice needs file data');
  }
  const trimmedExternalNumber = (externalNumber || '').trim();
  if (!trimmedExternalNumber) {
    throw new ValidationError('an uploaded invoice needs its own (external) invoice number');
  }
  if (!issueDate || !tasksCore.isValidIsoDate(issueDate)) {
    throw new ValidationError('an uploaded invoice needs a valid issue date');
  }
  for (const [label, value] of [
    ['subtotalCents', subtotalCents],
    ['gstCents', gstCents],
    ['pstCents', pstCents],
  ]) {
    if (!Number.isInteger(value) || value < 0) {
      throw new ValidationError(`${label} must be a non-negative integer number of cents`);
    }
  }
  const resolvedTotalCents = totalCents ?? subtotalCents + gstCents + pstCents;
  if (!Number.isInteger(resolvedTotalCents) || resolvedTotalCents < 0) {
    throw new ValidationError('totalCents must be a non-negative integer number of cents');
  }

  const filePath = storeContentAddressedFile(resolvePaths().outDir, 'invoices', file);

  const result = db
    .prepare(
      `INSERT INTO invoices
         (project_id, client_id, status, source, external_number, issue_date,
          subtotal_cents, gst_cents, pst_cents, total_cents,
          file_path, file_mime_type, original_filename)
       VALUES (?, ?, 'issued', 'uploaded', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      quest.id,
      quest.clientId,
      trimmedExternalNumber,
      issueDate,
      subtotalCents,
      gstCents,
      pstCents,
      resolvedTotalCents,
      filePath,
      file.mimeType || 'application/octet-stream',
      file.originalFilename || path.basename(filePath)
    );

  // Every invoice has a row here, an uploaded one included — listInvoices
  // and deleteQuest answer "which quest" through this table. (Both also match
  // invoices.project_id, so the invoice stays visible and protected even if
  // this second statement were ever to be lost.)
  db.prepare('INSERT INTO invoice_projects (invoice_id, project_id) VALUES (?, ?)').run(
    result.lastInsertRowid,
    quest.id
  );

  return getInvoice(db, result.lastInsertRowid);
}

/**
 * Only ever a draft — issued invoices are numbered, permanent records.
 * Uploaded invoices are the one exception: see the branch below.
 */
function deleteInvoice(db, id) {
  const invoice = requireInvoice(db, id);
  // The "issued is permanent" rule two lines down protects Turnbase's own
  // gapless numbering and frozen snapshot — an uploaded invoice has
  // neither (see createUploadedInvoice), so there's nothing that rule is
  // actually guarding for one, at any status. The stored file itself is
  // left on disk, same as lore.deleteLore never sweeping its own files.
  if (invoice.source === 'uploaded') {
    db.prepare('DELETE FROM invoices WHERE id = ?').run(id);
    return;
  }
  if (invoice.status !== 'draft') {
    throw new ValidationError('only a draft invoice can be deleted — an issued one is a permanent record');
  }
  // Freed expenses/time go back to being offered on the next draft, rather
  // than staying silently attached to an invoice that no longer exists.
  db.prepare('UPDATE expenses SET invoice_id = NULL WHERE invoice_id = ?').run(id);
  db.prepare('UPDATE time_entries SET invoice_id = NULL WHERE invoice_id = ?').run(id);
  db.prepare('DELETE FROM invoices WHERE id = ?').run(id);
}

// ---------------------------------------------------------------- numbering
//
// The convention (schema/014-invoice-numbering.sql): 'increment' counts up
// from one never-resetting counter as "<prefix>NNNN"; 'random' issues
// "<prefix>" + a random 4-character A-Z0-9 code. Allocation only ever
// happens inside issueInvoice's BEGIN IMMEDIATE, so two processes can't read
// the same "last used" and hand out the same number.

const NUMBER_MODES = ['increment', 'random'];
const MAX_NUMBER_START = 99999999;
const MAX_NUMBER_PREFIX_LENGTH = 20;
const RANDOM_CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const RANDOM_CODE_LENGTH = 4;
const RANDOM_CODE_ATTEMPTS = 50;
const SKIP_TAKEN_ATTEMPTS = 1000;

function padNumber(n) {
  return String(n).padStart(4, '0');
}

function readNumberingRow(db) {
  const row = db
    .prepare('SELECT number_mode, number_start, number_prefix FROM invoice_settings WHERE id = 1')
    .get();
  // The migration seeds this row, so it's always there; defaulting anyway
  // means a hand-damaged database still issues invoices rather than failing
  // every one of them.
  return {
    mode: row?.number_mode ?? 'increment',
    startFrom: row?.number_start ?? 0,
    prefix: row?.number_prefix ?? '',
  };
}

/**
 * The highest increment-convention sequence issued so far. Only rows with a
 * NULL number_year count: legacy "2026-005" invoices carry a year (and the
 * counter must not continue from them), random ones carry no sequence at
 * all, and drafts/uploaded invoices carry neither. A voided invoice still
 * has its row, so its number is never reused.
 */
function lastUsedSequence(db) {
  return db
    .prepare('SELECT COALESCE(MAX(number_sequence), 0) AS n FROM invoices WHERE number_year IS NULL')
    .get().n;
}

/**
 * The saved numbering convention, plus what a caller needs to show "the next
 * invoice will be numbered …": lastUsedSequence, and nextNumberPreview (null
 * in random mode — there's nothing to predict). The preview is the number
 * issueInvoice would allocate right now, apart from the vanishingly rare case
 * where that exact string is already taken and the allocator skips ahead.
 */
function getNumberingSettings(db) {
  const settings = readNumberingRow(db);
  const lastUsed = lastUsedSequence(db);
  return {
    ...settings,
    lastUsedSequence: lastUsed,
    nextNumberPreview:
      settings.mode === 'increment'
        ? `${settings.prefix}${padNumber(Math.max(settings.startFrom, lastUsed) + 1)}`
        : null,
  };
}

function parseStartFrom(value) {
  let number = value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return 0; // a cleared field means the default, 0000
    if (!/^\d+$/.test(trimmed)) throw new ValidationError('start-from must be digits only, e.g. 0000');
    number = Number(trimmed);
  }
  if (!Number.isInteger(number) || number < 0 || number > MAX_NUMBER_START) {
    throw new ValidationError(`start-from must be a whole number from 0 to ${MAX_NUMBER_START}`);
  }
  return number;
}

/**
 * Saves the convention. Omitted fields keep their stored value, so a caller
 * can change just the mode; everything given is validated before anything is
 * written. Changing it never touches an invoice already issued.
 */
function saveNumberingSettings(db, { mode, startFrom, prefix } = {}) {
  const stored = readNumberingRow(db);
  const next = {
    mode: mode ?? stored.mode,
    startFrom: startFrom === undefined || startFrom === null ? stored.startFrom : parseStartFrom(startFrom),
    prefix: prefix ?? stored.prefix,
  };

  if (!NUMBER_MODES.includes(next.mode)) {
    throw new ValidationError(`numbering mode must be one of ${NUMBER_MODES.join(', ')}`);
  }
  if (typeof next.prefix !== 'string') throw new ValidationError('the invoice number prefix must be text');
  next.prefix = next.prefix.trim();
  if (next.prefix.length > MAX_NUMBER_PREFIX_LENGTH) {
    throw new ValidationError(`the invoice number prefix can be at most ${MAX_NUMBER_PREFIX_LENGTH} characters`);
  }
  if (/[\u0000-\u001f\u007f]/.test(next.prefix)) {
    throw new ValidationError('the invoice number prefix cannot contain control characters');
  }

  db.prepare(
    `INSERT INTO invoice_settings (id, number_mode, number_start, number_prefix) VALUES (1, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       number_mode = excluded.number_mode,
       number_start = excluded.number_start,
       number_prefix = excluded.number_prefix`
  ).run(next.mode, next.startFrom, next.prefix);

  return getNumberingSettings(db);
}

/**
 * A random 4-character A-Z0-9 code with at least one letter. An all-digit
 * code ("0042") would be indistinguishable from a counter number, and could
 * land on a number the counter later reaches; excluding them (about 0.6% of
 * codes) means the two conventions can never collide, so the counter stays
 * gapless however often the mode is switched.
 */
function randomInvoiceCode() {
  for (;;) {
    let code = '';
    for (let i = 0; i < RANDOM_CODE_LENGTH; i++) {
      code += RANDOM_CODE_ALPHABET[crypto.randomInt(RANDOM_CODE_ALPHABET.length)];
    }
    if (/[A-Z]/.test(code)) return code;
  }
}

/**
 * Picks the number for the invoice being issued: { number, sequence }
 * (sequence is null for a random number). Must run inside issueInvoice's
 * BEGIN IMMEDIATE. Both conventions also skip any number string that's
 * already taken, as a backstop — UNIQUE(number) would otherwise turn a
 * collision into an error that repeats on every attempt, forever.
 * `randomCode` is a test seam; production always uses randomInvoiceCode.
 */
function allocateNumber(db, settings, { randomCode = randomInvoiceCode } = {}) {
  const taken = db.prepare('SELECT 1 FROM invoices WHERE number = ?');

  if (settings.mode === 'random') {
    for (let attempt = 0; attempt < RANDOM_CODE_ATTEMPTS; attempt++) {
      const number = `${settings.prefix}${randomCode()}`;
      if (!taken.get(number)) return { number, sequence: null };
    }
    throw new ValidationError(
      'could not find an unused random invoice number — try again, or switch the numbering to counting up'
    );
  }

  let sequence = Math.max(settings.startFrom, lastUsedSequence(db)) + 1;
  for (let attempt = 0; attempt < SKIP_TAKEN_ATTEMPTS; attempt++, sequence++) {
    const number = `${settings.prefix}${padNumber(sequence)}`;
    if (!taken.get(number)) return { number, sequence };
  }
  throw new ValidationError('could not find an unused invoice number — check the numbering settings');
}

/**
 * Issues a draft: allocates its number from the profile's numbering
 * convention inside a BEGIN IMMEDIATE transaction (checked against two real
 * processes racing — test/invoice-numbering.test.js), freezes a full render
 * snapshot, and flips status to 'issued'. Nothing about this invoice — its
 * lines, its totals, who it says it's for — can change after this call
 * returns.
 */
function issueInvoice(db, id, { issueDate, dueDate, randomCode } = {}) {
  const invoice = requireInvoice(db, id);
  // Would already fail below (an uploaded invoice is never 'draft'), but
  // with a message that reads as though Turnbase issued it — this one
  // says what's actually true instead: there's no generated number to
  // allocate for a document that already exists outside this app.
  if (invoice.source === 'uploaded') {
    throw new ValidationError('an uploaded invoice is already issued — there is no generated number to allocate for it');
  }
  if (invoice.status !== 'draft') {
    throw new ValidationError(`invoice ${id} is already ${invoice.status}, not a draft`);
  }

  const businessConfig = loadBusinessConfig();
  const jurisdiction = loadJurisdiction(businessConfig.jurisdiction);
  const coveredQuests = getInvoiceQuests(db, id);
  const client = clientsCore.getClientById(db, invoice.clientId);
  const lines = getInvoiceLines(db, id);

  const resolvedIssueDate = issueDate || tasksCore.todayIso();
  const resolvedDueDate = dueDate || addDays(resolvedIssueDate, businessConfig.paymentTermsDays);

  db.exec('BEGIN IMMEDIATE');
  try {
    // The status checked at the top of this function was read before this
    // transaction took the write lock, so another process could have issued
    // or deleted this same draft in between. Re-checked now that nothing else
    // can write.
    const current = db.prepare('SELECT status FROM invoices WHERE id = ?').get(id);
    if (!current || current.status !== 'draft') {
      throw new ValidationError(`invoice ${id} is ${current ? current.status : 'no longer there'}, not a draft`);
    }

    const { number, sequence } = allocateNumber(db, readNumberingRow(db), { randomCode });

    const snapshot = {
      number,
      issueDate: resolvedIssueDate,
      dueDate: resolvedDueDate,
      business: businessConfig,
      // `quest` is the older single-quest field, kept for anything still
      // reading it (it's the first covered quest for an invoice by client).
      quest: { name: coveredQuests[0]?.name },
      // The renderer's "Services Rendered for" line only appears when this
      // array exists, so a snapshot frozen before it did (see
      // renderInvoiceHtml) still renders exactly as it was sent. One entry
      // per quest the invoice covers.
      quests: coveredQuests.map((q) => ({ name: q.name })),
      client,
      lines,
      subtotalCents: invoice.subtotalCents,
      gstCents: invoice.gstCents,
      pstCents: invoice.pstCents,
      totalCents: invoice.totalCents,
      chargeGst: invoice.chargeGst,
      chargePst: invoice.chargePst,
      gstRatePercent: jurisdiction.taxes.find((t) => t.code === 'GST')?.ratePercent,
      pstRatePercent: jurisdiction.taxes.find((t) => t.code === 'PST')?.ratePercent,
    };

    // number_year stays NULL on purpose: it marks the legacy per-year
    // convention, and the increment counter is identified by NULL (see
    // lastUsedSequence and the partial index in schema/014).
    const result = db
      .prepare(
        `UPDATE invoices
         SET number = ?, number_year = NULL, number_sequence = ?, status = 'issued',
             issue_date = ?, due_date = ?, snapshot_json = ?
         WHERE id = ? AND status = 'draft'`
      )
      .run(number, sequence, resolvedIssueDate, resolvedDueDate, JSON.stringify(snapshot), id);
    if (result.changes !== 1) {
      throw new Error(`issuing invoice ${id} changed ${result.changes} rows — expected exactly 1`);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return getInvoice(db, id);
}

function addDays(isoDate, days) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function markPaid(db, id, { paidDate } = {}) {
  const invoice = requireInvoice(db, id);
  if (invoice.status !== 'issued') {
    throw new ValidationError(`invoice ${invoice.number || id} is ${invoice.status}, not issued — can't mark it paid`);
  }
  // "AND status = 'issued'" repeats the check above inside the write, for the
  // reason voidInvoice explains: the invoice may have been voided (and its work
  // released for re-billing) between the read and this write, and a paid
  // invoice whose work is also up for billing again is a double charge.
  const result = db
    .prepare("UPDATE invoices SET status = 'paid', paid_date = ? WHERE id = ? AND status = 'issued'")
    .run(paidDate || tasksCore.todayIso(), id);
  if (result.changes !== 1) {
    throw new ValidationError(`invoice ${invoice.number || id} changed while it was being marked paid — reload and check its status`);
  }
  return getInvoice(db, id);
}

/**
 * Voids an issued invoice that hasn't been paid. The record stays,
 * permanently, for the audit trail — its number (never reused), its lines and
 * its frozen snapshot are untouched. What does NOT stay is its claim on the
 * work: the time and expenses it billed, on every quest it covers, go back to
 * unbilled in the same step, so the mistake can be fixed where it came from (a
 * rate, a logged time, a task) and a new invoice generated. That is what
 * "void and reissue" has to mean to be a fix at all; before schema/016 the
 * work stayed stamped to the void invoice and could never be billed again.
 *
 * Deleting a numbered invoice is still never the fix — it would leave a gap
 * with no record explaining it. A paid invoice can't be voided: money changed
 * hands, so correcting it is an accounting matter, not an edit.
 *
 * The status check is repeated inside the write (see markPaid): the read
 * above can be stale, and voiding an invoice that was just marked paid would
 * cancel a paid invoice and hand its work out to be billed a second time. A
 * SAVEPOINT keeps the status change and both releases all-or-nothing, whether
 * this is called alone or inside a caller's transaction.
 */
function voidInvoice(db, id) {
  const invoice = requireInvoice(db, id);
  if (invoice.status !== 'issued') {
    throw new ValidationError(`invoice ${invoice.number || id} is ${invoice.status} — only an issued invoice can be voided`);
  }

  db.exec('SAVEPOINT void_invoice');
  try {
    const result = db.prepare("UPDATE invoices SET status = 'void' WHERE id = ? AND status = 'issued'").run(id);
    if (result.changes !== 1) {
      throw new ValidationError(`invoice ${invoice.number || id} changed while it was being voided — reload and check its status`);
    }
    db.prepare('UPDATE time_entries SET invoice_id = NULL WHERE invoice_id = ?').run(id);
    db.prepare('UPDATE expenses SET invoice_id = NULL WHERE invoice_id = ?').run(id);
    db.exec('RELEASE SAVEPOINT void_invoice');
  } catch (err) {
    db.exec('ROLLBACK TO SAVEPOINT void_invoice');
    db.exec('RELEASE SAVEPOINT void_invoice');
    throw err;
  }
  return getInvoice(db, id);
}

/**
 * What a render needs, resolved the right way for the invoice's status:
 * a draft has no snapshot yet (nothing about it is final), so this builds
 * fresh from current business config/client/quest data plus the
 * already-frozen lines; issued/paid/void invoices use the frozen snapshot
 * exclusively, never touching live data again.
 */
function getRenderData(db, id) {
  const invoice = requireInvoice(db, id);
  // Without this, an uploaded invoice (status='issued', snapshot_json
  // NULL, zero invoice_lines) would fall into the "live draft" branch
  // below and render a mostly-empty, misleadingly Turnbase-generated-
  // looking document instead of erroring — there's genuinely nothing
  // generated here to render; the real document is the uploaded file
  // itself, served directly via the download route instead.
  if (invoice.source === 'uploaded') {
    throw new ValidationError('an uploaded invoice has no generated document to render — download the uploaded file instead');
  }

  // snapshot_json is deliberately absent from mapInvoiceRow/getInvoice's
  // normal shape — read directly here so nothing else can treat it as
  // always-present and accidentally skip this draft/issued branch.
  const row = db.prepare('SELECT snapshot_json FROM invoices WHERE id = ?').get(id);
  if (invoice.status !== 'draft' && row.snapshot_json) {
    // billingMode comes from the invoices.billing_mode column, not the
    // snapshot — it didn't exist as a snapshot field before this column
    // was added, so an invoice issued before this migration would have
    // nothing to read there. Reading the column instead means it always
    // correctly resolves to that invoice's real value, including the
    // DEFAULT 'hourly' backfill for anything issued before flat-fee
    // invoicing existed at all.
    return { ...JSON.parse(row.snapshot_json), billingMode: invoice.billingMode, status: invoice.status, isDraft: false };
  }

  const businessConfig = loadBusinessConfig();
  const coveredQuests = getInvoiceQuests(db, id);
  const client = clientsCore.getClientById(db, invoice.clientId);
  const jurisdiction = loadJurisdiction(businessConfig.jurisdiction);

  return {
    number: invoice.number,
    billingMode: invoice.billingMode,
    issueDate: invoice.issueDate,
    dueDate: invoice.dueDate,
    business: businessConfig,
    quest: { name: coveredQuests[0]?.name },
    quests: coveredQuests.map((q) => ({ name: q.name })),
    client,
    lines: getInvoiceLines(db, id),
    subtotalCents: invoice.subtotalCents,
    gstCents: invoice.gstCents,
    pstCents: invoice.pstCents,
    totalCents: invoice.totalCents,
    chargeGst: invoice.chargeGst,
    chargePst: invoice.chargePst,
    gstRatePercent: jurisdiction.taxes.find((t) => t.code === 'GST')?.ratePercent,
    pstRatePercent: jurisdiction.taxes.find((t) => t.code === 'PST')?.ratePercent,
    status: invoice.status,
    isDraft: true,
  };
}

/**
 * A rolling 365-day approximation of CRA's small-supplier test (trailing
 * four consecutive calendar quarters) — deliberately not an exact
 * quarter-boundary calculation. Close enough to watch the threshold
 * approach; confirm with an accountant before relying on it right at the
 * edge. Only counts issued/paid invoices' pre-tax subtotal — GST/PST
 * collected isn't the contractor's revenue.
 *
 * Deliberately has no `source` filter, unlike tax.paidInvoiceTotals()
 * (which excludes source='uploaded' from the T2125 gross-revenue figure).
 * The two failure directions aren't symmetric: undercounting the T2125
 * figure is fixed by flagging an upload for manual review, which this
 * app already does; undercounting *this* threshold check would silently
 * tell the user they're safely under it when their true revenue — real
 * external income included — might already be over. Excluding uploads
 * here would be the more dangerous mistake, not a consistent one.
 */
function revenueSummary(db, { asOfDate } = {}) {
  const businessConfig = loadBusinessConfig();
  const jurisdiction = loadJurisdiction(businessConfig.jurisdiction);
  const windowEnd = asOfDate || tasksCore.todayIso();
  const windowStart = addDays(windowEnd, -365);

  const { totalCents } = db
    .prepare(
      `SELECT COALESCE(SUM(subtotal_cents), 0) AS totalCents
       FROM invoices
       WHERE status IN ('issued', 'paid') AND issue_date >= ? AND issue_date <= ?`
    )
    .get(windowStart, windowEnd);

  const thresholdCents = jurisdiction.smallSupplierThresholdCents;
  return {
    windowStart,
    windowEnd,
    totalCents,
    thresholdCents,
    remainingCents: Math.max(0, thresholdCents - totalCents),
    overThreshold: totalCents >= thresholdCents,
  };
}

module.exports = {
  VALID_STATUSES,
  createDraftInvoice,
  createDraftClientInvoice,
  createUploadedInvoice,
  computeDraftLines,
  computeFlatDraftLines,
  flatFeeConsumed,
  issueInvoice,
  deleteInvoice,
  markPaid,
  voidInvoice,
  getInvoice,
  getInvoiceLines,
  getInvoiceQuests,
  getInvoiceDetail,
  getRenderData,
  listInvoices,
  revenueSummary,
  resolveUploadedInvoiceFilePath,
  getNumberingSettings,
  saveNumberingSettings,
};
