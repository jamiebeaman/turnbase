'use strict';

// Shared across every document renderer (invoices now; contracts and the
// tax worksheet in later phases) — kept out of src/core/ because it's
// purely an HTML-output concern, not a business rule.

function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
}

module.exports = { escapeHtml };
