'use strict';

// Shared print stylesheet for every generated document — invoices,
// contracts, and the tax worksheet. Strictly professional: no RPG theme,
// no VT323, nothing shared with or imported from public/tavern.css. That
// boundary is what keeps client-facing (and accountant-facing) documents
// looking like client-facing documents — see HOW-IT-WORKS.md.

module.exports = `
  @page {
    size: letter;
    margin: 0.75in;
  }

  * {
    box-sizing: border-box;
  }

  /* On screen, this reads as a portrait page floating on a neutral
     backdrop — the way a PDF viewer or Word/Docs shows a document — rather
     than text running edge-to-edge across whatever width the browser
     window happens to be. None of this applies once actually printing:
     @page's own margin handles that, and a printed page doesn't get a
     shadow or backdrop drawn around itself. See @media print below. */
  html {
    background: #d8d8d8;
  }

  body {
    margin: 0 auto;
    max-width: 8.5in;
    min-height: 11in;
    padding: 0.75in;
    background: #fff;
    box-shadow: 0 0 16px rgba(0, 0, 0, 0.35);
    font-family: -apple-system, "Segoe UI", Helvetica, Arial, sans-serif;
    font-size: 11pt;
    line-height: 1.45;
    color: #1a1a1a;
  }

  h1, h2, h3 {
    margin: 0;
    font-weight: 600;
  }

  p {
    margin: 0 0 0.3em;
  }

  table {
    width: 100%;
    border-collapse: collapse;
    margin-top: 1em;
  }

  th, td {
    text-align: left;
    padding: 0.45em 0.5em;
  }

  th {
    border-bottom: 1.5px solid #1a1a1a;
    font-size: 0.85em;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    color: #444;
  }

  td {
    border-bottom: 1px solid #ddd;
  }

  tfoot td {
    border-bottom: none;
  }

  .doc-right {
    text-align: right;
    white-space: nowrap;
  }

  .doc-muted {
    color: #555;
  }

  .doc-total-row td {
    border-top: 1.5px solid #1a1a1a;
    font-weight: 600;
  }

  .doc-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    margin-bottom: 2em;
  }

  .doc-header__parties {
    text-align: right;
  }

  .doc-billto {
    margin-bottom: 2em;
  }

  .doc-billto__label {
    color: #555;
    margin-bottom: 0.3em;
  }

  /* "Services Rendered for: <quest name(s)>" — says what the invoice is
     billing for, between Bill To and the line table. */
  .doc-services {
    margin: 0 0 0.25em;
  }

  .doc-services__label {
    color: #555;
  }

  /* An itemization row under a quest's own line: one of the major tasks
     that make up that quest's time. Informational only (the quest line
     above it carries the money), so it reads lighter and indented. */
  .doc-line--sub td {
    border-bottom-color: #eee;
    color: #555;
    font-size: 0.92em;
  }

  .doc-line--sub td:first-child {
    padding-left: 2em;
  }

  /* The totals and payment instructions, one block after the invoice table
     (see renderTotalsBlock in invoice.html.js for why they're a block and not
     tfoot rows). Each totals line is label-left, amount-right. */
  .doc-end {
    margin-top: 0;
  }

  .doc-totals-line {
    display: flex;
    justify-content: space-between;
    padding: 0.45em 0.5em;
  }

  .doc-totals-line--rule {
    border-top: 1.5px solid #1a1a1a;
    font-weight: 600;
  }

  .doc-footer {
    margin-top: 3em;
    border-top: 1px solid #ddd;
    padding-top: 1em;
  }

  .doc-draft-banner {
    background: #fff3cd;
    border: 1px solid #e0c46c;
    padding: 0.6em 1em;
    margin-bottom: 1.5em;
    font-weight: 600;
  }

  /* A cancelled invoice. Reads as a stop sign next to .doc-draft-banner's
     caution: it prints, on purpose — the point is that a PDF saved from a void
     invoice can never pass for a live one. */
  .doc-void-banner {
    background: #f8d7da;
    border: 1px solid #d98a92;
    color: #6b1d24;
    padding: 0.6em 1em;
    margin-bottom: 1.5em;
    font-weight: 700;
  }

  /* Same visual weight as .doc-draft-banner but a separate class, on
     purpose: this one is never conditional on status the way the draft
     banner is — the tax worksheet always shows it, every time, since it's
     explicitly a bookkeeping summary rather than a filed return, not just
     while a "draft" of something more official is still being drawn up. */
  .doc-disclaimer {
    background: #fff3cd;
    border: 1px solid #e0c46c;
    padding: 0.6em 1em;
    margin-bottom: 1.5em;
    font-size: 0.9em;
  }

  .doc-summary {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 0.3em 1em;
    margin-bottom: 2em;
    max-width: 20em;
  }

  .doc-summary dt {
    color: #555;
  }

  .doc-summary dd {
    margin: 0;
    text-align: right;
    font-weight: 600;
  }

  .doc-summary dt.doc-summary__total,
  .doc-summary dd.doc-summary__total {
    border-top: 1.5px solid #1a1a1a;
    padding-top: 0.3em;
    font-weight: 700;
  }

  /* Flags a row needing attention (e.g. uncategorized expenses) without
     the alarm-red already used for actual errors elsewhere in the app —
     nothing here is wrong, just unresolved. */
  .doc-flag {
    color: #8a6300;
    font-style: italic;
  }

  .doc-notes {
    color: #555;
    font-size: 0.85em;
    margin-top: 0.75em;
  }

  /* Floating screen-only toolbar. window.print() is what actually produces
     a PDF here — via the browser's own print dialog, choosing "Save as
     PDF" as the destination — there's no server-side PDF generation,
     consistent with this project having zero npm dependencies. Must be
     hidden under @media print below, or it would print into the document
     itself. */
  .doc-print-btn {
    position: fixed;
    top: 1rem;
    right: 1rem;
    padding: 0.5em 1.1em;
    font: inherit;
    font-size: 0.9rem;
    color: #fff;
    background: #1a1a1a;
    border: none;
    cursor: pointer;
  }

  .doc-print-btn:hover {
    background: #3a3a3a;
  }

  @media print {
    html {
      background: none;
    }

    body {
      margin: 0;
      max-width: none;
      min-height: 0;
      padding: 0;
      box-shadow: none;
      -webkit-print-color-adjust: exact;
    }

    .doc-print-btn {
      display: none;
    }

    /* A long invoice flows onto further pages — there's no fixed-height box
       to overflow — but left to the browser's defaults a row can split across
       a page break. Scoped to .doc-lines (the invoice's own tables) so
       contracts and the tax worksheet lay out exactly as before. */
    .doc-lines thead {
      display: table-header-group;
    }

    .doc-lines tr {
      break-inside: avoid;
      page-break-inside: avoid;
    }

    /* The totals and the payment instructions stay one piece: if they don't
       fit on the page the last line item is on, they move to the next page
       together. Everything that tried to do this from inside the table
       (break-after: avoid on rows, tfoot behaviour) was ignored by Chromium
       — checked by printing real invoices at every length across a page
       boundary — whereas a plain block honours this reliably. */
    .doc-end {
      break-inside: avoid;
      page-break-inside: avoid;
    }
  }
`;
