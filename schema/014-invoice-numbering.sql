-- Turnbase — invoice numbering convention, now a per-profile setting
--
-- Until now an invoice number was always "<prefix><year>-<NNN>", the prefix
-- lived in business.config.js, and the sequence restarted every January. The
-- numbering convention is now chosen on the Invoices page instead:
--
--   mode      'increment' — a single counter that never resets, "<prefix>NNNN"
--                           (at least 4 digits, zero-padded)
--             'random'    — "<prefix>" + a random 4-character A-Z0-9 code
--   start     the LAST number already used, for continuing an existing
--             system: the next invoice is max(start, last issued) + 1, so the
--             default 0 makes the first invoice 0001, and typing 1041 makes
--             the next one 1042. Lowering it below what's already been issued
--             changes nothing; raising it skips ahead.
--   prefix    optional text in front of the number
--
-- One row, enforced by CHECK (id = 1), and SEEDED here so a read never has to
-- decide what "not configured yet" means. Per profile like everything else:
-- each profile has its own database.
--
-- Invoices already issued keep their numbers. Their "2026-005" style rows have
-- number_year / number_sequence set; the new counter ignores them entirely, so
-- the two conventions can sit side by side in one table.
--
-- How an issued number is stored (see invoices.issueInvoice):
--   increment  number_year NULL, number_sequence = n  (the counter)
--   random     number_year NULL, number_sequence NULL
--   drafts and uploaded invoices never get a number at all (all three NULL)
-- The partial unique index below is what protects the counter: two increment
-- invoices can never share a sequence, while random / draft / uploaded rows
-- (sequence NULL) are outside it. The older UNIQUE (number_year,
-- number_sequence) index from 004 still protects the legacy per-year rows, and
-- UNIQUE (number) protects every number of every kind, random ones included.
--
-- The old business.config.js `invoiceNumberPrefix` is NOT carried over. It
-- was empty in every existing config, and a stale value silently reappearing
-- in front of every number would be worse than setting it once on the page.
-- A leftover key in an older config file is simply ignored.

CREATE TABLE invoice_settings (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  number_mode    TEXT    NOT NULL DEFAULT 'increment' CHECK (number_mode IN ('increment', 'random')),
  number_start   INTEGER NOT NULL DEFAULT 0 CHECK (number_start >= 0),
  number_prefix  TEXT    NOT NULL DEFAULT ''
);

INSERT INTO invoice_settings (id) VALUES (1);

CREATE UNIQUE INDEX idx_invoices_number_increment
  ON invoices (number_sequence)
  WHERE number_year IS NULL AND number_sequence IS NOT NULL;
