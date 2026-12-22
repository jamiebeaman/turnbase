-- Turnbase v2: uploading a services agreement created outside Turnbase.
--
-- A separate table, unlike uploaded invoices (which stay inside invoices
-- itself — schema/011-uploaded-invoices.sql): contracts has three
-- constraints an uploaded document structurally can't satisfy, and none
-- of them are relaxable via ALTER TABLE — kind NOT NULL + CHECK,
-- scope_description NOT NULL, and the flat/hourly mutual-exclusivity CHECK
-- spanning value_cents/rate_cents/max_hours (schema/005-contracts.sql).
--
-- No ON DELETE CASCADE on project_id/client_id — same "a document outlives
-- an attempt to delete its quest or client" reasoning contracts and
-- invoices already use. This is exactly why quests.deleteQuest() and
-- clients.deleteClient() both need a third COUNT(*) guard against this
-- table alongside their existing invoices/contracts checks: without it, a
-- quest or client whose only paper trail is an uploaded contract becomes
-- silently deletable, the same gap a missing invoices/contracts guard
-- would leave.

CREATE TABLE uploaded_contracts (
  id                  INTEGER PRIMARY KEY,
  project_id          INTEGER NOT NULL REFERENCES projects(id),
  client_id           INTEGER NOT NULL REFERENCES clients(id),
  title               TEXT NOT NULL,
  effective_date      TEXT NOT NULL,   -- ISO date
  file_path           TEXT NOT NULL,
  file_mime_type      TEXT,
  original_filename   TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_uploaded_contracts_project ON uploaded_contracts(project_id);
CREATE INDEX idx_uploaded_contracts_client ON uploaded_contracts(client_id);
