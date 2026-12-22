-- Turnbase — Phase 3: Lore
--
-- Per-quest research: an uploaded file, a URL, or a typed note. Search is a
-- standalone FTS5 table (lore_fts) rather than an external-content one with
-- sync triggers — src/core/lore.js writes to both tables explicitly on
-- every add/delete, correlated by matching rowid. The volume here (titles
-- and short notes, never raw file bytes) is small enough that the simpler,
-- more obviously-correct approach costs nothing.

CREATE TABLE lore (
  id                 INTEGER PRIMARY KEY,
  project_id         INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind               TEXT NOT NULL CHECK (kind IN ('file', 'url', 'note')),
  title              TEXT NOT NULL,
  -- The note body itself (kind='note'), or an optional description
  -- alongside a file/url (kind='file'/'url'). Never populated with a
  -- file's actual content — that lives on disk, not in this column.
  note               TEXT,
  url                TEXT,               -- kind='url'
  file_path          TEXT,               -- kind='file': path relative to paths.loreDir
  original_filename  TEXT,               -- kind='file': for display; the on-disk name is content-hashed
  mime_type          TEXT,               -- kind='file'
  size_bytes         INTEGER,            -- kind='file'
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_lore_project ON lore(project_id);

-- Deliberately not an external-content table (content='lore') — that needs
-- triggers to stay in sync, which is more moving parts than indexing a
-- handful of short strings per row calls for. lore.js inserts/deletes both
-- tables explicitly, in the same order, using the same id/rowid.
CREATE VIRTUAL TABLE lore_fts USING fts5(title, note, url);
