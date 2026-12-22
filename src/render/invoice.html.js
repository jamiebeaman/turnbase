'use strict';

// Renders the data from invoices.getRenderData() into a self-contained
// HTML file — inlined CSS, no external assets, one small inline <script>
// wiring the print button to window.print() — that prints identically
// anywhere via a browser's own print-to-PDF (there's no server-side PDF
// generation; "download" IS "print, then choose Save as PDF" — see
// print.css.js's .doc-print-btn comment). No fantasy wording, ever: this is
// one of the two places (with the future contract/tax renderers) where that
// boundary actually gets exercised, not just declared.

const printCss = require('./print.css');
const { escapeHtml } = require('./html-escape');
const { formatCents, formatMinutes } = require('../core/money');

function nl2br(text) {
  return escapeHtml(text).replace(/\n/g, '<br>');
}

// Null-guarded rather than gated on line.kind === 'task' alone: a flat-fee
// invoice's fee line is also kind:'task' (see invoices.computeFlatDraftLines)
// but has minutes/rateCents both null, same as an expense line — without
// this, formatMinutes(null)/formatCents(null) would throw (both require an
// integer) the moment a flat invoice's fee line reached this row. In
// practice a flat invoice is rendered through renderFlatLineTable below,
// never this one, so this guard is defence in depth rather than something
// the current call graph can actually trigger — cheap enough to keep
// either way, on a renderer where the failure mode is a 500 on a document
// someone's trying to send or print.
function renderHourlyLineRow(line) {
  const qtyCell = line.minutes != null ? formatMinutes(line.minutes) : '';
  // level 1 is an informational itemization row under a quest's own line —
  // one of the major tasks making up its time (see
  // invoices.createDraftClientInvoice). It carries time but no rate or
  // amount of its own, and must never reach formatCents(): its amount is 0
  // on purpose (the quest line above it already carries the money), and
  // printing "$0.00" next to it would read as though the task were free.
  // Lines frozen before this column existed have no `level` at all, which
  // falls through to the normal row below.
  if (line.level === 1) {
    return `
    <tr class="doc-line--sub">
      <td>${escapeHtml(line.description)}</td>
      <td class="doc-right">${qtyCell}</td>
      <td></td>
      <td></td>
    </tr>
  `;
  }
  const rateCell = line.rateCents != null ? `${formatCents(line.rateCents)}/hr` : '';
  return `
    <tr>
      <td>${escapeHtml(line.description)}</td>
      <td class="doc-right doc-muted">${qtyCell}</td>
      <td class="doc-right doc-muted">${rateCell}</td>
      <td class="doc-right">${formatCents(line.amountCents)}</td>
    </tr>
  `;
}

function renderHourlyLineTable({ lines }) {
  return `
    <table class="doc-lines">
      <thead>
        <tr>
          <th>Description</th>
          <th class="doc-right">Time</th>
          <th class="doc-right">Rate</th>
          <th class="doc-right">Amount</th>
        </tr>
      </thead>
      <tbody>
        ${lines.map(renderHourlyLineRow).join('')}
      </tbody>
    </table>
  `;
}

// No Time/Rate columns at all — a flat invoice never itemizes per-task
// time (see invoices.computeFlatDraftLines), so unlike the hourly table
// there's genuinely nothing to put in those columns, not just blanks.
function renderFlatLineRow(line) {
  return `
    <tr>
      <td>${escapeHtml(line.description)}</td>
      <td class="doc-right">${formatCents(line.amountCents)}</td>
    </tr>
  `;
}

function renderFlatLineTable({ lines }) {
  return `
    <table class="doc-lines">
      <thead>
        <tr>
          <th>Description</th>
          <th class="doc-right">Amount</th>
        </tr>
      </thead>
      <tbody>
        ${lines.map(renderFlatLineRow).join('')}
      </tbody>
    </table>
  `;
}

