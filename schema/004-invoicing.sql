-- Turnbase — Phase 4: invoices, invoice lines, expenses
--
-- Two invariants that shape every column here, both from the plan this is
-- built against:
--
-- 1. An invoice is immutable once it leaves 'draft'. invoice_lines are
--    written once, at draft creation, from the task tree and expenses as
--    they stand *right then* — never re-derived from live data again.
--    Once issued, snapshot_json additionally freezes everything needed to
--    reproduce the rendered document byte-for-byte, including business
--    config values that could themselves change later (an address, a
--    rate). Rendering an issued invoice must only ever read invoice_lines/
--    snapshot_json, never re-query tasks or time_entries.
-- 2. Invoice numbers are gapless and sequential per year. That's only
--    possible if numbers are allocated at *issue* time, not draft-creation
--    time — a draft can be generated, reviewed, and discarded without ever
--    being sent, and if discarding a draft could leave a hole in the
--    sequence, "gapless" wouldn't hold. So number/number_year/
--    number_sequence are nullable, populated exactly once, by
--    invoices.issueInvoice() inside a BEGIN IMMEDIATE transaction
--    (verified safe against two separate processes racing for the same
--    file — see HOW-IT-WORKS.md).

CREATE TABLE invoices (
  id                INTEGER PRIMARY KEY,
  project_id        INTEGER NOT NULL REFERENCES projects(id),
  client_id         INTEGER NOT NULL REFERENCES clients(id),
  number            TEXT UNIQUE,   -- e.g. "2026-004"; NULL until issued
  number_year       INTEGER,
  number_sequence   INTEGER,
  status            TEXT NOT NULL DEFAULT 'draft'
                    CHECK (status IN ('draft', 'issued', 'paid', 'void')),
  issue_date        TEXT,
  due_date          TEXT,
  paid_date         TEXT,
  subtotal_cents    INTEGER NOT NULL DEFAULT 0,
  gst_cents         INTEGER NOT NULL DEFAULT 0,
  pst_cents         INTEGER NOT NULL DEFAULT 0,
  total_cents       INTEGER NOT NULL DEFAULT 0,
  charge_gst        INTEGER NOT NULL DEFAULT 0 CHECK (charge_gst IN (0, 1)),
  charge_pst        INTEGER NOT NULL DEFAULT 0 CHECK (charge_pst IN (0, 1)),
  -- Full render-time snapshot (business config, client, line items, totals
  -- as rendered) written once at issue. Absent while draft.
  snapshot_json     TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- No ON DELETE CASCADE on project_id/client_id: invoices are financial
-- records that must outlive an attempt to delete the quest or client they
-- belong to. quests.deleteQuest / clients.deleteClient check for this and
-- refuse with a clear error rather than let a raw FK violation surface.
CREATE INDEX idx_invoices_project ON invoices(project_id);
CREATE INDEX idx_invoices_client ON invoices(client_id);
CREATE UNIQUE INDEX idx_invoices_number_year_sequence ON invoices(number_year, number_sequence);

CREATE TABLE invoice_lines (
  id             INTEGER PRIMARY KEY,
  invoice_id     INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind IN ('task', 'expense')),
  description    TEXT NOT NULL,
  minutes        INTEGER,   -- kind='task' only
  rate_cents     INTEGER,   -- kind='task' only: the per-hour rate used for this line
  amount_cents   INTEGER NOT NULL,
  taxable        INTEGER NOT NULL DEFAULT 1 CHECK (taxable IN (0, 1)),
  sort_order     INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX idx_invoice_lines_invoice ON invoice_lines(invoice_id);

CREATE TABLE expenses (
  id             INTEGER PRIMARY KEY,
  project_id     INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  description    TEXT NOT NULL,
  amount_cents   INTEGER NOT NULL CHECK (amount_cents > 0),
  incurred_on    TEXT,   -- ISO date; when the expense happened, not when it's logged
  billable       INTEGER NOT NULL DEFAULT 1 CHECK (billable IN (0, 1)),
  -- Re-billed expenses are normally GST-able even though the underlying
  -- purchase might not have been — this flag is about *this* invoice line,
  -- not about what the user themselves paid tax on when they bought it.
  taxable        INTEGER NOT NULL DEFAULT 1 CHECK (taxable IN (0, 1)),
  -- Set once this expense is pulled onto an invoice, so it isn't offered
  -- again on the next draft for the same quest. ON DELETE SET NULL: if the
  -- invoice itself is later deleted (only ever possible while draft — see
  -- invoices.js), the expense becomes billable again rather than vanishing.
  invoice_id     INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_expenses_project ON expenses(project_id);

-- Marks which logged time has already been billed, the same way
-- expenses.invoice_id does — without this, a second draft for a quest
-- would re-bill time a previous invoice already covered, since a task's
-- rolled-up total (tasks.getTaskTree) is otherwise just its all-time sum,
-- with no memory of what's already gone out on an invoice. ON DELETE SET
-- NULL for the same reason as expenses: deleting a still-draft invoice
-- must give the time back, not lose track of it.
ALTER TABLE time_entries ADD COLUMN invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL;
