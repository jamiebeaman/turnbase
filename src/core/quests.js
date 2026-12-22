'use strict';

const { ValidationError, NotFoundError } = require('./errors');
const tasks = require('./tasks');
const clients = require('./clients');
const { formatCents, formatMinutes } = require('./money');

// A Quest is a "projects" row (schema/001-initial.sql) — plain-language
// table name so the schema reads clearly outside the RPG skin; the UI is
// where "projects" becomes "Quests". Everything except getQuestSummary is
// unaware of tasks; that one function pulls in tasks.js because both the
// web adapter and the MCP adapter want the exact same shaped summary
// (open-task count, overdue count, formatted totals), and duplicating that
// in each adapter is exactly the kind of drift the core/adapter split
// exists to prevent. (tasks.js has no dependency back on this module, so
// there's no cycle.)

const VALID_STATUSES = ['active', 'on_hold', 'completed', 'archived'];
const VALID_BILLING_MODES = ['hourly', 'flat'];

function slugify(name) {
  const base = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '') // strip accents (NFKD splits them off above)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || 'quest';
}

function uniqueSlug(db, name) {
  const base = slugify(name);
  const exists = (candidate) =>
    db.prepare('SELECT 1 FROM projects WHERE slug = ?').get(candidate) !== undefined;

  if (!exists(base)) return base;
  let n = 2;
  while (exists(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

function mapQuestRow(row) {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    status: row.status,
    localDir: row.local_dir,
    clientId: row.client_id,
    defaultRateCents: row.default_rate_cents,
    billingMode: row.billing_mode,
    flatFeeCents: row.flat_fee_cents,
    invoiceable: Boolean(row.invoiceable),
    contractsEnabled: Boolean(row.contracts_enabled),
    expensesEnabled: Boolean(row.expenses_enabled),
    notes: row.notes,
    createdAt: row.created_at,
    archivedAt: row.archived_at,
  };
}

function createQuest(
  db,
  {
    name,
    defaultRateCents = 0,
    billingMode = 'hourly',
    flatFeeCents = null,
    invoiceable = true,
    contractsEnabled = true,
    expensesEnabled = true,
    localDir = null,
    notes = null,
  } = {}
) {
  const trimmedName = (name || '').trim();
  if (!trimmedName) throw new ValidationError('a quest needs a name');
  // Same rule setQuestBilling enforces later, checked here too so a flat
  // quest can never be posted without a fee, no matter which of the two
  // entry points was used to set it.
  validateBillingFields({ billingMode, defaultRateCents, flatFeeCents });
  validateFeatureFlags({ invoiceable, contractsEnabled, expensesEnabled });

  const slug = uniqueSlug(db, trimmedName);
  const result = db
    .prepare(
      `INSERT INTO projects (
         slug, name, default_rate_cents, billing_mode, flat_fee_cents,
         invoiceable, contracts_enabled, expenses_enabled, local_dir, notes
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      slug,
      trimmedName,
      defaultRateCents,
      billingMode,
      flatFeeCents,
      invoiceable ? 1 : 0,
      contractsEnabled ? 1 : 0,
      expensesEnabled ? 1 : 0,
      localDir,
      notes
    );

  return mapQuestRow(db.prepare('SELECT * FROM projects WHERE id = ?').get(result.lastInsertRowid));
}

function getQuestBySlug(db, slug) {
  const row = db.prepare('SELECT * FROM projects WHERE slug = ?').get(slug);
  return row ? mapQuestRow(row) : null;
}

function getQuestById(db, id) {
  const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  return row ? mapQuestRow(row) : null;
}

/**
 * Lists quests. With no `status`, defaults to excluding archived ones —
 * the bounty board's "active work" view — rather than every quest
 * regardless of status; pass `includeArchived: true` for the one caller
 * that actually wants everything (a status-less MCP `list_quests` call, if
 * that's ever wired up) or an explicit `status: 'archived'` for the
 * Archive tab specifically. `status` is otherwise still an exact-match
 * filter, unchanged, so `status: 'active'`/`'on_hold'`/`'completed'` all
 * behave exactly as before.
 */
function listQuests(db, { status, includeArchived = false } = {}) {
  // id as a tiebreaker: created_at has millisecond precision, and two
  // quests created in the same millisecond (a fast script, an MCP batch)
  // would otherwise sort in whatever order SQLite felt like for the tie.
  if (status) {
    // The Archive tab's own natural order is "most recently archived
    // first," not "oldest created first" — the latter is what every other
    // status would still want, since it's ranking active work, not a
    // history list.
    const order = status === 'archived' ? 'archived_at DESC, id DESC' : 'created_at, id';
    return db
      .prepare(`SELECT * FROM projects WHERE status = ? ORDER BY ${order}`)
      .all(status)
      .map(mapQuestRow);
  }
  const sql = includeArchived
    ? 'SELECT * FROM projects ORDER BY created_at, id'
    : "SELECT * FROM projects WHERE status != 'archived' ORDER BY created_at, id";
  return db.prepare(sql).all().map(mapQuestRow);
}

/**
 * Every quest linked to a client, whatever its status — archived ones
 * included, since archiving takes a quest off the board without settling what
 * it's owed. For invoicing by client, which decides for itself which of these
 * it can bill (invoices.createDraftClientInvoice). Same order as listQuests.
 */
function listQuestsByClient(db, clientId) {
  return db
    .prepare('SELECT * FROM projects WHERE client_id = ? ORDER BY created_at, id')
    .all(clientId)
    .map(mapQuestRow);
}

/**
 * A quest plus the display-ready stats every caller wants alongside it —
 * task/open/overdue counts, formatted rate and total time. The one place
 * this module reaches into tasks.js; see the file-level comment for why.
 */
function getQuestSummary(db, quest) {
  const tree = tasks.getTaskTree(db, quest.id);
  const flat = tasks.flattenTree(tree);
  const openTasks = flat.filter((t) => t.status === 'open');
  const totalMinutes = tree.reduce((sum, root) => sum + root.totalMinutes, 0);
  return {
    ...quest,
    // Every caller of this function — the quest list, the create/detail/
    // link-client routes, and their MCP equivalents — gets the client's
    // name for free, without needing its own getClientById call, the same
    // reason defaultRateFormatted/totalMinutesFormatted live here instead
    // of in each adapter.
    clientName: quest.clientId ? clients.getClientById(db, quest.clientId)?.name ?? null : null,
    defaultRateFormatted: formatCents(quest.defaultRateCents),
    // formatCents throws on null — flatFeeCents legitimately is null for
    // any quest that's never been switched to flat mode.
    flatFeeFormatted: quest.flatFeeCents != null ? formatCents(quest.flatFeeCents) : null,
    taskCount: flat.length,
    openTaskCount: openTasks.length,
    overdueCount: openTasks.filter((t) => t.overdue).length,
    totalMinutes,
    totalMinutesFormatted: formatMinutes(totalMinutes),
  };
}

/**
 * Renames a quest. Only its display name changes — the slug stays exactly as
 * it was. The slug is the quest's identifier everywhere outside this table:
 * the tavern's #/quest/<slug> URLs, every MCP tool's questSlug, the folder its
 * lore files are stored under, and whatever Claude or the user has written
 * down that refers to it. Re-deriving it from the new name would break all of
 * those at once for a cosmetic gain.
 *
 * Nothing already frozen changes: an issued invoice or finalized contract
 * keeps the name in its snapshot. A draft invoice's lines keep the name they
 * were written with (a flat fee's "<name> — project fee", an invoice by
 * client's per-quest line); its "Services Rendered for" heading reads the
 * live name until it's issued. Delete and regenerate a draft to pick the new
 * name up everywhere.
 */
function renameQuest(db, questId, name) {
  const trimmedName = (name || '').trim();
  if (!trimmedName) throw new ValidationError('a quest needs a name');
  const quest = getQuestById(db, questId);
  if (!quest) throw new NotFoundError(`no quest with id ${questId}`);

  db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(trimmedName, questId);
  return getQuestById(db, questId);
}

/**
 * Points a quest at a local working directory — what lets the MCP tools
 * (find_project_sessions, get_quest_dir) find files and past conversations
 * for it. No format validation beyond "non-empty": this runs on whatever
 * machine Turnbase runs on, and an absolute-path check would just be
 * platform-specific guessing.
 */
function linkQuestDirectory(db, questId, localDir) {
  const trimmed = (localDir || '').trim();
  if (!trimmed) throw new ValidationError('localDir cannot be empty');
  const quest = getQuestById(db, questId);
  if (!quest) throw new NotFoundError(`no quest with id ${questId}`);

  db.prepare('UPDATE projects SET local_dir = ? WHERE id = ?').run(trimmed, questId);
  return getQuestById(db, questId);
}

/** Points a quest at a client — required before an invoice can be drafted for it. */
function linkQuestClient(db, questId, clientId) {
  const quest = getQuestById(db, questId);
  if (!quest) throw new NotFoundError(`no quest with id ${questId}`);
  if (!clients.getClientById(db, clientId)) {
    throw new NotFoundError(`no client with id ${clientId}`);
  }

  db.prepare('UPDATE projects SET client_id = ? WHERE id = ?').run(clientId, questId);
  return getQuestById(db, questId);
}

/**
 * Validates a quest's billing fields — same "flat vs hourly" shape as
 * contracts.validatePaymentFields, with one deliberate divergence: a
 * quest's hourly rate legitimately starts at 0 (createQuest's own
 * default, asserted in test/quests.test.js), so hourly mode here only
 * requires a non-negative rate, not a positive one. The zero-*rate*
 * problem for an actual invoice is caught at invoice-generation time
 * instead (computeDraftLines), not at set-time — a quest is allowed to
 * exist in a "not priced yet" state.
 */
function validateBillingFields({ billingMode, defaultRateCents, flatFeeCents }) {
  if (!VALID_BILLING_MODES.includes(billingMode)) {
    throw new ValidationError(`billingMode must be one of ${VALID_BILLING_MODES.join(', ')}`);
  }
  if (billingMode === 'flat') {
    if (!Number.isInteger(flatFeeCents) || flatFeeCents <= 0) {
      throw new ValidationError('a flat-fee quest needs a positive flatFeeCents');
    }
    return;
  }
  if (!Number.isInteger(defaultRateCents) || defaultRateCents < 0) {
    throw new ValidationError('defaultRateCents must be a non-negative integer number of cents');
  }
}

/**
 * Sets a quest's billing mode and amount. Whichever of defaultRateCents/
 * flatFeeCents is omitted falls back to whatever's already stored, rather
 * than being cleared to NULL/0 — so switching to flat and back to hourly
 * never discards the hourly rate that was there before (and vice versa),
 * regardless of whether a caller resubmits both values every time or only
 * the one that's currently relevant.
 */
function setQuestBilling(db, questId, { billingMode, defaultRateCents, flatFeeCents } = {}) {
  const quest = getQuestById(db, questId);
  if (!quest) throw new NotFoundError(`no quest with id ${questId}`);

  const nextDefaultRateCents = defaultRateCents ?? quest.defaultRateCents;
  const nextFlatFeeCents = flatFeeCents ?? quest.flatFeeCents;
  validateBillingFields({ billingMode, defaultRateCents: nextDefaultRateCents, flatFeeCents: nextFlatFeeCents });

  db.prepare(
    `UPDATE projects SET billing_mode = ?, default_rate_cents = ?, flat_fee_cents = ? WHERE id = ?`
  ).run(billingMode, nextDefaultRateCents, nextFlatFeeCents, questId);
  return getQuestById(db, questId);
}

/**
 * Strict on purpose, unlike tasks.updateTask()'s Boolean(patch.billable)
 * coercion — these three gate whole capability areas (can this quest be
 * invoiced/contracted/expensed at all), not an amount. Boolean("false") is
 * true, which would silently defeat a flag whose entire job is refusal, so
 * anything that isn't a real boolean is rejected rather than coerced.
 */
function validateFeatureFlags({ invoiceable, contractsEnabled, expensesEnabled }) {
  for (const [label, value] of [
    ['invoiceable', invoiceable],
    ['contractsEnabled', contractsEnabled],
    ['expensesEnabled', expensesEnabled],
  ]) {
    if (typeof value !== 'boolean') {
      throw new ValidationError(`${label} must be true or false`);
    }
  }
}

/**
 * Sets which of a quest's invoicing/contracts/expenses capabilities are
 * turned on. Same "omitted falls back to stored, never cleared" shape as
 * setQuestBilling — a caller (the settings dialog, or a partial MCP
 * set_quest_features call) only touches the flags it actually names.
 * Turning any of these off never affects anything already recorded —
 * existing invoices/contracts/expenses stay exactly as they are, fully
 * visible and editable; only *creating new* ones is refused, and that
 * refusal lives in src/core/invoices.js, contracts.js, and expenses.js
 * themselves, not here.
 */
function setQuestFeatures(db, questId, { invoiceable, contractsEnabled, expensesEnabled } = {}) {
  const quest = getQuestById(db, questId);
  if (!quest) throw new NotFoundError(`no quest with id ${questId}`);

  const nextInvoiceable = invoiceable ?? quest.invoiceable;
  const nextContractsEnabled = contractsEnabled ?? quest.contractsEnabled;
  const nextExpensesEnabled = expensesEnabled ?? quest.expensesEnabled;
  validateFeatureFlags({
    invoiceable: nextInvoiceable,
    contractsEnabled: nextContractsEnabled,
    expensesEnabled: nextExpensesEnabled,
  });

  db.prepare(
    `UPDATE projects SET invoiceable = ?, contracts_enabled = ?, expenses_enabled = ? WHERE id = ?`
  ).run(nextInvoiceable ? 1 : 0, nextContractsEnabled ? 1 : 0, nextExpensesEnabled ? 1 : 0, questId);
  return getQuestById(db, questId);
}

/**
 * Archives a quest — off the bounty board and out of the default
 * listQuests() result, reversibly, with nothing deleted. Deliberately runs
 * none of deleteQuest's invoice/contract guards below: those guards exist
 * specifically so archiving stays available as the fallback when deletion
 * is blocked (their own error text already says "...only archived"), so
 * archiving itself must never be blocked by the same thing.
 */
function archiveQuest(db, questId) {
  const quest = getQuestById(db, questId);
  if (!quest) throw new NotFoundError(`no quest with id ${questId}`);
  if (quest.status === 'archived') {
    throw new ValidationError(`"${quest.name}" is already archived`);
  }

  db.prepare(
    `UPDATE projects SET status = 'archived', archived_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
  ).run(questId);
  return getQuestById(db, questId);
}

/** Reverses archiveQuest: back to 'active', archived_at cleared. */
function unarchiveQuest(db, questId) {
  const quest = getQuestById(db, questId);
  if (!quest) throw new NotFoundError(`no quest with id ${questId}`);
  if (quest.status !== 'archived') {
    throw new ValidationError(`"${quest.name}" isn't archived`);
  }

  db.prepare(`UPDATE projects SET status = 'active', archived_at = NULL WHERE id = ?`).run(questId);
  return getQuestById(db, questId);
}

/**
 * Deletes a quest and, via ON DELETE CASCADE, every task and time entry
 * under it. Plain and ungated for the same reason as tasks.deleteTask: the
 * brief's confirmation requirement is specifically about Claude, so that
 * gate lives in the MCP adapter, not here.
 *
 * Refuses if the quest has any invoice, draft or otherwise — invoices.
 * project_id has no ON DELETE CASCADE (a financial record must outlive an
 * attempt to delete the quest it billed), so without this check the delete
 * would instead fail with a raw FOREIGN KEY constraint error. Counted
 * through invoice_projects, which lists every quest an invoice covers, so a
 * quest that's only part of an invoice by client (not that invoice's anchor
 * quest) is protected too; the project_id match is kept as a fallback.
 */
function deleteQuest(db, questId) {
  const quest = getQuestById(db, questId);
  if (!quest) throw new NotFoundError(`no quest with id ${questId}`);

  const { n } = db
    .prepare(
      `SELECT COUNT(*) AS n FROM invoices i
       WHERE i.project_id = ?
          OR EXISTS (SELECT 1 FROM invoice_projects ip WHERE ip.invoice_id = i.id AND ip.project_id = ?)`
    )
    .get(questId, questId);
  if (n > 0) {
    throw new ValidationError(
      `cannot delete "${quest.name}" — it has ${n} invoice${n === 1 ? '' : 's'}. Delete any drafts first; ` +
        'once an invoice is issued, the quest it billed can no longer be deleted, only archived.'
    );
  }

  const { c } = db.prepare('SELECT COUNT(*) AS c FROM contracts WHERE project_id = ?').get(questId);
  if (c > 0) {
    throw new ValidationError(
      `cannot delete "${quest.name}" — it has ${c} contract${c === 1 ? '' : 's'}. Delete any drafts first; ` +
        'once a contract is finalized, the quest it was written for can no longer be deleted, only archived.'
    );
  }

  // A third, independent COUNT — uploaded_contracts is its own table, not
  // a status on contracts (schema/012-uploaded-contracts.sql), so a quest
  // whose only paper trail is an uploaded contract wouldn't be caught by
  // the check above at all without this.
  const { u } = db.prepare('SELECT COUNT(*) AS u FROM uploaded_contracts WHERE project_id = ?').get(questId);
  if (u > 0) {
    throw new ValidationError(
      `cannot delete "${quest.name}" — it has ${u} uploaded contract${u === 1 ? '' : 's'}. Delete ${u === 1 ? 'it' : 'them'} first, ` +
        'or archive the quest instead.'
    );
  }

  db.prepare('DELETE FROM projects WHERE id = ?').run(questId);
}

module.exports = {
  VALID_STATUSES,
  VALID_BILLING_MODES,
  slugify,
  createQuest,
  getQuestBySlug,
  getQuestById,
  listQuests,
  listQuestsByClient,
  getQuestSummary,
  renameQuest,
  linkQuestDirectory,
  linkQuestClient,
  setQuestBilling,
  setQuestFeatures,
  archiveQuest,
  unarchiveQuest,
  deleteQuest,
};
