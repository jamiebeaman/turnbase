-- Turnbase — Phase 6: tax category on expenses
--
-- Bucketing expenses into CRA Form T2125 Part 4 categories (for
-- src/core/tax.js's worksheet) needs to know which category each expense
-- belongs to — there's no reliable way to infer that from a free-text
-- description, so this adds an explicit, optional column instead. NULL
-- means "not yet categorized" — the worksheet buckets those separately
-- and flags them for review, rather than guessing or silently dropping
-- them from the total.
--
-- The category keys here are the single source of truth for what's valid;
-- config/t2125-categories.js maps the exact same keys to display
-- labels/reference line numbers. The two lists are kept in sync by hand —
-- same pattern as tasks.VALID_URGENCY and its own CHECK constraint — so
-- adding a category means updating both files, deliberately, not just one.

ALTER TABLE expenses ADD COLUMN tax_category TEXT
  CHECK (tax_category IN (
    'advertising',
    'meals_entertainment',
    'bad_debts',
    'insurance',
    'interest_bank_charges',
    'business_taxes_licenses',
    'office_expenses',
    'supplies',
    'professional_fees',
    'management_fees',
    'rent',
    'repairs_maintenance',
    'salaries_wages',
    'property_taxes',
    'travel',
    'utilities',
    'fuel',
    'delivery_freight',
    'motor_vehicle',
    'other'
  ));
