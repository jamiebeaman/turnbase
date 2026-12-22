// British Columbia, Canada — tax rates and thresholds as data, not code.
// Adding another province or country is a new file in this directory with
// the same shape, referenced by a business config's `jurisdiction` field —
// never a change to src/core/invoices.js itself.
//
// This is general information for structuring an invoice, not tax advice
// for your specific situation. Confirm with an accountant before relying
// on any of it, especially the PST default below.

module.exports = {
  code: 'ca-bc',
  displayName: 'British Columbia, Canada',

  taxes: [
    {
      code: 'GST',
      label: 'GST',
      ratePercent: 5,
      // A DEFAULT for a new invoice's charge_gst flag, not a rule the app
      // enforces — registration (and so charging it at all) is optional
      // below smallSupplierThresholdCents; the user decides per invoice,
      // informed by revenueSummary().
      defaultOn: false,
    },
    {
      code: 'PST',
      label: 'BC PST',
      ratePercent: 7,
      // Custom software development services are generally NOT subject to
      // BC PST, unlike packaged/off-the-shelf software — defaults off.
      defaultOn: false,
    },
  ],

  // CRA's small-supplier threshold: $30,000 CAD in worldwide taxable
  // supplies over the last four consecutive calendar quarters. Below this,
  // GST/HST registration is optional. invoices.revenueSummary() tracks a
  // rolling four-quarter total against this.
  smallSupplierThresholdCents: 3_000_000,

  // The default for a new expense's `taxable` flag — a re-billed
  // third-party cost is normally GST-able even when the underlying
  // purchase wasn't taxable to the contractor themselves.
  taxExpensesDefault: true,
};
