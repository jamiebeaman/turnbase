-- Turnbase — a void invoice no longer holds the work it billed
--
-- Until now voiding an invoice only changed its status. The time entries and
-- expenses it had billed stayed stamped with its id (time_entries.invoice_id /
-- expenses.invoice_id), so the work could never go on another invoice: the
-- documented fix for a mistaken invoice, "void and reissue", got as far as
-- void and then found there was nothing left to bill, with no way back.
--
-- From now on invoices.voidInvoice() clears those stamps in the same step that
-- flips the status, so after a void the work is unbilled again — fix whatever
-- was wrong (a rate, a logged time, a task) and generate a new invoice. The
-- voided invoice itself is untouched: its number, its lines and its frozen
-- snapshot stay as the permanent record, and its number is never reused.
--
-- This migration applies the same rule to invoices that were voided BEFORE it
-- existed, so the data obeys one invariant — no void invoice holds any
-- time or expenses — rather than "...unless it was voided before 016". Plain
-- UPDATEs, no table rebuild (see schema/015's header for why a rebuild is
-- unsafe in this migration runner).
--
-- What it can't know: if someone voided an invoice to WRITE OFF the work (a
-- client who cancelled, say) rather than to correct it, that work becomes
-- billable again here, exactly as it would have under the new void. To keep
-- work out of future invoices, mark its tasks non-billable.

UPDATE time_entries
   SET invoice_id = NULL
 WHERE invoice_id IN (SELECT id FROM invoices WHERE status = 'void');

UPDATE expenses
   SET invoice_id = NULL
 WHERE invoice_id IN (SELECT id FROM invoices WHERE status = 'void');
