-- Turnbase v2: itemized expenses on a contract, reimbursed alongside its
-- main fee/rate.
--
-- A brand-new table, unlike schema/009-invoice-billing-mode.sql's ALTER
-- (which had to avoid invoice_lines.kind's table-level CHECK): there's no
-- existing table to avoid touching here, so this one can just declare
-- amount_cents > 0 directly in its own CREATE TABLE, the same shape
-- expenses(...) already uses (schema/004-invoicing.sql).
--
-- ON DELETE CASCADE, unlike invoice_lines'/expenses' own project-scoped
-- CASCADE onto a financial record that must outlive its quest: a contract
-- can only ever be deleted while it's still a draft (contracts.js's
-- deleteContract refuses on anything 'final' — schema/005-contracts.sql),
-- so this can only ever cascade-delete a draft's own rows, never touch a
-- permanent record.

CREATE TABLE contract_expenses (
  id             INTEGER PRIMARY KEY,
  contract_id    INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
  description    TEXT NOT NULL,
  amount_cents   INTEGER NOT NULL CHECK (amount_cents > 0),
  sort_order     INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX idx_contract_expenses_contract ON contract_expenses(contract_id);
