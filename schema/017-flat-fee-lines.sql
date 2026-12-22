-- Turnbase — a flat fee can go on an invoice by client
--
-- Until now "has this quest's flat fee been billed?" was answered from the
-- invoices table alone: any non-void invoice whose project_id is the quest and
-- whose billing_mode is 'flat'. That only works while a flat fee can appear on
-- nothing but its own quest's invoice. An invoice by client covers several
-- quests (invoice_projects), its project_id is just an anchor, and from now on
-- it can carry flat fees alongside hourly lines — so the answer has to come
-- from the fee's own line instead.
--
-- invoice_lines.fee_project_id names the quest whose flat fee a line bills;
-- it's NULL on every other line (hourly time, expenses, itemization rows).
-- invoices.flatFeeConsumed() now asks "is there a fee line for this quest on
-- an invoice that isn't void?", which reads the same for a quest's own
-- invoice and an invoice by client.
--
-- The backfill marks the fee line on every flat invoice written so far: a
-- flat invoice has at most one task line, and that line is the fee (an
-- expenses-only flat invoice, written once the fee was already billed, has
-- none, and correctly gets nothing). Uploaded invoices have no lines, and
-- never counted as billing a fee, so nothing changes for them either.
--
-- Additive only — a column and an index, no table rebuild (see schema/015's
-- header for why a rebuild is unsafe in this migration runner).

ALTER TABLE invoice_lines ADD COLUMN fee_project_id INTEGER REFERENCES projects(id);

UPDATE invoice_lines
   SET fee_project_id = (SELECT project_id FROM invoices WHERE invoices.id = invoice_lines.invoice_id)
 WHERE kind = 'task'
   AND minutes IS NULL
   AND invoice_id IN (SELECT id FROM invoices WHERE billing_mode = 'flat');

CREATE INDEX idx_invoice_lines_fee_project ON invoice_lines (fee_project_id);
