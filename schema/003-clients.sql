-- Turnbase — Phase 4: clients
--
-- Deferred all the way from Phase 1: nothing in quest tracking needs a
-- client record, invoicing does. client_id is nullable — a quest can exist
-- (and be worked) with no client attached; it only becomes required at the
-- point of actually generating an invoice (enforced in src/core/invoices.js,
-- not here).

CREATE TABLE clients (
  id             INTEGER PRIMARY KEY,
  name           TEXT NOT NULL,   -- company name, or a person's name if there's no company
  contact_name   TEXT,            -- "Attention: First Last" on the invoice
  email          TEXT,
  address        TEXT,            -- free-form, multi-line
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- ON DELETE SET NULL, not CASCADE: deleting a client shouldn't take the
-- quest down with it, only unlink it. (Deleting a client that has invoices
-- is blocked at the application level — see clients.js — since an invoice
-- always needs a client_id of its own; see schema/004-invoicing.sql.)
ALTER TABLE projects ADD COLUMN client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL;
