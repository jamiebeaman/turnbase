'use strict';

// Renders the data from contracts.getRenderData() into a self-contained
// HTML file — inlined CSS, no external assets, the same print/save-as-PDF
// button as invoice.html.js — from templates/ca-bc/services-agreement.md.
// No fantasy wording, ever: same professional boundary as invoices.

const fs = require('node:fs');
const path = require('node:path');
const printCss = require('./print.css');
const { escapeHtml } = require('./html-escape');
const { renderMarkdown, fillPlaceholders, stripComments } = require('./markdown');
const { formatCents } = require('../core/money');

const TEMPLATE_PATH = path.join(__dirname, '..', '..', 'templates', 'ca-bc', 'services-agreement.md');

/**
 * Still contains its own {{fullName}}/{{clientAddress}}/etc. tokens —
 * those get filled on the later, after-parsing pass along with
 * scopeDescription/effectiveDate (see fillPlaceholders below), same as if
 * they'd been written directly in the template. Building this paragraph in
 * JS rather than writing it out in the .md file is what lets the client's
 * address clause disappear cleanly when there isn't one on file, rather
 * than rendering "...of , Attention:..." with a visible gap.
 */
function buildPartiesMarkdown(data) {
  const clientAddressClause = data.client.address ? ', of {{clientAddress}}' : '';
  return (
    'This Agreement is made as of {{effectiveDate}}, between **{{fullName}}** ({{jobTitle}}), of ' +
    `{{businessAddress}} (the "Contractor"), and **{{clientName}}**${clientAddressClause}, Attention: ` +
    '{{clientContactName}} (the "Client").'
  );
}

function buildPaymentTermsMarkdown({ kind, valueCents, rateCents, maxHours }) {
  if (kind === 'flat') {
    return `The Client will pay the Contractor a total fixed fee of ${formatCents(valueCents)} for the Project, invoiced according to the Contractor's usual invoicing practice.`;
  }
  return (
    `The Client will pay the Contractor at a rate of ${formatCents(rateCents)} per hour for the Project, invoiced ` +
    `according to the Contractor's usual invoicing practice. The Contractor will not bill more than ${maxHours} ` +
    "hours under this Agreement without the Client's prior written agreement to a higher cap."
  );
}

/**
 * Empty when no estimate was given — stripComments+the blank-run collapse
 * in renderMarkdown mean an empty result here removes the whole paragraph
 * from the rendered document, not just the text inside it.
 */
function buildEstimatedHoursMarkdown({ estimatedHours }) {
  if (estimatedHours == null) return '';
  return (
    `Based on the scope described above, the Contractor estimates the Project will take approximately ` +
    `${estimatedHours} hours. This estimate is provided for planning purposes only and is not a fixed quote, ` +
    'and is not a cap on the actual time required except where Section 2 above states a maximum-hours cap.'
  );
}

/**
 * Empty when there are no contract expenses — same empty-case shape as
 * buildEstimatedHoursMarkdown above, so the whole intro sentence and list
 * disappear rather than leaving a list with nothing under it. Unlike
 * estimatedHoursNote, this is only the *conditional* middle of Section 3 —
 * the reimbursement/overhead wording around it in the template itself is
 * always present, so a contract with nothing itemized yet still states the
 * general right to bill a Project-related expense, not just the ones known
 * at signing.
 *
 * Each expense's description is user text (typed by hand, or copied from
 * the quest's own logged expenses via the tavern UI's autofill button) —
 * never spliced directly into this markdown, unlike the dollar amount
 * (computer-generated, via formatCents, exactly like buildPaymentTermsMarkdown
 * already does for valueCents/rateCents above). A description starting
 * "1. " or "# " would otherwise be misread as its own list item or heading
 * once the *source* is parsed (see markdown.js's fillPlaceholders doc
 * comment). Instead each item gets a placeholder token
 * ({{contractExpense0}}, {{contractExpense1}}, ...), resolved by
 * fillPlaceholders on the *after*-parsing pass below, same mechanism
 * {{scopeDescription}} already uses.
 *
 * The token list and the values object fillPlaceholders needs are built
 * from this same `expenses` array, in the same map() below and in
 * renderContractHtml's fillPlaceholders call — they have to agree by
 * construction, or fillPlaceholders throws on whichever token has no
 * matching value.
 */
function buildExpenseScheduleMarkdown({ expenses, expensesTotalCents }) {
  if (!expenses || expenses.length === 0) return '';

  const items = expenses
    .map((expense, i) => `${i + 1}. {{contractExpense${i}}} — ${formatCents(expense.amountCents)}`)
    .join('\n');
  return (
    `The following Project-related expenses are already known as of the date of this Agreement, for a ` +
    `total of ${formatCents(expensesTotalCents)}, and will be invoiced according to the Contractor's usual ` +
    `invoicing practice:\n\n${items}`
  );
}

function renderContractHtml(data) {
  const template = stripComments(fs.readFileSync(TEMPLATE_PATH, 'utf8'));

  // Trusted, JS-computed markdown — spliced into the *source* before
  // parsing, so it can freely be its own paragraph (or several). Every
  // other placeholder below is real user/business text, substituted into
  // the already-parsed HTML instead — see markdown.js for why the two
  // need different treatment.
  const withComputedBlocks = template
    .replace(/\{\{partiesParagraph\}\}/g, buildPartiesMarkdown(data))
    .replace(/\{\{paymentTerms\}\}/g, buildPaymentTermsMarkdown(data))
    .replace(/\{\{estimatedHoursNote\}\}/g, buildEstimatedHoursMarkdown(data))
    .replace(/\{\{expenseSchedule\}\}/g, buildExpenseScheduleMarkdown(data));

  const expenseValues = {};
  (data.expenses || []).forEach((expense, i) => {
    expenseValues[`contractExpense${i}`] = expense.description;
  });

  const bodyHtml = fillPlaceholders(renderMarkdown(withComputedBlocks), {
    fullName: data.business.fullName,
    jobTitle: data.business.jobTitle,
    businessAddress: data.business.address,
    clientName: data.client.name,
    clientContactName: data.client.contactName || data.client.name,
    clientAddress: data.client.address || '',
    scopeDescription: data.scopeDescription,
    effectiveDate: data.effectiveDate || 'Not yet finalized',
    ...expenseValues,
  });

  const title = data.isDraft ? 'DRAFT SERVICES AGREEMENT' : 'SERVICES AGREEMENT';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(title)} — ${escapeHtml(data.client.name)}</title>
<style>${printCss}</style>
</head>
<body>
  <button type="button" class="doc-print-btn" id="doc-print-btn">Print / Save as PDF</button>
  ${data.isDraft ? '<div class="doc-draft-banner">DRAFT — not yet finalized. This is a preview, not a document to send.</div>' : ''}
  ${bodyHtml}

  <script>document.getElementById('doc-print-btn').addEventListener('click', () => window.print());</script>
</body>
</html>`;
}

module.exports = { renderContractHtml };
