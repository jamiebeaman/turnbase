-- Turnbase — invoices that cover several quests (an invoice "by client")
--
-- Until now an invoice belonged to exactly one quest: invoices.project_id is
-- NOT NULL. An invoice by client bills every invoiceable hourly quest linked
-- to one client at once, one line per quest, so "which quest(s) is this
-- invoice for" needs its own table.
--
--   invoice_projects  the authoritative answer: one row per (invoice, quest)
--                     it covers. EVERY invoice has at least one, a
--                     single-quest invoice and an uploaded one included — the
--                     backfill below gives each existing invoice its row.
--   invoices.scope    'quest' (what everything so far is) or 'client'
--   invoice_lines.level  0 = a normal billed line. 1 = an indented
--                     itemization row under a quest's line: one of the major
--                     tasks that make up its time, shown with its time but
--                     carrying amount 0, because the quest line above it
--                     already holds the money. Totals are sums of
--                     amount_cents, so level-1 rows never change them.
--
-- WHY invoices.project_id IS STILL THERE, AND NOT NULLABLE. Relaxing NOT NULL
-- in SQLite means rebuilding the table (create, copy, drop, rename), and that
-- is unsafe in this migration runner: every migration runs inside a
-- transaction with foreign keys ON, where PRAGMA foreign_keys = OFF is a
-- no-op, so DROP TABLE invoices would fire the foreign-key actions and delete
-- every invoice_lines row (ON DELETE CASCADE) and clear every time_entries /
-- expenses invoice_id stamp (ON DELETE SET NULL) — the entire billing trail.
-- (Checked directly, including with defer_foreign_keys.) So the column stays
-- as it was, and for a client invoice it holds an ANCHOR: the lowest-id quest
-- it covers. Nothing should read it to answer "which quests" — use
-- invoice_projects. It is kept filled in because it's required, and because
-- invoices.listInvoices also matches on it as a belt-and-braces fallback.
--
-- invoice_projects.project_id deliberately has no ON DELETE CASCADE, for the
-- same reason invoices.project_id doesn't: a financial record must outlive an
-- attempt to delete a quest it billed. quests.deleteQuest checks this table
-- and refuses cleanly, rather than letting a raw foreign-key error surface.

CREATE TABLE invoice_projects (
  invoice_id  INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  project_id  INTEGER NOT NULL REFERENCES projects(id),
  PRIMARY KEY (invoice_id, project_id)
);

CREATE INDEX idx_invoice_projects_project ON invoice_projects (project_id);

INSERT INTO invoice_projects (invoice_id, project_id)
  SELECT id, project_id FROM invoices;

ALTER TABLE invoices ADD COLUMN scope TEXT NOT NULL DEFAULT 'quest' CHECK (scope IN ('quest', 'client'));

ALTER TABLE invoice_lines ADD COLUMN level INTEGER NOT NULL DEFAULT 0 CHECK (level IN (0, 1));
