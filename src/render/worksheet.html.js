'use strict';

// Renders the data from tax.getWorksheetData() into a self-contained HTML
// file — inlined CSS, no external assets, the same print/save-as-PDF
// button as the other two renderers. Built directly as HTML like
// invoice.html.js, not through the markdown pipeline contract.html.js
// uses — this is a structured accounting report, not a document that
// needs to stay reviewable by a lawyer as plain prose.
//
// No fantasy wording, ever: same professional boundary as invoices and
// contracts. Unlike either of those, the disclaimer banner here is never
// conditional on a draft/final status — see print.css.js's .doc-disclaimer
// comment for why.

const printCss = require('./print.css');
const { escapeHtml } = require('./html-escape');
const { formatCents } = require('../core/money');

/**
 * Surfaces a category's reference note (e.g. meals & entertainment's 50%
 * CRA limit — config/t2125-categories.js) only for categories that
 * actually have something logged in them this year; a note about a
 * category with zero expenses in it has nothing to qualify.
 */
function renderCategoryNotes(categories) {
  const withNotes = categories.filter((c) => c.note && c.count > 0);
  if (withNotes.length === 0) return '';
  return `
    <p class="doc-notes">
      ${withNotes.map((c) => `<strong>${escapeHtml(c.label)}:</strong> ${escapeHtml(c.note)}`).join('<br>')}
    </p>
  `;
}

function renderCategoryRow(category) {
  const flagEmpty = category.count === 0;
  return `
    <tr${flagEmpty ? ' class="doc-muted"' : ''}>
      <td>${escapeHtml(category.label)}</td>
      <td class="doc-muted">${escapeHtml(category.lineNumber)}</td>
      <td class="doc-right doc-muted">${category.count}</td>
      <td class="doc-right">${formatCents(category.totalCents)}</td>
    </tr>
  `;
}

/**
 * An uploaded invoice (invoices.createUploadedInvoice) never allocates a
 * `number` — its own identifier lives in `externalNumber` instead — and
 * carries a "(uploaded)" flag so the register doesn't quietly present
 * someone else's invoice as one Turnbase generated.
 */
function renderInvoiceRow(invoice) {
  const displayNumber = invoice.number || invoice.externalNumber || '—';
  return `
    <tr>
      <td>${escapeHtml(displayNumber)}${invoice.source === 'uploaded' ? ' <span class="doc-flag">(uploaded)</span>' : ''}</td>
      <td class="doc-muted">${escapeHtml(invoice.issueDate)}</td>
      <td>${escapeHtml(invoice.clientName || '')}</td>
      <td class="doc-muted">${escapeHtml(invoice.status)}</td>
      <td class="doc-muted">${invoice.paidDate ? escapeHtml(invoice.paidDate) : '—'}</td>
      <td class="doc-right">${formatCents(invoice.totalCents)}</td>
    </tr>
  `;
}

function renderWorksheetHtml(data) {
  const {
    year,
    grossRevenueCents,
    expenseCategories,
    uncategorizedExpenses,
    totalExpensesCents,
    netIncomeCents,
    gstCollectedCents,
    pstCollectedCents,
    invoices,
    externalInvoices,
    business,
  } = data;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>T2125 Worksheet ${escapeHtml(String(year))} — ${escapeHtml(business.fullName)}</title>
<style>${printCss}</style>
</head>
<body>
  <button type="button" class="doc-print-btn" id="doc-print-btn">Print / Save as PDF</button>

  <div class="doc-disclaimer">
    This is a bookkeeping summary generated from Turnbase's own records — not a filed tax return, and not tax
    advice. Category line numbers are a best-effort reference and may not match the current tax year's actual
    CRA Form&nbsp;T2125. Confirm both the figures and the line numbers with an accountant, or against the real
    form, before filing anything.
  </div>

  <header class="doc-header">
    <div>
      <h1>${escapeHtml(business.fullName)}</h1>
      <p class="doc-muted">${escapeHtml(business.jobTitle)}</p>
    </div>
    <div class="doc-header__parties">
      <h2>T2125 Worksheet</h2>
      <p>Tax year ${escapeHtml(String(year))}</p>
    </div>
  </header>

  <dl class="doc-summary">
    <dt>Gross revenue (paid invoices)</dt>
    <dd>${formatCents(grossRevenueCents)}</dd>
    <dt>Total expenses</dt>
    <dd>${formatCents(totalExpensesCents)}</dd>
    <dt class="doc-summary__total">Net income</dt>
    <dd class="doc-summary__total">${formatCents(netIncomeCents)}</dd>
    <dt>GST collected</dt>
    <dd>${formatCents(gstCollectedCents)}</dd>
    <dt>PST collected</dt>
    <dd>${formatCents(pstCollectedCents)}</dd>
    ${
      externalInvoices.count > 0
        ? `<dt class="doc-flag">Uploaded/external invoices</dt>
           <dd class="doc-flag">${externalInvoices.count} &middot; ${formatCents(externalInvoices.totalCents)} — not included in gross revenue above, needs manual review</dd>`
        : ''
    }
  </dl>

  <h3>Expenses by category</h3>
  <table>
    <thead>
      <tr>
        <th>Category</th>
        <th>Line #</th>
        <th class="doc-right">Count</th>
        <th class="doc-right">Amount</th>
      </tr>
    </thead>
    <tbody>
      ${expenseCategories.map(renderCategoryRow).join('')}
      ${
        uncategorizedExpenses.count > 0
          ? `<tr>
               <td class="doc-flag">Uncategorized — needs review</td>
               <td></td>
               <td class="doc-right">${uncategorizedExpenses.count}</td>
               <td class="doc-right">${formatCents(uncategorizedExpenses.totalCents)}</td>
             </tr>`
          : ''
      }
    </tbody>
    <tfoot>
      <tr class="doc-total-row">
        <td colspan="3">Total expenses</td>
        <td class="doc-right">${formatCents(totalExpensesCents)}</td>
      </tr>
    </tfoot>
  </table>

  ${renderCategoryNotes(expenseCategories)}

  <h3>Invoice register</h3>
  ${
    invoices.length === 0
      ? '<p class="doc-muted">No invoices issued this year.</p>'
      : `<table>
           <thead>
             <tr>
               <th>Number</th>
               <th>Issued</th>
               <th>Client</th>
               <th>Status</th>
               <th>Paid</th>
               <th class="doc-right">Total</th>
             </tr>
           </thead>
           <tbody>
             ${invoices.map(renderInvoiceRow).join('')}
           </tbody>
         </table>`
  }

  <script>document.getElementById('doc-print-btn').addEventListener('click', () => window.print());</script>
</body>
</html>`;
}

module.exports = { renderWorksheetHtml };
