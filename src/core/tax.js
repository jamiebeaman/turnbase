'use strict';

// A T2125 worksheet — the schedule an unincorporated BC contractor files
// with their personal T1 — built fresh from existing invoices/expenses
// every time it's requested. Deliberately not a stored, mutable entity
// the way invoices/contracts are: there's no "draft" or "final" here, no
// snapshot, nothing to finalize. The plan is explicit about what this is —
// "a bookkeeping summary, not a filed return" — and a summary that always
// reflects current data is more useful for that purpose than one frozen
// at some arbitrary earlier moment. This module only ever reads; nothing
// here writes to any table.
//
// This is general bookkeeping information, not tax advice, and the
// category line numbers (config/t2125-categories.js) are a best-effort
// reference, not a guarantee they match the current tax year's actual
// CRA form. Confirm both before filing — see that file's header comment
// and the worksheet's own on-page disclaimer (src/render/worksheet.html.js).

const clientsCore = require('./clients');
const { todayIso } = require('./tasks');
const { loadBusinessConfig } = require('./config');
const { formatCents } = require('./money');
const T2125_CATEGORIES = require('../../config/t2125-categories');

function yearBounds(year) {
  const y = Number(year);
  if (!Number.isInteger(y) || y < 1900 || y > 9999) {
    throw new Error(`year must be a 4-digit integer, got "${year}"`);
  }
  return { start: `${y}-01-01`, endExclusive: `${y + 1}-01-01`, year: y };
}

/**
 * Expenses grouped by tax_category for the window, in a fixed, predictable
 * order (every known category, always present even at 0 — a category that
 * never comes up shouldn't just be silently absent from the report) plus
 * a separate `uncategorized` bucket. Deliberately distinct from the
 * `other` category: `other` means the user looked at this expense and
 * decided it genuinely belongs in T2125's "Other expenses" line;
 * `uncategorized` means nobody has looked at it yet, and the worksheet
 * flags that as something to resolve before filing, not something to
 * quietly fold into "Other" on their behalf.
 *
 * Counts every expense in the window regardless of its billable/taxable
 * flags — those describe whether an expense was re-billed to a client and
 * whether GST applies to that re-billing, which is an invoicing question,
 * completely orthogonal to whether it was a real cost of running the
 * business. A non-billable expense the contractor absorbed personally is
 * exactly as deductible as one that got invoiced back to a client.
 */
function expensesByCategory(db, start, endExclusive) {
  const rows = db
    .prepare(
      `SELECT tax_category, SUM(amount_cents) AS totalCents, COUNT(*) AS count
       FROM expenses
       WHERE COALESCE(incurred_on, substr(created_at, 1, 10)) >= ?
         AND COALESCE(incurred_on, substr(created_at, 1, 10)) < ?
       GROUP BY tax_category`
    )
    .all(start, endExclusive);

  const totalsByCategory = new Map();
  let uncategorized = { totalCents: 0, count: 0 };
  for (const row of rows) {
    if (row.tax_category == null) {
      uncategorized = { totalCents: row.totalCents, count: row.count };
    } else {
      totalsByCategory.set(row.tax_category, { totalCents: row.totalCents, count: row.count });
    }
  }

  const categories = Object.entries(T2125_CATEGORIES).map(([key, meta]) => {
    const totals = totalsByCategory.get(key) || { totalCents: 0, count: 0 };
    return {
      key,
      label: meta.label,
      lineNumber: meta.lineNumber,
      note: meta.note || null,
      ...totals,
      totalCentsFormatted: formatCents(totals.totalCents),
    };
  });

  const totalExpensesCents =
    categories.reduce((sum, c) => sum + c.totalCents, 0) + uncategorized.totalCents;

  return {
    categories,
    uncategorized: { ...uncategorized, totalCentsFormatted: formatCents(uncategorized.totalCents) },
    totalExpensesCents,
  };
}

/**
 * Every issued invoice (status 'issued', 'paid', or 'void' — draft
 * excluded, since a draft was never actually sent to anyone) with an
 * issue_date in the window, for the register a T2125 filer would want
 * alongside the summary numbers: what was billed, to whom, when, and
 * whether it's been paid.
 *
 * `i.number IS NOT NULL` used to be the whole filter — every generated
 * invoice has one by the time it's issued, and a draft (excluded above by
 * definition) never does, so it doubled as "issued or later." An uploaded
 * invoice (invoices.createUploadedInvoice) breaks that: it's issued the
 * moment it's created, but never allocates a `number` at all — its own
 * identifier lives in `external_number` instead. Widened to admit
 * source='uploaded' explicitly, and ordered by issue_date rather than
 * `number` — an uploaded row has no number to sort by, and issue_date is
 * a real column every row here already has.
 */
