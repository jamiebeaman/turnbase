-- Turnbase v2: billing mode on invoices, for flat-fee invoicing
--
-- A flat-fee invoice needs to render without any per-task time/rate
-- itemization — a single "project fee" line instead of a table of hours.
-- That distinction lives here, on the invoice itself, deliberately NOT as
-- a third value on invoice_lines.kind ('task'/'expense'): that column has
-- a table-level CHECK inside invoice_lines' own CREATE TABLE
-- (schema/004-invoicing.sql), and SQLite has no ALTER TABLE support for
-- changing a table-level CHECK short of the full 12-step table-rebuild
-- procedure — a bad trade for adding one enum label to a table whose own
-- header declares it immutable once written. A column-level CHECK on a
-- newly ADDed column, on the other hand, is exactly what ALTER TABLE
-- supports (the same shape schema/006-tax-category.sql already used).
--
-- The flat-fee line itself is still stored as an ordinary kind='task' row
-- with minutes/rate_cents left NULL — both are already nullable, and
-- their own column comments already say "kind='task' only," so a NULL
-- rate/minutes on a kind='task' line was already an anticipated shape,
-- not a new one.
--
-- DEFAULT 'hourly' backfills every existing invoice — every one of them
-- really was billed hourly, since flat-fee invoicing didn't exist before
-- this migration.

ALTER TABLE invoices ADD COLUMN billing_mode TEXT NOT NULL DEFAULT 'hourly'
  CHECK (billing_mode IN ('hourly', 'flat'));
