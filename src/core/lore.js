'use strict';

// Per-quest research: an uploaded file, a URL, or a typed note (schema/
// 002-lore.sql). Search is a plain FTS5 table kept in sync by explicit
// dual-write here — see the schema file for why that's simpler than an
// external-content table with triggers, given the small amount of text
// actually being indexed.

const fs = require('node:fs');
const path = require('node:path');
const { resolvePaths } = require('./paths');
const { storeContentAddressedFile } = require('./documents');
const { ValidationError, NotFoundError } = require('./errors');

const VALID_KINDS = ['file', 'url', 'note'];

function mapLoreRow(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    title: row.title,
    note: row.note,
    url: row.url,
    filePath: row.file_path,
    originalFilename: row.original_filename,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at,
  };
}

function getLore(db, id) {
  const row = db.prepare('SELECT * FROM lore WHERE id = ?').get(id);
  return row ? mapLoreRow(row) : null;
}

function requireLore(db, id) {
  const lore = getLore(db, id);
  if (!lore) throw new NotFoundError(`no lore with id ${id}`);
  return lore;
}

/** Absolute path to a 'file'-kind lore entry's stored content, or null for the other kinds. */
function resolveLoreFilePath(entry) {
  if (entry.kind !== 'file' || !entry.filePath) return null;
  return path.join(resolvePaths().loreDir, entry.filePath);
}

function listLore(db, projectId) {
  return db
    .prepare('SELECT * FROM lore WHERE project_id = ? ORDER BY created_at DESC, id DESC')
    .all(projectId)
    .map(mapLoreRow);
}

/**
 * Stores an uploaded file's bytes under the quest's lore directory —
 * thin wrapper over documents.storeContentAddressedFile, rooted at
 * paths.loreDir specifically (not paths.outDir, which uploaded invoices/
 * contracts use instead), so this keeps writing to exactly the same place
 * it always has. Returns a path relative to paths.loreDir, which is what
 * gets stored in lore.file_path.
 */
function storeLoreFile(questSlug, file) {
  return storeContentAddressedFile(resolvePaths().loreDir, questSlug, file);
}

/**
 * Adds a lore entry to a quest. `quest` is the full quest object (callers
 * already have it, from resolving a slug) — needed for its slug, which
 * names the on-disk directory a file gets stored under.
 */
function addLore(db, quest, { kind, title, note = null, url = null, file = null } = {}) {
  if (!VALID_KINDS.includes(kind)) {
    throw new ValidationError(`kind must be one of ${VALID_KINDS.join(', ')}`);
  }
  const trimmedTitle = (title || '').trim();
  if (!trimmedTitle) throw new ValidationError('lore needs a title');

  let finalNote = null;
  let finalUrl = null;
  let filePath = null;
  let originalFilename = null;
  let mimeType = null;
  let sizeBytes = null;

  if (kind === 'note') {
    finalNote = (note || '').trim();
    if (!finalNote) throw new ValidationError('a note entry needs a note');
  } else if (kind === 'url') {
    finalUrl = (url || '').trim();
    if (!finalUrl) throw new ValidationError('a url entry needs a url');
    finalNote = note ? note.trim() : null; // an optional description alongside the link
  } else {
    if (!file || !file.data || !file.data.length) {
      throw new ValidationError('a file entry needs file data');
    }
    filePath = storeLoreFile(quest.slug, file);
    originalFilename = file.originalFilename || path.basename(filePath);
    mimeType = file.mimeType || 'application/octet-stream';
    sizeBytes = file.data.length;
    finalNote = note ? note.trim() : null;
  }

  const result = db
    .prepare(
      `INSERT INTO lore (project_id, kind, title, note, url, file_path, original_filename, mime_type, size_bytes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(quest.id, kind, trimmedTitle, finalNote, finalUrl, filePath, originalFilename, mimeType, sizeBytes);

  db.prepare('INSERT INTO lore_fts (rowid, title, note, url) VALUES (?, ?, ?, ?)').run(
    result.lastInsertRowid,
    trimmedTitle,
    finalNote || '',
    finalUrl || ''
  );

  return getLore(db, result.lastInsertRowid);
}

/**
 * Removes a lore entry's row (and its FTS index row), but deliberately
 * never deletes the underlying file on disk. Content-hash storage means
 * two entries could share one file; without reference-counting there's no
 * safe way to tell "orphaned" apart from "still referenced" at delete
 * time, and leaving a stray file on disk costs nothing that matters here.
 */
function deleteLore(db, id) {
  requireLore(db, id);
  db.prepare('DELETE FROM lore WHERE id = ?').run(id);
  db.prepare('DELETE FROM lore_fts WHERE rowid = ?').run(id);
}

/**
 * Turns free-typed search text into a syntactically-safe FTS5 MATCH
 * expression — every word individually quoted (its own internal quotes
 * escaped) and AND-ed together, so punctuation a user might reasonably
 * type ("v2 (final)?", "C++", "some-word") can never produce an FTS5
 * syntax error. Quoting each word separately, rather than the whole
 * string as one phrase, keeps "all these words, anywhere" semantics
 * instead of requiring them adjacent in order — more useful for finding
 * a note by a couple of remembered words than a strict phrase match would
 * be.
 */
function buildSafeMatchQuery(rawQuery) {
  const words = rawQuery.trim().split(/\s+/).filter(Boolean);
  return words.map((w) => `"${w.replace(/"/g, '""')}"`).join(' AND ');
}

/**
 * Searches lore by title/note/url. With no query (or a blank one), lists
 * everything instead — the one tool doubles as "show me this quest's
 * lore" and "search for X" depending on whether a query was given.
 */
function searchLore(db, { projectId, query } = {}) {
  const trimmedQuery = (query || '').trim();

  if (!trimmedQuery) {
    if (projectId) return listLore(db, projectId);
    return db.prepare('SELECT * FROM lore ORDER BY created_at DESC, id DESC').all().map(mapLoreRow);
  }

  const ids = db
    .prepare('SELECT rowid FROM lore_fts WHERE lore_fts MATCH ?')
    .all(buildSafeMatchQuery(trimmedQuery))
    .map((r) => r.rowid);
  if (ids.length === 0) return [];

  const placeholders = ids.map(() => '?').join(',');
  const sql = projectId
    ? `SELECT * FROM lore WHERE id IN (${placeholders}) AND project_id = ? ORDER BY created_at DESC, id DESC`
    : `SELECT * FROM lore WHERE id IN (${placeholders}) ORDER BY created_at DESC, id DESC`;
  const params = projectId ? [...ids, projectId] : ids;
  return db.prepare(sql).all(...params).map(mapLoreRow);
}

module.exports = {
  VALID_KINDS,
  addLore,
  getLore,
  listLore,
  deleteLore,
  searchLore,
  resolveLoreFilePath,
};
