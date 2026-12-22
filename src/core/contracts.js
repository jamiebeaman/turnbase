'use strict';

// Generated services agreements, drafted from a quest and a client, and
// immutable once finalized — same "draft then frozen" shape as invoices.js
// (schema/005-contracts.sql explains why finalizing needs no BEGIN
// IMMEDIATE the way issuing an invoice does: there's no sequential number
// to race over). This module is the only place that touches `contracts`
// directly.

const path = require('node:path');
const clientsCore = require('./clients');
const quests = require('./quests');
const { resolvePaths } = require('./paths');
const { storeContentAddressedFile } = require('./documents');
const { loadBusinessConfig } = require('./config');
const { todayIso, isValidIsoDate } = require('./tasks');
const { formatCents } = require('./money');
const { ValidationError, NotFoundError } = require('./errors');

function mapContractRow(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    clientId: row.client_id,
    source: 'generated',
    status: row.status,
    kind: row.kind,
    valueCents: row.value_cents,
    valueCentsFormatted: row.value_cents != null ? formatCents(row.value_cents) : null,
    rateCents: row.rate_cents,
    rateCentsFormatted: row.rate_cents != null ? formatCents(row.rate_cents) : null,
    maxHours: row.max_hours,
    estimatedHours: row.estimated_hours,
    scopeDescription: row.scope_description,
    effectiveDate: row.effective_date,
    finalizedAt: row.finalized_at,
    createdAt: row.created_at,
  };
}

/**
 * A services agreement created and signed outside Turnbase entirely,
 * recorded here for tracking — same relationship to `contracts` that
 * uploaded invoices have to `invoices`, except this lives in its own
 * table rather than a source column on the original one (see
 * schema/012-uploaded-contracts.sql for why). `status: 'uploaded'` is
 * synthetic — nothing in this table actually has a status column — so
 * the tavern UI's existing status-keyed action-button lookup handles this
 * shape with no special-casing, the same way listContracts() below folds
 * it into one array alongside real contracts.
 */
function mapUploadedContractRow(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    clientId: row.client_id,
    source: 'uploaded',
    status: 'uploaded',
    title: row.title,
    effectiveDate: row.effective_date,
    filePath: row.file_path,
    fileMimeType: row.file_mime_type,
    originalFilename: row.original_filename,
    createdAt: row.created_at,
  };
}

function getContract(db, id) {
  const row = db.prepare('SELECT * FROM contracts WHERE id = ?').get(id);
  return row ? mapContractRow(row) : null;
}

function requireContract(db, id) {
  const contract = getContract(db, id);
  if (!contract) throw new NotFoundError(`no contract with id ${id}`);
  return contract;
}

/**
 * Unions generated and uploaded contracts into the one shaped array every
 * caller already expects — two separate tables (see
 * schema/012-uploaded-contracts.sql for why), each with its own
 * independent id sequence, so re-sorted by createdAt in JS after both
 * queries come back rather than trying to ORDER BY id across a UNION
 * where "id DESC" wouldn't mean anything consistent between the two.
 */
function listContracts(db, { projectId } = {}) {
  const where = projectId != null ? 'WHERE project_id = ?' : '';
  const params = projectId != null ? [projectId] : [];
  const generated = db
    .prepare(`SELECT * FROM contracts ${where} ORDER BY created_at DESC, id DESC`)
    .all(...params)
    .map(mapContractRow);
  const uploaded = db
    .prepare(`SELECT * FROM uploaded_contracts ${where} ORDER BY created_at DESC, id DESC`)
    .all(...params)
    .map(mapUploadedContractRow);
  return [...generated, ...uploaded].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}

function mapContractExpenseRow(row) {
  return {
    id: row.id,
    contractId: row.contract_id,
    description: row.description,
    amountCents: row.amount_cents,
    amountCentsFormatted: formatCents(row.amount_cents),
    sortOrder: row.sort_order,
  };
}

function getContractExpenses(db, contractId) {
  return db
    .prepare('SELECT * FROM contract_expenses WHERE contract_id = ? ORDER BY sort_order, id')
    .all(contractId)
    .map(mapContractExpenseRow);
}

/**
 * Validates a raw expenses array (as taken from a request body — see
 * src/web/api.js) before createDraftContract writes anything. Kept as its
 * own pass, before the SAVEPOINT below opens, so a bad row is caught
 * before any write happens, not mid-transaction.
 */
function validateContractExpenses(expenses) {
  for (const expense of expenses) {
    if (!(expense.description || '').trim()) {
      throw new ValidationError('every contract expense needs a description');
    }
    if (!Number.isInteger(expense.amountCents) || expense.amountCents <= 0) {
      throw new ValidationError(
        `contract expense "${expense.description}" needs a positive integer amountCents`
      );
    }
  }
}

