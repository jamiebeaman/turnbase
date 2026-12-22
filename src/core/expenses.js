'use strict';

// Reimbursable costs, per quest (schema/004-invoicing.sql). Deferred from
// Phase 1 alongside clients/invoices — nothing before this phase needed
// them. An expense is invoiced by reference (invoice_id), not by copy;
// invoices.js freezes a *line* describing it at draft time, same as it
// does for tasks, so this table can keep existing/changing without
// threatening an already-issued invoice's immutability.

const { ValidationError, NotFoundError } = require('./errors');
const { isValidIsoDate } = require('./tasks');
const { formatCents } = require('./money');

const T2125_CATEGORIES = require('../../config/t2125-categories');
const VALID_TAX_CATEGORIES = Object.keys(T2125_CATEGORIES);

function validateTaxCategory(taxCategory) {
  if (taxCategory != null && !VALID_TAX_CATEGORIES.includes(taxCategory)) {
    throw new ValidationError(`taxCategory must be one of ${VALID_TAX_CATEGORIES.join(', ')}, or omitted`);
  }
}

/** Reference data for a category dropdown (Settings-style: the tavern UI's
 *  Log Expense dialog and each expense row's inline re-categorize select) —
 *  same shape/purpose as config.listJurisdictions(), just sourced from
 *  config/t2125-categories.js instead. */
function listTaxCategories() {
  return Object.entries(T2125_CATEGORIES).map(([key, meta]) => ({
    key,
    label: meta.label,
    lineNumber: meta.lineNumber,
  }));
}

function mapExpenseRow(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    description: row.description,
    amountCents: row.amount_cents,
    amountCentsFormatted: formatCents(row.amount_cents),
    incurredOn: row.incurred_on,
    billable: Boolean(row.billable),
    taxable: Boolean(row.taxable),
    taxCategory: row.tax_category,
    taxCategoryLabel: row.tax_category ? T2125_CATEGORIES[row.tax_category].label : null,
    invoiceId: row.invoice_id,
    createdAt: row.created_at,
  };
}

function logExpense(
  db,
  projectId,
  { description, amountCents, incurredOn = null, billable = true, taxable = true, taxCategory = null } = {}
) {
  const trimmedDescription = (description || '').trim();
  if (!trimmedDescription) throw new ValidationError('an expense needs a description');
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new ValidationError('amountCents must be a positive integer number of cents');
  }
  if (incurredOn != null && !isValidIsoDate(incurredOn)) {
    throw new ValidationError(`incurredOn must be an ISO date (YYYY-MM-DD), got "${incurredOn}"`);
  }
  validateTaxCategory(taxCategory);

  // Widened to pull name + the feature flag in the same existence check,
  // rather than adding a require('./quests') dependency or changing this
  // function's (db, projectId, opts) signature — the only one of the
  // invoicing/contracts/expenses trio that takes a bare id instead of an
  // already-loaded quest object.
  const project = db.prepare('SELECT id, name, expenses_enabled FROM projects WHERE id = ?').get(projectId);
  if (!project) throw new NotFoundError(`no quest with id ${projectId}`);
  if (!project.expenses_enabled) {
    throw new ValidationError(
      `"${project.name}" has expenses turned off — turn them on in the quest's settings first`
    );
  }

  const result = db
    .prepare(
      `INSERT INTO expenses (project_id, description, amount_cents, incurred_on, billable, taxable, tax_category)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(projectId, trimmedDescription, amountCents, incurredOn, billable ? 1 : 0, taxable ? 1 : 0, taxCategory);

  return getExpense(db, result.lastInsertRowid);
}

function getExpense(db, id) {
  const row = db.prepare('SELECT * FROM expenses WHERE id = ?').get(id);
  return row ? mapExpenseRow(row) : null;
}

function requireExpense(db, id) {
  const expense = getExpense(db, id);
  if (!expense) throw new NotFoundError(`no expense with id ${id}`);
  return expense;
}

function listExpenses(db, projectId, { uninvoicedOnly = false } = {}) {
  const sql = uninvoicedOnly
    ? 'SELECT * FROM expenses WHERE project_id = ? AND invoice_id IS NULL ORDER BY incurred_on, id'
    : 'SELECT * FROM expenses WHERE project_id = ? ORDER BY incurred_on, id';
  return db.prepare(sql).all(projectId).map(mapExpenseRow);
}

/**
 * Deletes an expense. Refuses once it's been pulled onto an invoice —
 * an issued invoice's line items need to stay explainable by what's still
 * in this table, not have their expense quietly disappear out from
 * under them.
 */
function deleteExpense(db, id) {
  const expense = requireExpense(db, id);
  if (expense.invoiceId != null) {
    throw new ValidationError('cannot delete an expense that has already been invoiced');
  }
  db.prepare('DELETE FROM expenses WHERE id = ?').run(id);
}

/**
 * Updates an expense. `taxCategory` is always editable, invoiced or not —
 * it's pure bookkeeping metadata for the *owner's* own tax worksheet
 * (src/core/tax.js), unrelated to what was actually billed to a client, so
 * there's no reason recategorizing it later (e.g. at tax time, well after
 * the invoice went out) should be blocked. Every other field follows
 * deleteExpense's existing rule instead: once invoiced, the record needs
 * to stay explainable by what an issued invoice's line items said it was,
 * so description/amount/date/billable/taxable are frozen at that point.
 */
function updateExpense(db, id, patch = {}) {
  const existing = requireExpense(db, id);
  const next = { ...existing };

  const touchesFrozenField = ['description', 'amountCents', 'incurredOn', 'billable', 'taxable'].some(
    (field) => patch[field] !== undefined
  );
  if (touchesFrozenField && existing.invoiceId != null) {
    throw new ValidationError('cannot change description/amount/date/billable/taxable on an already-invoiced expense');
  }

  if (patch.description !== undefined) {
    const description = (patch.description || '').trim();
    if (!description) throw new ValidationError('description cannot be empty');
    next.description = description;
  }
  if (patch.amountCents !== undefined) {
    if (!Number.isInteger(patch.amountCents) || patch.amountCents <= 0) {
      throw new ValidationError('amountCents must be a positive integer number of cents');
    }
    next.amountCents = patch.amountCents;
  }
  if (patch.incurredOn !== undefined) {
    if (patch.incurredOn !== null && !isValidIsoDate(patch.incurredOn)) {
      throw new ValidationError(`incurredOn must be an ISO date (YYYY-MM-DD), got "${patch.incurredOn}"`);
    }
    next.incurredOn = patch.incurredOn;
  }
  if (patch.billable !== undefined) next.billable = Boolean(patch.billable);
  if (patch.taxable !== undefined) next.taxable = Boolean(patch.taxable);
  if (patch.taxCategory !== undefined) {
    validateTaxCategory(patch.taxCategory);
    next.taxCategory = patch.taxCategory;
  }

  db.prepare(
    `UPDATE expenses SET description = ?, amount_cents = ?, incurred_on = ?, billable = ?, taxable = ?, tax_category = ?
     WHERE id = ?`
  ).run(
    next.description,
    next.amountCents,
    next.incurredOn,
    next.billable ? 1 : 0,
    next.taxable ? 1 : 0,
    next.taxCategory,
    id
  );

  return getExpense(db, id);
}

module.exports = {
  logExpense,
  getExpense,
  listExpenses,
  updateExpense,
  deleteExpense,
  listTaxCategories,
  VALID_TAX_CATEGORIES,
};
