// =====================================================================
// Turnbase business config — invoice header/footer, numbering, and which
// tax jurisdiction to use.
//
// This file is NEVER read from here. Copy it to your real config path
// (printed by `turnbase init`, normally ~/.config/turnbase/business.config.js)
// and fill in the values marked REPLACE BEFORE USE. Nothing under this
// checkout is ever your data — that's what keeps this repo safe to
// publish — and that includes this file itself.
//
//   cp config/business.config.example.js ~/.config/turnbase/business.config.js
// =====================================================================

module.exports = {
  // -------------------------------------------------------------------
  // Header — appears at the top of every invoice
  // -------------------------------------------------------------------

  // REPLACE BEFORE USE — your full name, as it should appear on invoices.
  fullName: 'REPLACE BEFORE USE',

  // Printed under your name. Keep it plain and professional — this is one
  // of the places the RPG theme must never leak into (see HOW-IT-WORKS.md).
  jobTitle: 'REPLACE BEFORE USE — e.g. Independent Software Contractor',

  // Multi-line: use \n for line breaks. Printed under your name/title.
  address: 'REPLACE BEFORE USE\n123 Main St\nCity, PROVINCE X0X 0X0',

  phone: 'REPLACE BEFORE USE — (000) 555-0100',
  email: 'REPLACE BEFORE USE — you@example.com',

  // Leave blank until you're GST-registered — the invoice simply omits
  // this line rather than printing "GST#: " when it's empty. See
  // revenue_summary (Phase 4) for the threshold that determines when
  // registration stops being optional.
  gstNumber: '',

  // -------------------------------------------------------------------
  // Footer
  // -------------------------------------------------------------------

  paymentInstructions: 'Make all cheques payable to "REPLACE BEFORE USE". Thank you.',

  // Invoice numbering (counting up or random, a start-from value, an
  // optional prefix) is not set here — it lives in the Invoices page's
  // settings in the tavern UI, per profile. An `invoiceNumberPrefix` left
  // over in an older config file is ignored.

  // Net payment terms in days, used to compute a default due date from
  // the issue date. 15 is a common default for freelance/contract work.
  paymentTermsDays: 15,

  // -------------------------------------------------------------------
  // Tax jurisdiction — points at a file under config/jurisdictions/.
  // Only 'ca-bc' (British Columbia, Canada) exists today. Adding another
  // province or country is a new file there, not a code change here.
  // -------------------------------------------------------------------
  jurisdiction: 'ca-bc',
};