/**
 * Validates the payment fields for a contract kind — the same pairing the
 * schema's own CHECK constraint enforces (schema/005-contracts.sql), but
 * checked here first so a bad request gets a clear ValidationError message
 * naming the actual problem, rather than a raw CHECK constraint failure.
 */
function validatePaymentFields({ kind, valueCents, rateCents, maxHours }) {
  if (kind === 'flat') {
    if (!Number.isInteger(valueCents) || valueCents <= 0) {
      throw new ValidationError('a flat-fee contract needs a positive valueCents');
    }
    return;
  }
  if (kind === 'hourly') {
    if (!Number.isInteger(rateCents) || rateCents <= 0) {
      throw new ValidationError('an hourly contract needs a positive rateCents');
    }
    if (!Number.isInteger(maxHours) || maxHours <= 0) {
      throw new ValidationError('an hourly contract needs a positive maxHours cap');
    }
    return;
  }
  throw new ValidationError(`kind must be "flat" or "hourly", got "${kind}"`);
}

/**
 * Creates a draft contract. The quest needs contracts turned on and a
 * client linked first — same requirement as invoicing, and for the same
 * reason: there's nowhere else for "who is this document for" to come
 * from.
 */
function createDraftContract(
  db,
  quest,
  { kind, valueCents, rateCents, maxHours, estimatedHours, scopeDescription, expenses = [] } = {}
) {
  // Checked before clientId, same reasoning as invoices.createDraftInvoice's
  // equivalent guard — "contracts are off for this quest" is more
  // fundamental than "no client yet."
  if (!quest.contractsEnabled) {
    throw new ValidationError(`"${quest.name}" has contracts turned off — turn them on in the quest's settings first`);
  }
  if (!quest.clientId) {
    throw new ValidationError(`"${quest.name}" has no client linked yet — link one before drafting a contract`);
  }
  validatePaymentFields({ kind, valueCents, rateCents, maxHours });

  const trimmedScope = (scopeDescription || '').trim();
  if (!trimmedScope) throw new ValidationError('a contract needs a scope description');

  if (estimatedHours != null && (!Number.isInteger(estimatedHours) || estimatedHours < 0)) {
    throw new ValidationError('estimatedHours must be a non-negative integer');
  }

  validateContractExpenses(expenses);

  // SAVEPOINT, not BEGIN: the contract row and its expense rows need to
  // land together or not at all, whether this is called standalone or from
  // inside a caller's own already-open transaction — same reasoning as
  // invoices.createDraftInvoice.
  db.exec('SAVEPOINT create_draft_contract');
  try {
    const result = db
      .prepare(
        `INSERT INTO contracts (project_id, client_id, kind, value_cents, rate_cents, max_hours, estimated_hours, scope_description)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        quest.id,
        quest.clientId,
        kind,
        kind === 'flat' ? valueCents : null,
        kind === 'hourly' ? rateCents : null,
        kind === 'hourly' ? maxHours : null,
        estimatedHours ?? null,
        trimmedScope
      );
    const contractId = result.lastInsertRowid;

    expenses.forEach((expense, i) => {
      db.prepare(
        'INSERT INTO contract_expenses (contract_id, description, amount_cents, sort_order) VALUES (?, ?, ?, ?)'
      ).run(contractId, expense.description.trim(), expense.amountCents, i);
    });

    db.exec('RELEASE SAVEPOINT create_draft_contract');
    return getContract(db, contractId);
  } catch (err) {
    db.exec('ROLLBACK TO SAVEPOINT create_draft_contract');
    db.exec('RELEASE SAVEPOINT create_draft_contract');
    throw err;
  }
}

/** Only ever a draft — a finalized contract is a permanent record. */
function deleteContract(db, id) {
  const contract = requireContract(db, id);
  if (contract.status !== 'draft') {
    throw new ValidationError('only a draft contract can be deleted — a finalized one is a permanent record');
  }
  db.prepare('DELETE FROM contracts WHERE id = ?').run(id);
}

function getUploadedContract(db, id) {
  const row = db.prepare('SELECT * FROM uploaded_contracts WHERE id = ?').get(id);
  return row ? mapUploadedContractRow(row) : null;
}

function requireUploadedContract(db, id) {
  const contract = getUploadedContract(db, id);
  if (!contract) throw new NotFoundError(`no uploaded contract with id ${id}`);
  return contract;
}

/**
 * Records an uploaded services agreement. The quest needs a client linked
 * first, same requirement as every other document type here, for the same
 * reason. effectiveDate is optional (defaults to today), unlike an
 * uploaded invoice's required issueDate — nothing aggregates contracts
 * into a date-windowed report the way tax.js does invoices, so there's no
 * structural reason to force it.
 */
function createUploadedContract(db, quest, { file, title, effectiveDate } = {}) {
  // Same guard as createDraftContract — an uploaded contract is still a
  // contract for this quest, so "contracts turned off" applies to it too.
  if (!quest.contractsEnabled) {
    throw new ValidationError(`"${quest.name}" has contracts turned off — turn them on in the quest's settings first`);
  }
  if (!quest.clientId) {
    throw new ValidationError(`"${quest.name}" has no client linked yet — link one before recording a contract for it`);
  }
  if (!file || !file.data || !file.data.length) {
    throw new ValidationError('an uploaded contract needs file data');
  }
  const trimmedTitle = (title || '').trim();
  if (!trimmedTitle) throw new ValidationError('an uploaded contract needs a title');
  if (effectiveDate != null && effectiveDate !== '' && !isValidIsoDate(effectiveDate)) {
    throw new ValidationError(`"${effectiveDate}" is not a valid date`);
  }

  const filePath = storeContentAddressedFile(resolvePaths().outDir, 'contracts', file);

  const result = db
    .prepare(
      `INSERT INTO uploaded_contracts
         (project_id, client_id, title, effective_date, file_path, file_mime_type, original_filename)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      quest.id,
      quest.clientId,
      trimmedTitle,
      effectiveDate || todayIso(),
      filePath,
      file.mimeType || 'application/octet-stream',
      file.originalFilename || path.basename(filePath)
    );

  return getUploadedContract(db, result.lastInsertRowid);
}

/** Never deletes the file itself — same reasoning as lore.deleteLore(). */
function deleteUploadedContract(db, id) {
  requireUploadedContract(db, id);
  db.prepare('DELETE FROM uploaded_contracts WHERE id = ?').run(id);
}

/** Absolute path to an uploaded contract's stored file, or null if this isn't one. */
function resolveUploadedContractFilePath(contract) {
  if (contract.source !== 'uploaded' || !contract.filePath) return null;
  return path.join(resolvePaths().outDir, contract.filePath);
}

/**
 * What a render needs, built fresh from live business config/client/quest
 * data — used both for a draft's live preview and as exactly what gets
 * frozen into snapshot_json at finalize time, so a preview can never show
 * something different from what finalizing actually locks in.
 */
function buildRenderData(db, contract) {
  const businessConfig = loadBusinessConfig();
  const quest = quests.getQuestById(db, contract.projectId);
  const client = clientsCore.getClientById(db, contract.clientId);
  const expenses = getContractExpenses(db, contract.id);
  return {
    business: businessConfig,
    client,
    quest: { name: quest.name },
    kind: contract.kind,
    valueCents: contract.valueCents,
    rateCents: contract.rateCents,
    maxHours: contract.maxHours,
    estimatedHours: contract.estimatedHours,
    scopeDescription: contract.scopeDescription,
    expenses,
    expensesTotalCents: expenses.reduce((sum, e) => sum + e.amountCents, 0),
  };
}

/**
 * Finalizes a draft: freezes a full render snapshot and flips status to
 * 'final'. Nothing about this contract — its terms, who it's for, what it
 * says — can change after this call returns. Unlike issueInvoice, this is
 * a single conditional UPDATE, not a BEGIN IMMEDIATE transaction — there's
 * no sequential number being allocated here for two concurrent processes
 * to race over, so there's nothing that specifically needs to be the
 * outermost transaction.
 */
function finalizeContract(db, id, { effectiveDate } = {}) {
  const contract = requireContract(db, id);
  if (contract.status !== 'draft') {
    throw new ValidationError(`contract ${id} is already ${contract.status}, not a draft`);
  }

  const resolvedDate = effectiveDate || todayIso();
  const snapshot = { ...buildRenderData(db, contract), effectiveDate: resolvedDate };

  db.prepare(
    `UPDATE contracts SET status = 'final', effective_date = ?, finalized_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), snapshot_json = ?
     WHERE id = ? AND status = 'draft'`
  ).run(resolvedDate, JSON.stringify(snapshot), id);

  return getContract(db, id);
}

/**
 * Resolved the right way for the contract's status: a draft has no
 * snapshot yet (nothing about it is final), so this builds fresh from
 * current data; a finalized contract uses the frozen snapshot exclusively,
 * never touching live business config/client/quest data again.
 */
function getRenderData(db, id) {
  const contract = requireContract(db, id);

  const row = db.prepare('SELECT snapshot_json FROM contracts WHERE id = ?').get(id);
  if (contract.status !== 'draft' && row.snapshot_json) {
    return { ...JSON.parse(row.snapshot_json), status: contract.status, isDraft: false };
  }

  return {
    ...buildRenderData(db, contract),
    effectiveDate: contract.effectiveDate,
    status: contract.status,
    isDraft: true,
  };
}

module.exports = {
  createDraftContract,
  createUploadedContract,
  deleteContract,
  deleteUploadedContract,
  finalizeContract,
  getContract,
  getContractExpenses,
  getUploadedContract,
  getRenderData,
  listContracts,
  resolveUploadedContractFilePath,
};
