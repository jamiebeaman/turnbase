// CRA Form T2125 (Statement of Business or Professional Activities), Part 4
// expense categories — federal, not provincial: unlike GST/PST rates
// (config/jurisdictions/), these don't vary by province, so this file
// lives on its own rather than inside config/jurisdictions/ca-bc.js.
//
// The `key` values here are the exact same set schema/006-tax-category.sql's
// CHECK constraint allows on expenses.tax_category — the two lists are kept
// in sync by hand, deliberately (see that migration's header comment).
//
// `lineNumber` is a best-effort reference, not a guarantee: CRA revises the
// T2125 form periodically, and these are current as of recent tax years
// from general knowledge, not verified against any specific year's actual
// form. Confirm the line number against the real form for the year you're
// filing before transcribing anything from Turnbase's worksheet onto it —
// see HOW-IT-WORKS.md and the worksheet's own on-page disclaimer. This is
// general bookkeeping information, not tax advice.

module.exports = {
  advertising: { label: 'Advertising', lineNumber: '8521' },
  meals_entertainment: {
    label: 'Meals and entertainment',
    lineNumber: '8523',
    note: 'CRA generally allows only 50% of this as a deduction — Turnbase totals the full amount logged; apply the 50% limit yourself before filing.',
  },
  bad_debts: { label: 'Bad debts', lineNumber: '8590' },
  insurance: { label: 'Insurance', lineNumber: '8690' },
  interest_bank_charges: { label: 'Interest and bank charges', lineNumber: '8710' },
  business_taxes_licenses: {
    label: 'Business tax, fees, licences, dues, memberships, and subscriptions',
    lineNumber: '8760',
  },
  office_expenses: { label: 'Office expenses', lineNumber: '8810' },
  supplies: { label: 'Supplies', lineNumber: '8811' },
  professional_fees: { label: 'Legal, accounting, and other professional fees', lineNumber: '8860' },
  management_fees: { label: 'Management and administration fees', lineNumber: '8871' },
  rent: { label: 'Rent', lineNumber: '8910' },
  repairs_maintenance: { label: 'Repairs and maintenance', lineNumber: '8960' },
  salaries_wages: { label: 'Salaries, wages, and benefits', lineNumber: '9060' },
  property_taxes: { label: 'Property taxes', lineNumber: '9180' },
  travel: { label: 'Travel', lineNumber: '9200' },
  utilities: { label: 'Utilities', lineNumber: '9220' },
  fuel: { label: 'Fuel costs (except motor vehicles)', lineNumber: '9224' },
  delivery_freight: { label: 'Delivery, freight, and express', lineNumber: '9275' },
  motor_vehicle: { label: 'Motor vehicle expenses', lineNumber: '9281' },
  other: { label: 'Other expenses', lineNumber: '9270' },
};
