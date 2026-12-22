-- Turnbase v2: billable flag on tasks
--
-- Some tasks genuinely shouldn't be billed — internal cleanup, a mistake
-- fixed for free, research that didn't pan out — but the task itself, and
-- any time logged against it, is still worth tracking for the user's own
-- records. Without this flag, the only way to keep such a task off an
-- invoice was to never log time on it at all, which throws away real
-- information.
--
-- DEFAULT 1 backfills every existing task as billable, matching this
-- app's behavior before this column existed — nothing changes for data
-- that predates this migration.
--
-- Deliberately no "billable" concept on a whole quest — only per-task.
-- invoices.computeDraftLines() bills per top-level task off a rollup of
-- its whole subtree; a non-billable task's own time (and only its own
-- time) drops out of that rollup, wherever in the tree it sits. See
-- tasks.getTaskTree()'s billableUninvoicedMinutes.

ALTER TABLE tasks ADD COLUMN billable INTEGER NOT NULL DEFAULT 1 CHECK (billable IN (0, 1));