// The totals and the payment instructions, as ONE block after the table.
//
// They used to be the table's <tfoot> rows plus a separate <footer>, and a
// long invoice printed with them pulled apart: the Total on one page and the
// payment instructions alone on the next, or Subtotal and GST at the foot of
// one page with Total at the top of the following. (Printed through real
// Chromium at every length across a page boundary, that happened for roughly
// one length in five.) CSS can't fix it from there — Chromium ignores
// break-after: avoid between table rows — but it does keep a plain block
// whole when it asks (break-inside: avoid, see print.css.js), so the end of
// the invoice is a block. Worst case it carries over to the last page by
// itself, totals and payment instructions together, which reads as an
// intentional closing page rather than a stray fragment.
//
// Each line is label-left, amount-right across the full width — the same look
// the tfoot rows had, whichever table (hourly or flat) it follows.
function renderTotalsBlock({ subtotalCents, gstCents, pstCents, totalCents, chargeGst, chargePst, gstRatePercent, pstRatePercent, business }) {
  const line = (label, cents, ruled) =>
    `<div class="doc-totals-line${ruled ? ' doc-totals-line--rule' : ''}"><span>${label}</span><span>${formatCents(cents)}</span></div>`;
  return `
  <div class="doc-end">
    ${line('Subtotal', subtotalCents, true)}
    ${chargeGst ? line(`GST (${gstRatePercent}%)`, gstCents, false) : ''}
    ${chargePst ? line(`PST (${pstRatePercent}%)`, pstCents, false) : ''}
    ${line('Total', totalCents, true)}
    <footer class="doc-footer">
      <p>${escapeHtml(business.paymentInstructions)}</p>
    </footer>
  </div>`;
}

/** `data` is the shape returned by invoices.getRenderData() — either a
 *  live-built draft view or a frozen post-issue snapshot; this function
 *  doesn't need to know or care which, it just renders what it's given. */
function renderInvoiceHtml(data) {
  const { business, client, number, billingMode, issueDate, dueDate, isDraft } = data;

  const title = isDraft ? 'DRAFT INVOICE' : 'INVOICE';

  // A void invoice renders from its frozen snapshot exactly as it was issued —
  // so without a marker, a printed or saved copy is indistinguishable from the
  // live invoice that replaced it. `status` comes from the invoice row (see
  // getRenderData), never from the snapshot, so this can't be stale.

  // Only shown when the data actually carries a `quests` array. Everything
  // built from here on does; an invoice issued before this existed has only
  // the older single `quest: { name }` in its frozen snapshot, and an issued
  // invoice must render exactly as it was sent (schema/004-invoicing.sql,
  // rule 1) — so it keeps rendering without this line rather than silently
  // gaining one.
  const questNames = Array.isArray(data.quests) ? data.quests.map((q) => q.name).filter(Boolean) : [];

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(number || 'Draft Invoice')} — ${escapeHtml(business.fullName)}</title>
<style>${printCss}</style>
</head>
<body>
  <button type="button" class="doc-print-btn" id="doc-print-btn">Print / Save as PDF</button>
  ${isDraft ? '<div class="doc-draft-banner">DRAFT — not yet issued. This is a preview, not a document to send.</div>' : ''}
  ${data.status === 'void' ? '<div class="doc-void-banner">VOID — this invoice has been cancelled and is no longer payable.</div>' : ''}

  <header class="doc-header">
    <div>
      <h1>${escapeHtml(business.fullName)}</h1>
      <p class="doc-muted">${escapeHtml(business.jobTitle)}</p>
      <p>${nl2br(business.address)}</p>
      ${business.phone ? `<p>${escapeHtml(business.phone)}</p>` : ''}
      ${business.email ? `<p>${escapeHtml(business.email)}</p>` : ''}
      ${business.gstNumber ? `<p class="doc-muted">GST #: ${escapeHtml(business.gstNumber)}</p>` : ''}
    </div>
    <div class="doc-header__parties">
      <h2>${title}</h2>
      ${number ? `<p><strong>${escapeHtml(number)}</strong></p>` : '<p class="doc-muted">Not yet issued</p>'}
      ${issueDate ? `<p>Date: ${escapeHtml(issueDate)}</p>` : ''}
      ${dueDate ? `<p>Due: ${escapeHtml(dueDate)}</p>` : ''}
    </div>
  </header>

  <section class="doc-billto">
    <p class="doc-billto__label">Bill To:</p>
    <p><strong>${escapeHtml(client.name)}</strong></p>
    ${client.address ? `<p>${nl2br(client.address)}</p>` : ''}
    ${client.contactName ? `<p>Attention: ${escapeHtml(client.contactName)}</p>` : ''}
    ${client.email ? `<p>${escapeHtml(client.email)}</p>` : ''}
  </section>

  ${
    questNames.length > 0
      ? `<section class="doc-services">
    <p><span class="doc-services__label">Services Rendered for:</span> <strong>${escapeHtml(questNames.join(', '))}</strong></p>
  </section>`
      : ''
  }

  ${billingMode === 'flat' ? renderFlatLineTable(data) : renderHourlyLineTable(data)}
  ${renderTotalsBlock(data)}

  <script>document.getElementById('doc-print-btn').addEventListener('click', () => window.print());</script>
</body>
</html>`;
}

module.exports = { renderInvoiceHtml };