function invoiceRegister(db, start, endExclusive) {
  const rows = db
    .prepare(
      `SELECT i.id, i.number, i.source, i.external_number, i.status, i.issue_date, i.due_date, i.paid_date,
              i.subtotal_cents, i.gst_cents, i.pst_cents, i.total_cents, i.client_id
       FROM invoices i
       WHERE (i.number IS NOT NULL OR i.source = 'uploaded') AND i.issue_date >= ? AND i.issue_date < ?
       ORDER BY i.issue_date, i.id`
    )
    .all(start, endExclusive);

  return rows.map((row) => ({
    id: row.id,
    number: row.number,
    source: row.source,
    externalNumber: row.external_number,
    status: row.status,
    issueDate: row.issue_date,
    dueDate: row.due_date,
    paidDate: row.paid_date,
    subtotalCents: row.subtotal_cents,
    subtotalCentsFormatted: formatCents(row.subtotal_cents),
    gstCents: row.gst_cents,
    gstCentsFormatted: formatCents(row.gst_cents),
    pstCents: row.pst_cents,
    pstCentsFormatted: formatCents(row.pst_cents),
    totalCents: row.total_cents,
    totalCentsFormatted: formatCents(row.total_cents),
    clientName: clientsCore.getClientById(db, row.client_id)?.name ?? null,
  }));
}

/**
 * Gross revenue and GST/PST collected, both on the same cash basis: only
 * invoices actually marked paid within the window count, bucketed by
 * paid_date — matching the plan's own wording, "gross revenue from paid
 * invoices" — not issue_date. An invoice issued in December and paid the
 * following January belongs to the year it was paid, not the year it was
 * sent; that's what "cash basis" means, and it's the simpler, more common
 * choice for an unincorporated contractor filing a T1. subtotal_cents is
 * the right figure for revenue (not total_cents): GST/PST collected isn't
 * the contractor's own income, it's money held for the CRA.
 *
 * `source = 'generated'` excludes uploaded invoices from this figure —
 * deliberately, per the binding decision on external documents: Turnbase
 * didn't compute an uploaded invoice's numbers, so folding them into an
 * automatic T2125 total would silently present someone else's arithmetic
 * as this app's own aggregation. externalInvoiceTotals() below surfaces
 * them separately instead, flagged for manual review — never silently
 * dropped, just never blindly trusted either. Contrast revenueSummary()
 * in invoices.js, which deliberately does NOT exclude them: undercounting
 * a registration-threshold check is the dangerous failure direction,
 * unlike this figure.
 */
function paidInvoiceTotals(db, start, endExclusive) {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(subtotal_cents), 0) AS grossRevenueCents,
              COALESCE(SUM(gst_cents), 0) AS gstCollectedCents,
              COALESCE(SUM(pst_cents), 0) AS pstCollectedCents
       FROM invoices
       WHERE status = 'paid' AND source = 'generated' AND paid_date >= ? AND paid_date < ?`
    )
    .get(start, endExclusive);
  return {
    grossRevenueCents: row.grossRevenueCents,
    gstCollectedCents: row.gstCollectedCents,
    pstCollectedCents: row.pstCollectedCents,
  };
}

/**
 * Uploaded invoices, paid within the window — counted and totaled, but
 * kept separate from paidInvoiceTotals() above rather than folded into
 * grossRevenueCents, for the same reason getWorksheetData() already
 * surfaces uncategorized expenses as their own bucket instead of quietly
 * lumping them into a real category: this needs a human to look at it
 * before it becomes part of a real number. Same cash-basis window
 * (paid_date) as paidInvoiceTotals, for consistency between the two.
 */
function externalInvoiceTotals(db, start, endExclusive) {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count, COALESCE(SUM(subtotal_cents), 0) AS totalCents
       FROM invoices
       WHERE status = 'paid' AND source = 'uploaded' AND paid_date >= ? AND paid_date < ?`
    )
    .get(start, endExclusive);
  return { count: row.count, totalCents: row.totalCents, totalCentsFormatted: formatCents(row.totalCents) };
}

/**
 * The full worksheet for one calendar year, defaulting to the current
 * year. Every figure here is derived independently from `invoices`/
 * `expenses` as they stand right now — see the module comment for why
 * that's the right behavior for something explicitly described as a
 * bookkeeping summary rather than a filed, immutable document.
 */
function getWorksheetData(db, { year } = {}) {
  // Validated before anything else, deliberately: a bad year argument
  // should fail on that, not on a missing business config it hasn't even
  // gotten to needing yet.
  const { start, endExclusive, year: resolvedYear } = yearBounds(year || Number(todayIso().slice(0, 4)));

  const business = loadBusinessConfig();
  const { grossRevenueCents, gstCollectedCents, pstCollectedCents } = paidInvoiceTotals(db, start, endExclusive);
  const { categories, uncategorized, totalExpensesCents } = expensesByCategory(db, start, endExclusive);

  const netIncomeCents = grossRevenueCents - totalExpensesCents;

  return {
    year: resolvedYear,
    business,
    grossRevenueCents,
    grossRevenueCentsFormatted: formatCents(grossRevenueCents),
    expenseCategories: categories,
    uncategorizedExpenses: uncategorized,
    totalExpensesCents,
    totalExpensesCentsFormatted: formatCents(totalExpensesCents),
    netIncomeCents,
    netIncomeCentsFormatted: formatCents(netIncomeCents),
    gstCollectedCents,
    gstCollectedCentsFormatted: formatCents(gstCollectedCents),
    pstCollectedCents,
    pstCollectedCentsFormatted: formatCents(pstCollectedCents),
    invoices: invoiceRegister(db, start, endExclusive),
    externalInvoices: externalInvoiceTotals(db, start, endExclusive),
  };
}

module.exports = { getWorksheetData };
