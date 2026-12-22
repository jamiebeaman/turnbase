-- Turnbase — Phase 5: contracts
--
-- A generated services agreement for a quest, from
-- templates/ca-bc/services-agreement.md. Same immutability shape as
-- invoices (schema/004-invoicing.sql): draft while being drawn up, frozen
-- forever once finalized via a snapshot_json captured at that moment — a
-- contract already sent to a client must render identically no matter
-- what changes afterward in the business config, the client record, or
-- the quest itself.
--
-- No sequential numbering, unlike invoices: there's no accounting/audit
-- requirement for gapless contract numbers, so finalizing is a single
-- UPDATE rather than issueInvoice's BEGIN IMMEDIATE allocation dance.

CREATE TABLE contracts (
  id                  INTEGER PRIMARY KEY,
  project_id          INTEGER NOT NULL REFERENCES projects(id),
  client_id           INTEGER NOT NULL REFERENCES clients(id),
  status              TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'final')),
  kind                TEXT NOT NULL CHECK (kind IN ('flat', 'hourly')),
  value_cents         INTEGER,  -- kind='flat': the total fee
  rate_cents          INTEGER,  -- kind='hourly': per-hour rate
  max_hours           INTEGER,  -- kind='hourly': the cap the brief requires alongside hourly billing
  -- Purely descriptive planning input, never a billing value — the one
  -- deliberate exception to "Claude never assigns a time value," per the
  -- brief: an estimate for a contract is fine, an hour logged toward an
  -- invoice is not. Enforced by keeping this column entirely separate
  -- from time_entries/invoices — nothing anywhere sums estimated_hours
  -- into anything billable. See HOW-IT-WORKS.md.
  estimated_hours     INTEGER,
  scope_description   TEXT NOT NULL,
  effective_date      TEXT,     -- ISO date; set at finalize time if not given explicitly
  finalized_at        TEXT,
  snapshot_json       TEXT,     -- frozen render data, written once at finalize
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (
    (kind = 'flat' AND value_cents IS NOT NULL AND value_cents > 0 AND rate_cents IS NULL AND max_hours IS NULL)
    OR
    (kind = 'hourly' AND rate_cents IS NOT NULL AND rate_cents > 0 AND max_hours IS NOT NULL AND max_hours > 0 AND value_cents IS NULL)
  )
);

-- No ON DELETE CASCADE on project_id/client_id — same reasoning as
-- invoices: a finalized contract is a record that must outlive an
-- attempt to delete the quest or client it was written for.
-- quests.deleteQuest / clients.deleteClient check for this and refuse
-- with a clear error rather than let a raw FOREIGN KEY violation surface.
CREATE INDEX idx_contracts_project ON contracts(project_id);
CREATE INDEX idx_contracts_client ON contracts(client_id);
