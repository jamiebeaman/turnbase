-- Turnbase — initial schema (Phase 1: quests, tasks, time)
--
-- Scoped deliberately to what Phase 1 exercises. Clients, Lore, invoices,
-- contracts and tax records arrive in their own numbered migration files as
-- those phases land (see db.js for how migrations are tracked and applied).
-- Money is always integer cents; time is always integer minutes — never a
-- float, in this schema or anywhere code touches these values.

-- A Quest. "projects" is the plain-language table name so the schema reads
-- clearly outside the RPG skin; the UI is where it becomes a Quest.
CREATE TABLE projects (
  id                 INTEGER PRIMARY KEY,
  slug                TEXT NOT NULL UNIQUE,
  name                TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'active'
                       CHECK (status IN ('active', 'on_hold', 'completed', 'archived')),
  -- Absolute path to the project's working directory on this machine, so
  -- MCP tools (Phase 2) can point Claude at the right files. Nullable: not
  -- every quest is a coding project.
  local_dir           TEXT,
  -- Default hourly rate for this quest's tasks, used when an invoice line
  -- doesn't override it. Zero is a valid default for an unset rate — it is
  -- never used to bill without the user having set it deliberately.
  default_rate_cents  INTEGER NOT NULL DEFAULT 0 CHECK (default_rate_cents >= 0),
  notes               TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  archived_at         TEXT
);

-- Major tasks and subtasks both live here; a subtask is just a task whose
-- parent_id points at another task. Depth is unlimited.
CREATE TABLE tasks (
  id            INTEGER PRIMARY KEY,
  project_id    INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  parent_id     INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
  title         TEXT NOT NULL,
  urgency       TEXT NOT NULL DEFAULT 'normal'
                CHECK (urgency IN ('low', 'normal', 'high', 'critical')),
  -- ISO date (YYYY-MM-DD), no time component — due dates are day-granular.
  due_date      TEXT,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  completed_at  TEXT,
  note          TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_tasks_project ON tasks(project_id);
CREATE INDEX idx_tasks_parent ON tasks(parent_id);

-- An append-only log. Rows are never updated or deleted by the app — if a
-- logged duration was wrong, the fix is a new entry, so the history of what
-- was recorded when stays intact. minutes is a positive integer; there is
-- no such thing as zero or negative time worked.
CREATE TABLE time_entries (
  id          INTEGER PRIMARY KEY,
  task_id     INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  minutes     INTEGER NOT NULL CHECK (minutes > 0),
  note        TEXT,
  logged_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_time_entries_task ON time_entries(task_id);
