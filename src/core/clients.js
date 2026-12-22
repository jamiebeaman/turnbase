'use strict';

// A client is who a quest gets billed to (schema/003-clients.sql). Deferred
// all the way from Phase 1 — nothing in quest tracking needs one; invoicing
// does — so it stays a small, standalone module: no task/time awareness at
// all, just a record and the checks needed to keep it from being deleted
// out from under an invoice.

const { ValidationError, NotFoundError } = require('./errors');

function mapClientRow(row) {
  return {
    id: row.id,
    name: row.name,
    contactName: row.contact_name,
    email: row.email,
    address: row.address,
    createdAt: row.created_at,
  };
}

function createClient(db, { name, contactName = null, email = null, address = null } = {}) {
  const trimmedName = (name || '').trim();
  if (!trimmedName) throw new ValidationError('a client needs a name');

  const result = db
    .prepare('INSERT INTO clients (name, contact_name, email, address) VALUES (?, ?, ?, ?)')
    .run(trimmedName, contactName || null, email || null, address || null);

  return getClientById(db, result.lastInsertRowid);
}

function getClientById(db, id) {
  const row = db.prepare('SELECT * FROM clients WHERE id = ?').get(id);
  return row ? mapClientRow(row) : null;
}

function requireClient(db, id) {
  const client = getClientById(db, id);
  if (!client) throw new NotFoundError(`no client with id ${id}`);
  return client;
}

function listClients(db) {
  return db
    .prepare('SELECT * FROM clients ORDER BY name, id')
    .all()
    .map(mapClientRow);
}

function updateClient(db, id, patch = {}) {
  const existing = requireClient(db, id);
  const next = { ...existing };

  if (patch.name !== undefined) {
    const name = (patch.name || '').trim();
    if (!name) throw new ValidationError('name cannot be empty');
    next.name = name;
  }
  if (patch.contactName !== undefined) next.contactName = patch.contactName;
  if (patch.email !== undefined) next.email = patch.email;
  if (patch.address !== undefined) next.address = patch.address;

  db.prepare('UPDATE clients SET name = ?, contact_name = ?, email = ?, address = ? WHERE id = ?').run(
    next.name,
    next.contactName,
    next.email,
    next.address,
    id
  );

  return getClientById(db, id);
}

/**
 * Deletes a client. Refuses if any invoice references it — invoices.
 * client_id has no cascading delete (same reason as quests.deleteQuest's
 * guard: a financial record must outlive an attempt to delete who it was
 * billed to), so this catches that before it becomes a raw FK error.
 */
function deleteClient(db, id) {
  requireClient(db, id);
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM invoices WHERE client_id = ?').get(id);
  if (n > 0) {
    throw new ValidationError(`cannot delete this client — it has ${n} invoice${n === 1 ? '' : 's'}`);
  }
  const { c } = db.prepare('SELECT COUNT(*) AS c FROM contracts WHERE client_id = ?').get(id);
  if (c > 0) {
    throw new ValidationError(`cannot delete this client — it has ${c} contract${c === 1 ? '' : 's'}`);
  }
  // A third, independent COUNT — uploaded_contracts is its own table, not
  // a status on contracts (schema/012-uploaded-contracts.sql), so a client
  // whose only paper trail is an uploaded contract wouldn't be caught by
  // the check above at all without this. Same gap quests.deleteQuest's
  // guard needed the same fix for.
  const { u } = db.prepare('SELECT COUNT(*) AS u FROM uploaded_contracts WHERE client_id = ?').get(id);
  if (u > 0) {
    throw new ValidationError(`cannot delete this client — it has ${u} uploaded contract${u === 1 ? '' : 's'}`);
  }
  db.prepare('DELETE FROM clients WHERE id = ?').run(id);
}

module.exports = {
  createClient,
  getClientById,
  listClients,
  updateClient,
  deleteClient,
};
