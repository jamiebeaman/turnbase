# How Turnbase works

This covers what's built — the original six-phase plan (quests, tasks, time,
the tavern UI, the MCP server, Lore, invoicing, contracts, and tax records),
plus a second round of fixes and features from actually using it day to day
(archiving, quest billing mode and flat-fee invoicing, task billable flags,
contract expenses, uploading an invoice or contract created outside
Turnbase, profiles — named, password-protected datasets with a login
screen — Claude getting real, policy-gated write access to logged time and
quest feature flags, and a per-quest invoicing/contracts/expenses on-off
switch, among smaller fixes) — at the level a contributor — human or
Claude, in a later session — would need before changing it. For what it does
day to day, see [README.md](README.md). For the full plan the original six
phases were built against, see [project-plan.md](project-plan.md).

## Architecture: one core, three adapters

```
              <active profile>/turnbase.db
                            |
                      src/core/  ..... every rule lives here
                     /      |      \
        src/web/server.js  mcp/server.js  bin/turnbase.js
          tavern UI        Claude Code       CLI
```

`src/core/` is the only place business rules are allowed to live. `src/web/`
and `mcp/` are both thin adapters over it: each translates its own protocol's
request shape into core calls and core results back into a response, and
enforces no rules of its own beyond that translation. All three entry points
resolve which profile's folder `<active profile>` actually is the same way,
before opening a database at all — see **Profiles** below.

The reason this split matters more than it looks: with both a web UI and an
MCP server calling into the same data, there are two independent callers.
If a rule like "time is optional at completion, but an invoice can't be
generated for untimed work" lived partly in the web handler and got
re-implemented separately in the MCP tool, the two paths could quietly drift
apart — the exact bug shape this structure exists to prevent. Every core
module (`quests.js`, `tasks.js`, `money.js`, …) is written to be called
directly from a test, from `api.js`, or from an MCP tool with identical
behavior, because none of them know which of those is calling. Response
*shaping* gets the same treatment — `quests.getQuestSummary()` and
`tasks.serializeTaskNode()` live in core specifically so both adapters show
the same computed fields (open-task counts, formatted totals) without each
maintaining its own copy.

## Data model

`schema/001-initial.sql` (quests, tasks, time) through `schema/006-tax-category.sql`
built out the original six phases. `schema/007-task-billable.sql` through
`schema/013-quest-feature-flags.sql` added a second round on top — task
billable flags, quest billing mode, invoice billing mode, contract expenses,
uploaded invoices, uploaded contracts, and per-quest feature flags, in that
order. `schema/014-invoice-numbering.sql` and `schema/015-client-invoices.sql`
added a third — the invoice-number convention, and invoices that cover
several quests. Each is still its own numbered migration rather than editing
an earlier one, so the schema's history stays intact (see "Migrations"
below). 014 and 015 are **additive only** — new tables, new columns, no
table rebuild — for a reason worth knowing (see `invoice_projects` below).
`schema/016-void-releases-work.sql` is a data-only migration: it clears the
time and expense stamps held by invoices that were already void (see "Voiding
releases the work" under "Invoicing").

- **`projects`** — a Quest. Plain-language table name on purpose: the schema
  reads clearly without the RPG skin; `public/` is where "projects" becomes
  "Quests". Gained `invoiceable`/`contracts_enabled`/`expenses_enabled`
  (`schema/013-quest-feature-flags.sql`) — independent capability gates
  controlling whether that whole feature area can be used for a given
  quest at all, enforced in `src/core/invoices.js`/`contracts.js`/
  `expenses.js`, not just hidden in the tavern UI. Don't confuse these with
  `tasks.billable` just below: `tasks.billable` filters an *amount* out of
  an invoice's rollup (the task still exists, still gets worked, its time
  just never bills); `projects.invoiceable` removes a whole *feature* —
  the button, the route, the MCP tool's willingness to run — from a quest
  entirely. `schema/007-task-billable.sql`'s own header originally said
  "deliberately no 'billable' concept on a whole quest — only per-task";
  `invoiceable` is a considered, later reversal of that by explicit
  request, the same shape as `set_task_time`'s reversal of "Claude never
  logs time" (see "The MCP server" below) — not an inconsistency with what
  007 said at the time.
- **`tasks`** — major tasks *and* subtasks. A subtask is a task whose
  `parent_id` points at another task, to unlimited depth. There is no
  separate subtask table.
- **`time_entries`** — append-only in the sense that a logged duration is
  never edited or deleted by hand; correcting one means adding a new row,
  not editing the old one, so the log always reflects what was actually
  recorded and when. Its one mutable column, `invoice_id`, is written only
  by `src/core/invoices.js` (see "Invoicing" below) — set when a draft
  consumes the entry, cleared back to `NULL` if that draft is deleted or the
  invoice is voided. (So no void invoice ever holds time; see "Voiding
  releases the work".)
- **`lore`** — a file, a URL, or a note, per quest. A file's actual bytes
  live on disk (see "Lore" below), never in this table.
- **`lore_fts`** — a plain FTS5 table (title/note/url), *not* using
  `content='lore'` external-content mode. That mode needs triggers to stay
  in sync automatically; `src/core/lore.js` instead writes both tables
  explicitly on every add/delete, correlated by matching id/rowid. Simpler
  and more obviously correct, for the amount of text actually involved —
  titles and short notes, never a file's contents.
- **`clients`** — who a quest gets billed to. `projects.client_id` (added by
  the same migration) is nullable and `ON DELETE SET NULL`: a quest can
  exist and be worked with no client attached, and deleting a client only
  unlinks it from any quest, never cascades into deleting the quest itself.
- **`invoices`** — one per billing event. `status` is `draft` → `issued` →
  `paid`, or `issued` → `void`; there is no path back to an earlier status.
  `number`/`number_year`/`number_sequence` and `snapshot_json` are all
  nullable and stay `NULL` for the entire time an invoice is a draft — see
  "Invoicing" below for why that's load-bearing, not incidental. How an
  issued number is stored depends on the convention it was issued under:
  counting up writes `number_year` `NULL` and the counter in
  `number_sequence`; a random code leaves both `NULL`; an older
  `2026-005`-style number has the year and sequence set, and the counter
  ignores those rows. `scope` (`'quest'` or `'client'`) says whether the
  invoice bills one quest or every hourly quest of one client.
  **`project_id` is required, and for a client invoice it is only an
  *anchor* — the lowest-id quest covered — not the answer to "which
  quests"; `invoice_projects` is.** Neither
  `project_id` nor `client_id` cascades on delete, on purpose: an invoice is
  a financial record that must outlive an attempt to delete the quest or
  client it references. `quests.deleteQuest` / `clients.deleteClient` check
  for this and refuse with a clear error rather than let a raw `FOREIGN KEY`
  violation surface.
- **`invoice_lines`** — one row per billed task-subtree or expense, written
  once at draft creation and never updated. `ON DELETE CASCADE` on
  `invoice_id` is fine here specifically because a non-draft invoice can
  never be deleted (enforced in `invoices.deleteInvoice`) — cascading only
  ever fires for a draft's own lines, which are exactly as disposable as the
  draft itself. `level` is `0` for a normal billed line and `1` for an
  indented itemization row under a quest's line — one of that quest's major
  tasks, shown with its time but carrying `amount_cents` 0, so every total
  (all of them sums of `amount_cents`) comes out the same whether an invoice
  is itemized or not.
- **`invoice_projects`** — which quests an invoice covers: one row per
  (invoice, quest), and *every* invoice has at least one — a single-quest
  invoice and an uploaded one included (migration 015 backfilled a row for
  each existing invoice). This is the authoritative answer; `invoices.project_id`
  stays filled in because the column is `NOT NULL`, and `listInvoices` also
  matches on it as a fallback. **Why the column wasn't simply made nullable:**
  in SQLite that means rebuilding `invoices` (create, copy, drop, rename),
  and inside the migration runner — one transaction, foreign keys on —
  `DROP TABLE invoices` fires the foreign-key actions: every `invoice_lines`
  row is cascade-deleted and every `time_entries`/`expenses` `invoice_id`
  stamp is cleared, the entire billing trail. Checked directly, and it
  happens even with `PRAGMA foreign_keys = OFF` (a no-op inside a
  transaction) or `defer_foreign_keys`. So the schema grew sideways instead.
  `project_id` here doesn't cascade for the same reason `invoices.project_id`
  doesn't: `quests.deleteQuest` checks this table and refuses cleanly.
- **`invoice_settings`** — exactly one row (`CHECK (id = 1)`), seeded by the
  migration so a read never has to decide what "not configured yet" means:
  `number_mode` (`'increment'` or `'random'`), `number_start`, and
  `number_prefix`. Per profile, like everything else, because each profile
  has its own database.
- **`expenses`** — reimbursable costs logged against a quest, pulled onto an
  invoice by reference. `invoice_id` (nullable, `ON DELETE SET NULL`) marks
  which ones are already spoken for, the same role `time_entries.invoice_id`
  plays for logged time. `tax_category` (added by `schema/006-tax-category.sql`,
  nullable, `CHECK`-constrained to the 20 keys in `config/t2125-categories.js`)
  is orthogonal to `billable`/`taxable`: those describe whether a cost gets
  re-billed to a client and whether GST applies to that re-billing, an
  invoicing question; `tax_category` describes which CRA T2125 line the
  *owner's own* tax return would deduct it under, a bookkeeping question —
  see "Tax records" below for why that means it stays editable even after
  the expense has been invoiced, unlike every other column on this table.
- **`contracts`** — a generated services agreement for a quest. Same
  `draft`/frozen-snapshot shape as `invoices` (see "Contracts" below), but
  no number/sequence columns at all — there's no accounting requirement for
  gapless contract numbers, so finalizing never needs `issueInvoice()`'s
  `BEGIN IMMEDIATE` dance. A `CHECK` constraint enforces which payment
  columns go together: `kind='flat'` requires `value_cents` and forbids
  `rate_cents`/`max_hours`; `kind='hourly'` requires both of those and
  forbids `value_cents` — checked at the schema level, not just in
  `src/core/contracts.js`, so a raw SQL mistake can't silently produce a
  contract with the wrong shape. `estimated_hours` is nullable and purely
  descriptive — see "Contracts" below for why it's safe from the same
  guardrail that keeps Claude from ever writing real billing time.

Invariants that hold everywhere, not just at the schema level:

1. **Money is integer cents. Time is integer minutes. Never a float**,
   anywhere a value is stored or crosses the API. `src/core/money.js` is the
   only place either gets parsed from user input or formatted for display —
   `parseDollarsToCents("19.99")` → `1999`; formatting happens only at the
   boundary, never in between.
2. **Logging time is optional at completion**, not required. The brief this
   was built from is explicit that the user *may* record hours/minutes when
   checking a task off — so `tasks.completeTask(db, id, {})` with no time is
   a fully valid call. A task completed without time is simply untimed;
   nothing requires it retroactively — except generating an invoice, which
   refuses outright, for a completed *major* task with no time anywhere
   under it, rather than silently leaving that work off the bill (see
   "Invoicing" below). `tasks.setUnbilledTime()` is the way back from that
   refusal — see the note on it in "The task tree" below.
3. **Every `ORDER BY <timestamp>` needs an explicit tiebreaker.** `created_at`
   has millisecond precision, and two rows created in the same millisecond —
   easy from a script, or an MCP batch call — sort in whatever order SQLite
   feels like between them without one. Found by a test (`listLore`'s
   newest-first ordering came back wrong), then found to also be true of
   `quests.listQuests`, which had the same gap with no test yet exercising
   it. Every list query orders by `created_at, id` (or `DESC, id DESC`) now —
   worth checking again if you add another one.
### The task tree: rollup, `actionable`, `overdue`

`tasks.getTaskTree(db, projectId)` loads every task for a quest in one query,
builds the parent/child tree in JS, and derives three things per node, from
the leaves up:

- **`totalMinutes`** — that task's own logged time plus every descendant's,
  to any depth. A parent's displayed time is never just its own log.
- **`actionable`** — `true` only if the task is open *and none of its
  children are still open*. A parent with an open subtask is not actionable
  itself; the subtask is where the real work is. This is what "What's Next"
  (`tasks.listActionableTasks`) ranks across quests.
- **`overdue`** — open, with a past due date. A done task is never overdue,
  regardless of when it was due.

Phase 4 added a fourth, `uninvoicedMinutes`, computed by the exact same
leaf-up walk alongside `totalMinutes` but summing only `time_entries` rows
where `invoice_id IS NULL`. The distinction matters the moment a quest gets
invoiced more than once: `totalMinutes` is every minute ever logged,
`uninvoicedMinutes` is only what hasn't gone out on an invoice yet.
`invoices.computeDraftLines()` bills the latter — see "Invoicing" below for
what went wrong the one time this shipped billing the former instead.
`serializeTaskNode()` also derives a fifth value, `invoicedMinutes`
(`totalMinutes - uninvoicedMinutes`), purely for display — the tavern UI's
"Billed: X" note on a task row (see "The tavern UI" below).

A sixth, `unissuedMinutes`, is the same leaf-up walk again but summing
`time_entries` rows where `invoice_id IS NULL` *or* the invoice they're
attached to is still `status = 'draft'`. It exists purely for
`isTaskHistorical()` below: `createDraftInvoice()` stamps `invoice_id` the
moment a draft is created (`schema/004-invoicing.sql`), well before it's
ever issued, so `uninvoicedMinutes` alone reaches zero the instant a draft
exists — too early to mean "this has actually been billed," since a draft
is a freely discardable preview. `'void'` needs no mention here, because a
void invoice holds no time: `voidInvoice()` clears the stamps in the same
step as the status change (and `schema/016` did the same for invoices voided
before it), so a voided invoice's work is plain unbilled, like a deleted
draft's, and a task that had graduated to history is active again.

**A task's `billable` flag (`schema/007-task-billable.sql`) gates two more
rollups the same leaf-up way, each a billable-only mirror of one above:
`billableUninvoicedOwnMinutes`/`billableUninvoicedMinutes` (what
`invoices.computeDraftLines()` actually bills off, instead of plain
`uninvoicedMinutes`) and `billableUnissuedOwnMinutes`/`billableUnissuedMinutes`
(what `isTaskHistorical()` below actually checks, instead of plain
`unissuedMinutes`). Each node's own contribution depends only on its own
`billable` flag, never a parent's or a child's — a non-billable task under a
billable parent must not have its time silently bill anyway, and a
non-billable parent must not suppress a billable child's time. Both exist
because a non-billable task's time can *never* be stamped to an invoice at
all (`computeDraftLines()`/`computeFlatDraftLines()` both filter
`taskIdsInSubtree` to billable tasks only — see "Invoicing" below), so the
plain, ungated rollups would never reach zero for it: billing off plain
`uninvoicedMinutes` would silently roll a non-billable descendant's time
into its billable parent's bill, and checking plain `unissuedMinutes` would
strand an otherwise fully-issued task in the active list forever, for as
long as it, or any descendant, ever had non-billable time logged. (This was
a real bug, caught while smoke-testing flat-fee invoicing: a done,
non-billable task with logged time kept its fully-issued parent out of
History indefinitely, since that time was never going to be — and now never
could be — issued. `"isTaskHistorical: a non-billable descendant's logged
time never blocks history..."` in `test/tasks.test.js` is the regression
test.)

**`tasks.setUnbilledTime(db, taskId, {hours, minutes, note})` sets a task's
own *unbilled* time to exactly this amount — it doesn't add to it, and it
doesn't touch `status` at all, so it works identically whether the task is
open or done.** Only ever deletes/inserts rows where `invoice_id IS NULL`;
an entry that's already attached to an invoice is permanent and this
function can't see it, let alone change it — the same immutability
guarantee an issued invoice's own snapshot already has, extended down to
the entries that fed it. Concretely: `DELETE FROM time_entries WHERE
task_id = ? AND invoice_id IS NULL`, then one fresh `INSERT` for the new
total if it's greater than zero. This used to be `logTime()` — an
*additive* function, appending a new entry every call — before a user
pointed out that once time is on a task, correcting a wrong number required
reopening the task, re-entering a delta, and hoping the arithmetic was
right. Editing a task's time now works the same as editing its title:
whatever's shown is what gets saved. `combineToMinutes()` (invariant 2's
`completeTask` still uses it) can't do this — it returns `null` for empty
input and rejects an explicit zero as an error, both correct for "was any
time logged at all," both wrong for "set this to exactly zero." A sibling,
`parseTimeToMinutes()`, exists for exactly this: empty always means 0, and
0 is a valid result, never an error.

**A top-level task (and its whole subtree, together) becomes historical —
`tasks.isTaskHistorical(node)` — once every node in it is done, has logged
time, and has nothing billable left that's merely a draft invoice away from
being real.** Recursive: one open subtask, or any unissued *billable* time
anywhere in the subtree, keeps the whole thing active. Checks
`billableUnissuedMinutes`, not `uninvoicedMinutes` or plain `unissuedMinutes`
— a task whose only time is on a still-draft invoice must stay active, since
that invoice could still be discarded with nothing ever having actually gone
out (this was a real bug: the original version checked `uninvoicedMinutes`,
which reaches zero the moment a draft is created, sending work to history
well before anyone had actually been billed — caught and fixed by adding the
`unissuedMinutes` rollup above); and a task whose only remaining time is
non-billable must not stay active forever over time that was never going to
be billed in the first place (also a real bug, fixed by the
`billableUnissuedMinutes` rollup two paragraphs up).
`src/web/api.js`'s quest-detail route runs this over the tree it already
built and splits the result into `tasks` (active) and `taskHistory`,
rather than adding a second query — the tavern UI's History tab (see below)
just renders whichever array it's showing. Because the check is live and
re-evaluated on every request rather than a stored flag, setting *more*
unbilled time on a historical task immediately and correctly pulls it back
into the active list — there's no separate "un-archive" step, and no risk
of the flag going stale relative to the data it's derived from.

This is computed in JS rather than a recursive SQL CTE because the whole
tree for one quest is small and gets loaded in one query either way; walking
it in JS is easier to read, easier to test in isolation (see
`test/tasks.test.js`), and avoids tying the logic to SQLite-specific
recursive-CTE syntax if the storage layer ever changes.

### Migrations

`src/core/db.js` applies every `schema/NNN-*.sql` file not yet recorded in
`schema_migrations`, in filename order, each inside its own transaction, on
every `openDb()` call. Safe to call on every startup — already-applied
files are skipped. Later phases add their own numbered file (e.g. a Phase 3
migration adding `lore`) rather than editing `001-initial.sql`, so the
history of how the schema grew stays intact and each phase's schema change
is reviewable on its own.

### Errors

`src/core/errors.js` defines `ValidationError` (400) and `NotFoundError`
(404), both extending a `TurnbaseError` base that carries `statusCode`. Every
foreseeable failure in `src/core/` throws one of these; a plain `Error`
escaping from core is a real bug, not bad input. `src/web/server.js`'s
catch-all uses that distinction directly: anything with a `statusCode` maps
straight to that HTTP status, anything without one is logged loudly to
stderr and returned as a 500. `mcp/server.js`'s `callTool()` uses the same
`.message` either way, just routed differently — every tool error becomes an
MCP `isError: true` result (so the model sees "no quest with slug X" and can
react) rather than a JSON-RPC protocol error, which is reserved for things
like an unknown method.

## Request lifecycle (web)

1. `src/web/server.js` — binds `127.0.0.1` only; for any mutating method,
   rejects a non-loopback `Origin` unconditionally, then — only if the
   request actually has a body (`Content-Length` > 0; a bodyless DELETE has
   neither a body nor a Content-Type, and needs neither) — requires
   `application/json` or `multipart/form-data` and parses accordingly, with
   a separate, larger size cap for multipart (Lore uploads) than JSON. See
   the comment above `isSafeOrigin()` for the full threat model (DNS
   rebinding / drive-by localhost requests from a browser tab, not a
   hardened multi-user threat model — this is a single-user local tool — and
   why multipart being allowed doesn't reopen anything: Origin is what's
   actually stopping a cross-origin form POST, not the content type).
2. `src/web/api.js` — matches the path/method, resolves a quest slug or
   task id to the entity core needs, calls the relevant `src/core/` function,
   and shapes the result (adding formatted display strings like
   `totalMinutesFormatted` so the client never re-implements formatting).
3. `src/core/*` — validates and applies the change, throwing a typed error
   on anything invalid.

One route breaks the JSON-response pattern on purpose: `GET
/api/invoices/:id/render` returns a full HTML document, not JSON, since
that's what a browser needs to actually display or print an invoice.
`handleApi()` signals this by returning `{ status, html }` instead of
`{ status, body }`; `server.js`'s dispatch checks for `result.html != null`
before falling back to the normal `JSON.stringify` response path, and sends
it through `sendHtml()` with `Content-Type: text/html` instead. Every other
route still returns `{ status, body }` — this is the one deliberate
exception, not a second general-purpose response shape.

## The MCP server

`mcp/server.js` is a hand-rolled JSON-RPC 2.0 loop over stdin/stdout —
`node:readline` for newline-delimited framing, a `switch` on `method` for
`initialize` / `notifications/initialized` / `tools/list` / `tools/call`.
No SDK: the surface actually needed is small and stable enough that adding
a dependency for it wasn't worth it. `mcp/tools.js` holds every tool's
name/description/JSON-Schema/handler; the handler is a thin call into
`src/core/`, same as an `api.js` route.

**The guardrail from the original brief — Claude must never assign a time
value — held as a structural absence until `set_task_time` was added by
explicit later request, and is worth being precise about now that it's a
narrower, deliberate exception rather than a blanket rule.** `complete_task`
still marks work done and nothing else — no `inputSchema` for it declares
an `hours`/`minutes` property, and its handler has no code path that reads
one even if a client sent it anyway (destructuring only pulls out the
fields a handler names); completing work and logging time stay separate
actions in this app's model, unchanged by the new tool existing.
`set_task_time` itself wraps `tasks.setUnbilledTime()` directly (see "The
task tree" above) — a real, unrestricted write once called, with the same
"replaces the total, isn't additive" semantics the web UI's edit dialog
already relies on, and the same protection against touching already-billed
time (`setUnbilledTime` only ever deletes/inserts rows with
`invoice_id IS NULL`). What moved: the "don't invent a duration" property
used to be structural (no code path could do it); now it's a policy
`commands/tasks.md` states explicitly (only log a number the user actually
gave, never estimate one, confirm the resulting total afterward) — a
conversational safeguard, not a code-level one, for this one tool.
`test/mcp.test.js`'s schema-regression test was rewritten alongside this,
not weakened: it now asserts `set_task_time` is the *only* place an
hours/minutes-shaped argument is allowed, everywhere else the original
absence still holds, and `complete_task` specifically still ignores
`hours`/`minutes` even if a client sends them anyway — three separate live
checks against the actual server, not just the source.

**`set_quest_features` is the second tool to take `set_task_time`'s exact
shape: a real, unrestricted write, safeguarded by a `commands/tasks.md`
policy rather than a code-level gate.** It turns `invoiceable`/
`contractsEnabled`/`expensesEnabled` on or off for a quest
(`quests.setQuestFeatures()`, the same `??`-fallback-to-stored patch
semantics `set_quest_billing` already uses). Ungated at the schema level —
no `confirm` string — for the same reason `archive_quest`/`unarchive_quest`
are ungated: this is reversible, not destructive, so a confirmation string
would be guardrail theatre rather than a real safeguard.
`commands/tasks.md` carries the actual safety property: confirm with the
user which quest and which flag(s) before calling it, never as a side
effect of another request, and — the failure mode this guardrail exists
for specifically — never call it to route around `generate_invoice`/
`generate_contract`/`log_expense` refusing because a feature is off.
**The enforcement itself has zero duplicate code**: none of those three
tools carry a guard of their own (see "Invoicing"/"Contracts" above) — the
refusal lives entirely in `src/core/`, and reaches Claude only because
`mcp/server.js`'s `callTool` already turns any thrown `ValidationError`
into an `isError: true` result. `create_quest` deliberately still doesn't
expose the three flags at creation, the same reasoning it already
withholds `billingMode`/`flatFee` for — a Claude-created quest comes out
fully enabled, identical to every quest that predates this feature, with
no human cleanup required.

**`add_subtask` fills a gap `create_tasks` left open, and carries one
Claude-only restriction.** `create_tasks` always starts its recursion at
`parentId: null`, so it can nest subtasks *within* a batch it creates but
can't attach one to a task that already exists. `add_subtask` takes an
existing `parentTaskId` and calls `tasksCore.createTask()` directly — no new
core logic, and it inherits `createTask`'s own validation (blank title, bad
urgency/date, a parent that doesn't exist). It works at any depth, not just
under a top-level task, same as the tavern UI's "+ Subtask". The one thing
it adds on top is refusing a parent whose `status` is `done`: that check
lives in the MCP handler on purpose, not in core, because the web UI offers
"+ Subtask" on done rows too and this change wasn't meant to alter that —
it's a limit on what Claude does by default, in the same spirit as
`add_lore` only accepting note/url kinds. Like every task-creating tool it
never logs time; `test/mcp.test.js` proves that by sending `hours`/`minutes`
anyway and checking the task's logged time stays zero.

Deletion gets the analogous treatment in the other direction: `deleteQuest`/
`deleteTask` in core are plain and ungated (nothing stops a future adapter
from calling them freely), but `delete_quest`/`delete_task` in
`mcp/tools.js` refuse unless `confirm` exactly equals the target's name or
title. That gate lives in the MCP adapter specifically because the brief's
"don't delete without permission" is about Claude, not about this codebase
in general.

**One non-obvious bug worth knowing about if you touch `completeTask`:**
it used to wrap its two writes (the time entry, the status flip) in a plain
`BEGIN`/`COMMIT`. That breaks the moment it's called from inside another
transaction — which `create_tasks` needs to do, batch-creating a tree where
some nodes arrive pre-marked `completed: true` — because SQLite refuses a
`BEGIN` while one is already open. Found by actually spawning the server
and driving a nested-completion call through real stdio, not by reading the
code. The fix is `SAVEPOINT`/`RELEASE SAVEPOINT`/`ROLLBACK TO SAVEPOINT`
instead: a savepoint nests correctly whether or not a transaction is already
open, so `completeTask` stays atomic on its own *and* composes safely
inside a caller's larger transaction.

**Invoicing draws the same guardrail `complete_task` draws against a time
value, just one lifecycle stage further along.** `generate_invoice` and
`generate_client_invoice` create a draft and stop —
`createDraftInvoice`/`createDraftClientInvoice` are the only functions that
*create* an invoice that `mcp/tools.js` calls. `issueInvoice`, `markPaid`,
and `voidInvoice` have no
corresponding tool at all, on the same "absent capability, not a refused
action" reasoning as `complete_task` never taking an hours argument: issuing turns a freely
discardable preview into a permanent, numbered document meant for a real
client, which the brief's spirit puts squarely on the human side of the
line, not something worth automating even with a confirmation gate. The
number convention (`getNumberingSettings`/`saveNumberingSettings`) has no
tool either, in either direction, for the reason business config has none.
`test/mcp.test.js`'s `tools/list` regression test asserts no tool name
matches `issue_invoice`/`mark_*_paid`/`void_invoice` or mentions numbering
or invoice settings, and that no schema property is an issue date, a paid
date, a prefix, or a start-from value — the same style of live check as the
hours/minutes assertion above.

`list_invoices` and `get_invoice` are plain reads, and deliberately return a
*summary* (`summarizeInvoice` in `tools.js`), not the raw core row: for a
client invoice `project_id` is only an anchor (see "Data model"), so
passing it along as `projectId` would tell Claude a multi-quest invoice
belongs to one quest. `quests` is the real answer, and storage details
(file paths) stay out. `list_unpaid_invoices` returns the same shape.

**`delete_draft_invoice` is the one tool that removes an invoice, and its
guard is in the handler, not in core.** `invoices.deleteInvoice()` rightly
refuses a generated invoice that isn't a draft — but it deletes an
*uploaded* invoice at any status, because an upload has no gapless number or
frozen snapshot to protect, which is right for the tavern UI and exactly
what Claude must not do on its own say-so. So the handler refuses anything
with `source === 'uploaded'` and anything whose status isn't `draft`, with a
message that says why, and only then calls core. It has no `confirm`
argument — the `archive_quest` reasoning: a discarded draft costs nothing,
because its time and expenses go back to unbilled and it can be generated
again — but `commands/tasks.md` says to discard only when asked, or when it
is a draft Claude generated in the conversation and the user has said is
wrong. (Core's `ON DELETE SET NULL` on the two `invoice_id` stamp columns
would un-bill them even without `deleteInvoice()`'s own explicit `UPDATE`s;
those are belt-and-braces.) `test/mcp.test.js` proves each refusal by
putting an invoice into each state with the same core calls the UI makes —
the MCP server has no way to — and the two guards were mutation-checked:
removing either one fails a test.

`generate_contract` draws the identical line one lifecycle stage later, for
contracts: drafts only, via `createDraftContract`, and there's no
`finalize_contract` tool at all. Its `estimatedHours` argument is one of
two deliberate exceptions in this file to the no-time-values guardrail
above (`set_task_time` is the other — see below) — see "Contracts" for why
`estimatedHours` specifically is structurally incapable of reaching an
invoice or a time entry, not merely instructed not to; the two exceptions
are safe for different reasons, not the same one. The guardrail test
asserts both exceptions' presence positively, alongside checking every
other tool for absence.

**`generate_tax_worksheet` is the one tool in this file with no guardrail
reasoning attached to it at all, and that's deliberate to note, not an
oversight.** Every other tool discussed above either can't reach a
time/money value it shouldn't, or stops short of a permanent action — this
one has neither risk to guard against, because `tax.getWorksheetData()`
(see "Tax records" below) only ever reads `invoices`/`expenses` and
aggregates them; nothing in that module writes to any table. It's the same
shape as `list_quests` or `revenue_summary`, not a scaled-down
`generate_invoice`. The one thing its handler does deliberately: destructure
`business` out of `getWorksheetData()`'s result before returning it.
`getWorksheetData()` bundles the business config in for the HTML renderer's
header, but Claude has no reason to see the user's own name/address echoed
back through an unrelated tool's result — the same "no tool reads business
config" line the paragraph below draws for the Settings screen's own data,
applied here even though this tool's *purpose* has nothing to do with
business config at all.

Business config (the Settings screen's `fullName`/address/payment terms)
has no tool in either direction, read or write — not a guardrail exactly,
since there's no billing-amount or deletion risk in Claude seeing or
changing it, just no clear benefit to programmatic access to what's
otherwise a rarely-touched piece of the user's own identifying information.
`mcp/tools.js`'s header comment records the reasoning so it doesn't need
re-deriving if the question comes up again.

`search_lore`/`add_lore` landed with Phase 3, but `add_lore`'s `kind` enum
is `['note', 'url']` only — no `file`. Same "absent capability" reasoning as
`complete_task` never taking an hours argument, applied for a practical
reason rather than a policy one: there's no good way to push file bytes
through a JSON-RPC tool argument, and even if there were, Claude doesn't
have a file sitting on disk to upload in the first place. `test/mcp.test.js`
asserts the enum has no `file` option, so that stays true even if someone's
tempted to add it later.

**`set_task_urgency`/`set_task_due_date`/`set_task_billable`/`set_task_time`/
`add_task_note`/`set_quest_billing` are all narrow setters, not one generic
`update_task`/`update_quest` tool — a deliberate shape, not an oversight
from adding each one separately.** Every one of them threads straight into
`updateTask()`'s, `setQuestBilling()`'s, or (for `set_task_time`)
`setUnbilledTime()`'s existing patch-style core function, so a single
generic tool *could* technically do the same job with one more argument
each time. Narrow tools instead make each call self-describing in a Claude
Code transcript — `set_task_billable({taskId: 12, billable: false})` reads
as exactly what happened, where `update_task({taskId: 12, billable: false})`
reads as "some field changed, check the diff to find out which." It also
means a schema mistake in one setter (a wrong type, a missing enum) can't
silently affect an unrelated field the way a shared options object might.
`set_quest_billing` is the one of these that isn't task-scoped — it wraps
`quests.setQuestBilling()` (see "Archiving" below for the sibling
`archive_quest`/`unarchive_quest` tools that also live on `quests.js`),
letting Claude switch a quest between hourly and flat-fee billing or set
either mode's rate/fee, with the same "preserve the other mode's amount"
behavior the tavern UI's own billing dialog relies on.

## Profiles

A profile is a completely separate `TURNBASE_DATA_DIR`-shaped dataset — its
own database, Lore files, uploaded documents, and business config — so one
person can develop against a `test` profile without it ever mixing with a
`real` one doing actual client work. The concrete reason this had to exist:
the invoice counter is kept per database, so test and real invoices sharing
one database would leave real client-facing numbers with gaps in them.

**Folder-per-profile, not an `owner_id` column — a deliberate,
costed-out choice, not the obvious "add a users table" default.** Only two
tables (`projects`, `clients`) are root tables that would need an owner
column; every other domain table is reachable from one of those via a
foreign key. But actually scoping every query by owner would touch far more
than those two tables: 39 of the app's 56 `SELECT`s need a real edit (only
15 get a literal `WHERE owner_id = ?`; the rest are bare-id lookups or
global aggregates with no scoping to inherit), plus all 29 of its write
statements — roughly 68 statements total, none of them scoped by ownership
today — including the four tax-worksheet aggregates (`tax.js`) and `revenueSummary()`
— unscoped, they'd silently blend every owner's revenue and expenses into
one figure — and the invoice-number allocator
(`invoices.js`'s `BEGIN IMMEDIATE` block), which would need to become
sequential-*per-owner* (it was per-owner-per-year when this was costed;
numbering no longer has a year — see "Invoicing"), touching the allocator
and the `UNIQUE` constraints at once. Two of those constraints (`projects.slug`,
`invoices.number`) are declared inline, so widening them needs SQLite's full
table-rebuild dance. Folder-per-profile gets correct-by-construction
per-profile invoice numbering and business letterhead for free, and touches
zero existing queries — the entire feature is new files (`src/core/profiles.js`,
`src/web/auth.js`) plus small, additive changes to the three entry points.

**The registry** (`src/core/profiles.js`) is a single JSON file,
`profiles.json`, living at `paths.resolveProfileRoot()` (`XDG_DATA_HOME`-only
— deliberately does *not* follow `TURNBASE_DATA_DIR`, since that variable is
the "skip profiles entirely" escape hatch, and profile resolution needs to
keep working regardless of whether it's set). Written atomically (temp file
+ rename, same idiom `config.js`'s `saveBusinessConfig` already uses) at
mode `0600`, since it holds every profile's password salt+hash. Passwords
are hashed with `crypto.scrypt` (async, so hashing never blocks the event
loop for other requests) and verified with `crypto.timingSafeEqual` against
an *exact*-length check on the decoded hash first — `Buffer.from(str,
'hex')` doesn't throw on invalid hex, it silently truncates, and a
corrupted/short hash without that length check would trivially
`timingSafeEqual`-match a same-length-zero derived key against *any*
password, verifying successfully. Caught by the test suite, not by
inspection. `listProfiles()` returns name/`createdAt` only; the full record
(salt+hash included) is `getProfile()`, used internally only — never
returned from an API route.

**Every whole-process entry point resolves the active profile once at
startup**, before opening any database: `bin/turnbase.js`'s
`resolveActiveProfile()` (`serve`/`init`) and `mcp/server.js`'s
`resolveActiveProfileForMcp()` both call the same
`profiles.resolveActiveProfileDataDir(root, legacyDbPath)`, which is pure —
it returns `{dataDir, reason}` rather than printing or exiting itself, so
each entry point owns its own message (`bin/turnbase.js` prints a specific
next command per case; `mcp/server.js`, whose stdout is reserved for
JSON-RPC, logs one consolidated line to stderr). Three refusal cases, not
guesses: no profiles and no legacy database (nothing to work with yet), a
legacy pre-profiles database sitting unmigrated (silently starting against
it, or silently migrating it, would both be the wrong call for a user's
financial data), and profiles existing but none marked active.

**The HTTP auth layer** (`src/web/auth.js`) is genuinely new surface — there
was no cookie/session code anywhere in this app before it, same "hand-roll
it, no dependency" posture as `multipart.js`. Sessions are an in-memory
`Map<token, {profile, expiresAt}>`, deliberately never persisted: a server
restart logging everyone out needs no session table, no expiry sweep, and no
migration, and restarting is already required to pick up a profile switch
made outside the process anyway. Cookie flags are `HttpOnly; SameSite=Strict`
with no `Secure` — the app is plain http on loopback, and `Secure` would
stop the browser storing the cookie at all.

Logging in as a *different* profile than the one already active calls
`switchProfile()`: closes the outgoing db handle, **sets
`TURNBASE_DATA_DIR`** (not just an explicit db path) before reopening, and
clears every session. The env var matters specifically because
`lore.js`/`invoices.js`/`contracts.js` all resolve their own file-storage
paths (`resolvePaths().loreDir`/`outDir`) independently of the db handle, at
the point of each operation — swapping only the db handle would leave
uploads made after a switch landing in the *old* profile's folder while
their rows went into the new database, a split-brain bug rather than a
merely stale value. Clearing every session on a real switch is what keeps
the one-active-profile-per-process design from becoming a data-corruption
risk: a cookie minted against the closed-and-replaced db handle must not be
silently honoured afterward. Logging in again as the profile that's
*already* active skips all of that and just mints a new session — a second
tab or device must not evict an existing one just because someone logged in
again.

**MCP follows the same active profile, including a switch made mid-session.**
`refreshActiveProfile()` re-reads the registry before every `tools/call`
(not `tools/list`/`initialize`, which never touch a database) and swaps the
context's db handle if it's changed — one `readFileSync` of a small JSON
file per tool call, a fair price for the guarantee that a profile switch
made in the browser reaches Claude on its very next call rather than
silently continuing against the old profile until the MCP process happens
to restart. `TURNBASE_DATA_DIR` set bypasses this entirely, the same escape
hatch as everywhere else — which is why every existing MCP test, which pins
an explicit data dir per test, needed no changes.

**One profile is active per running server process, by design, not as a
current limitation to fix later.** Turnbase was never meant to serve two
profiles' data simultaneously from one process — two browser tabs logged
into different profiles will fight over which one the shared server
actually points at, and the loser's session gets silently invalidated by the
mechanism described above rather than continuing to work. Two genuinely
simultaneous profiles means two `turnbase serve` processes on different
ports.

**The login screen (`public/app.js`'s `renderLoginView()`) is the one
full-page view in the tavern UI that isn't a `<dialog>`** — every one of the
other eleven assumes an authenticated page already behind it, opened from a
button that only exists once the header is visible. `handleResponse()`
(every API call in the client funnels through it) redirects to `#/login` on
any `401`, from anywhere — a session expiring mid-use, the server
restarting, a logout in another tab — rather than surfacing a raw "request
failed (401)"; `render()`'s own error handling knows to skip its generic
error box when the hash is already `#/login`, since the pending
`hashchange` is about to replace the screen anyway. A dedicated
`getSessionOrNull()` bypasses that throwing path for the one case where a
`401` is the expected, normal answer: the initial session check on page
load, which runs *before* the first `render()` specifically so a missing
session redirects straight to the login view instead of letting the board's
own API calls fail into the reactive handling first.

**The migration path** (`profiles.checkMigrationTarget()` +
`importLegacyFiles()`, wrapped by `bin/turnbase.js profile migrate <name>`)
moves a pre-profiles install's database plus its `-wal`/`-shm` siblings —
SQLite's WAL mode can leave real committed data sitting only in the `-wal`
file, so a `.db`-only move can silently lose it — and `lore/`/`out/`
wholesale, but *copies*, not moves, the business config, leaving the
original in place as a backup. The "target already has something in it"
check has to run *before* `createProfile()`, not after: `createProfile()`
itself pre-creates the profile's `lore/`/`out/` directories as part of
registering it, so a check run afterward would always see two empty
placeholder directories and refuse. Password prompting
(`bin/turnbase.js`'s `promptPassword()`) is a plain, unmasked `readline`
question — masking keystrokes needs raw-mode stdin, not worth hand-rolling
for a one-time local step.

## The tavern UI

`public/` is plain HTML/CSS/JS with no build step and no framework — it's
served exactly as written. Fifteen things worth knowing before changing it:

- **One task dialog, three modes — but edit carries more than its name
  suggests.** Add, edit, and complete all use the same
  `<dialog id="task-dialog">`; `MODE_FIELDS` in `app.js` shows/hides field
  groups by `data-field`. Edit's fields are `title`/`urgency`/`dueDate`/
  `time`/`note` — the `time` fieldset is the exact same one `complete` uses,
  but with different meaning: `openTaskDialog()` pre-fills it with the
  task's *current* `uninvoicedOwnMinutes` (threaded through via
  `data-uninvoiced-own-minutes` on the row, since the task object handed to
  the dialog comes from the row's own dataset, not a fresh fetch), and
  submitting always calls `API.setTaskTime()` unconditionally — never
  conditionally on "was anything entered," because the fields already show
  a real number and blank now means 0, not "leave alone." `complete`'s time
  field stays exactly as it was (optional, still calls `completeTask()`,
  which still only appends) — this change is scoped to edit specifically.
  Edit also has its own "Delete Task" button, pinned to the opposite side
  of the dialog's Cancel/Save pair via `margin-right: auto` on
  `.tb-dialog__delete` (see that rule's comment for why a plain
  `justify-content` change on the shared `.tb-dialog__actions` would have
  broken every other dialog using it), shown only in edit mode. Both of
  these went through a brief intermediate state — a standalone "+ Time"
  button/dialog (additive, not set-based) and a standalone "Delete" button,
  one per task row — before landing here instead.
- **A capability existing in the code isn't the same as a user finding it.**
  Reopening a done task worked correctly from Phase 1 on — the checkbox
  toggles `complete-task`/`reopen-task` by current status, and
  `reopenTask()` had a passing test the whole time — but the only affordance
  was clicking the same checkbox again, with no visible change beyond the
  strikethrough disappearing. A user reported it as simply not being
  possible. The checkbox still works exactly as before; there's now also an
  explicit "Reopen" text button on a done task, same as "Edit" and
  "+ Subtask," so the capability doesn't depend on someone guessing that a
  checkbox un-checks itself. A related report — completing a task with no
  time, then finding no way to correct it, since the edit dialog silently
  ignored an `hours` field — is what `tasks.setUnbilledTime()` (see "The
  task tree" above) and edit mode's `time` fields both trace back to; a
  third report, once time became correctable, asked what happens to time
  once it's actually billed — see the History tab, below.
- **The task row shows unbilled time, not all-time total — and a fully
  issued, fully done task isn't in the row list at all.** "Issued," not
  merely "billed": `isTaskHistorical()` (see "The task tree" above)
  deliberately waits for `billableUnissuedMinutes === 0`, which a still-
  discardable draft invoice doesn't satisfy — only issuing does.
  `renderTaskNode()` displays `node.uninvoicedMinutesFormatted` as the
  primary figure (this is
  what "resets to zero" the moment everything's invoiced) plus a `.tb-task__billed`
  note when `invoicedMinutes > 0`. The board card and quest header are
  unaffected — `quests.getQuestSummary()` still reports the all-time total,
  a lifetime figure that has no reason to reset. Above the tree, an
  Active/History toggle (`.tb-task-tabs`, plain `hidden`-attribute show/hide,
  no re-fetch) switches between `quest.tasks` and `quest.taskHistory` — see
  `isTaskHistorical()` above for exactly when a task crosses over.
  `renderHistoryTaskNode()` is a separate, simpler render function (no
  urgency seal, no checkbox, no action buttons — there's nothing left to do
  or bill) rather than a flag threaded through `renderTaskNode()`'s
  recursion.
- **Data flows through `data-*` attributes, not client-side state.** Every
  action button's row (`.tb-task`, `.tb-next-item`) carries the data its
  action needs (id, title, urgency, due date, note). The delegated click
  handler on `#app` reads `closest('.tb-task, .tb-next-item')`'s `dataset`
  rather than querying a cached copy of the current quest — there's no
  client-side store to keep in sync, so there's nothing to go stale.
- **Every render re-fetches from the API.** After any mutation, the handler
  just calls `render()` again rather than patching the DOM in place. That's
  a deliberate simplicity trade for an app this size: always correct, at the
  cost of a network round-trip that's imperceptible on localhost.
- **`escapeHtml()` wraps every piece of user-provided text** interpolated
  into a template string (titles, notes, quest names). Enum-constrained
  fields (`urgency`, `dueDate`) are interpolated without it, because core
  already rejects anything outside a fixed set before it can be stored —
  there's no path for an unvalidated value to reach the template.
- **The RPG theme lives only in `public/`** (`tavern.css`, and the copy
  written into `app.js`). `src/render/` (invoices, contracts, and the tax
  worksheet) must never import anything from here — that boundary is
  what keeps the professional documents professional. See "Invoicing" below
  for the first real exercise of it.
- **A `<select>`'s value change fires `change`, not `click`.** Every other
  interactive element in this file — buttons, links — goes through one
  delegated `click` listener on `#app`, reading `data-action` off whatever
  was clicked. The tax category `<select>` on each expense row (see "Tax
  records" below) needed the same "delegate once, don't wire a listener per
  row" approach but for a different event, so it gets its own delegated
  `change` listener rather than stretching the click handler to also branch
  on event type.
- **`.tb-field { display: block }` beats the browser's own
  `[hidden] { display: none }` — author-origin CSS always wins over
  user-agent-origin CSS at equal specificity, regardless of source order.**
  This silently defeated every dialog's own field-visibility toggling at
  once (`MODE_FIELDS`, the client dialog's existing/new toggle, the contract
  dialog's flat/hourly toggle, the Lore dialog's kind toggle) — the JS logic
  for all of them was already correct; setting `.hidden = true` on a
  `.tb-field` element just never visually took effect. Fixed with
  `.tb-field[hidden] { display: none; }` (specificity `(0,2,0)`, beating
  `.tb-field`'s own `(0,1,0)`), and the same fix had to be repeated for
  `.tb-notice` and later `.tb-step` for the identical reason — any class
  that sets its own `display` needs its own `[hidden]` override alongside
  it, and there's no way to fix this once for every current and future
  class at the same time.
- **`render()`'s scroll-position contract: capture `window.scrollY` before
  anything mutates the DOM, restore it (clamped to the new, possibly
  shorter document's height) after.** Every mutation in this app re-renders
  by rebuilding `#app`'s `innerHTML` from scratch, via a loading-state swap
  first — that swap collapses page height for an instant, and the browser
  clamps `scrollY` to whatever the temporarily-shorter document allows,
  which reads as "the page jumps to the top" on every single action.
  `render({ preserveScroll = true })` is the fix, and it's opt-out, not
  opt-in: the two navigation-triggered call sites (`hashchange`,
  `DOMContentLoaded`) pass `preserveScroll: false` because jumping to the
  top *is* correct when the route actually changed; every mutation-driven
  call site relies on the default. A handler that bypasses `render()`
  entirely to toggle visibility itself (the archive tab's own show/hide,
  before it was folded into a single toggle button) has to reimplement this
  same capture/restore pair by hand or it silently regresses — found and
  fixed exactly that way once, on the archive toggle specifically.
- **An uploaded invoice or contract shares its row's action-button lookup
  table with generated ones via a synthetic status, but shares nothing else
  — not the delete route, not the view link.** `renderInvoiceEntry()`/
  `renderContractEntry()` branch on `source === 'uploaded'` for exactly two
  things: which URL "View" points at (`/download` instead of `/render` —
  there's nothing generated to render), and which API call "Delete" makes
  (`deleteUploadedContract()`/a dedicated invoice path, never the generated
  one) — because the uploaded and generated variants live in different
  tables with independent `id` sequences (see "Contracts" below), so the
  same numeric id on a row could otherwise resolve to the wrong record
  entirely. Both row templates stamp `data-source` for this reason
  specifically, alongside the existing `data-*-id` — a dispatch handler
  that only branched on the action name, not also the row's source, would
  silently call the wrong endpoint the first time two ids happened to
  collide.
- **The Invoices/Contracts/Expenses sections use template-string exclusion,
  not `[hidden]`.** Each section renders as `${quest.<flag> ||
  quest.<list>.length > 0 ? '<section>...</section>' : ''}` — omitted from
  the HTML entirely when the flag is off and nothing exists yet, present
  (with existing records, but no "+ Generate/Upload/Log" button) when the
  flag is off but records already exist, matching this app's existing
  `quest.localDir`/`quest.notes` pattern rather than the `[hidden]`-toggle
  pattern used elsewhere in this file. Deliberately not `[hidden]` here:
  `.tb-board__header-actions` and its siblings set their own `display`, and
  as the bullet above this one found the hard way, that beats
  `[hidden] { display: none }` at equal specificity unless every such class
  gets its own `[hidden]` override — easier to never toggle these sections
  in place at all, since `render()` already rebuilds `#app` from scratch on
  every mutation regardless. When a section renders with its flag off but
  real data present, a short `<p class="tb-empty">` note stands in for the
  missing button (e.g. "Expenses are turned off for this quest. Anything
  already logged stays here.") so the gap reads as a deliberate state, not
  a bug. The cog dialog (`#quest-settings-dialog`, renamed from
  `#quest-billing-dialog` — it stopped being only about billing amounts the
  moment it grew these three toggles) submits billing, then the name, then
  features *sequentially*, not via `Promise.all`: billing is the only call
  that can fail validation (flat mode with no fee), so running it first
  means a validation failure writes nothing at all, rather than leaving
  flags already changed while billing silently failed underneath. A blank
  name is refused in the browser before any call goes out, for the same
  reason, and the rename (`POST /api/quests/:slug/name`,
  `quests.renameQuest()`) is only sent when the name actually changed.
  **Renaming changes the display name only — the slug never moves.** It's
  the quest's address in the `#/quest/<slug>` URL, every MCP `questSlug`,
  and its lore folder, so re-deriving it would break all of those for a
  cosmetic gain; a typo in the original name stays in the slug. Frozen
  documents keep the old name (an issued invoice's or finalized contract's
  snapshot, and a draft invoice's lines, written when it was drafted),
  while a draft invoice's "Services Rendered for" heading reads the live
  name. The "Set an Hourly Rate" shortcut in the invoice dialog opens the
  same settings dialog, so the Generate Invoice button carries
  `data-quest-name` too, to keep the Name field filled in from there.
  And the cog button's `data-invoiceable`/`data-contracts-enabled`/
  `data-expenses-enabled` attributes need `=== 'true'`, not `Boolean(...)`,
  to read back — `dataset` values are always strings, and `Boolean('false')`
  is `true`, the same trap one layer up from `quests.validateFeatureFlags()`'s
  own strict-boolean check at the core level (see "Data model" above).
- **The Invoices page is a route with a query string, and its filters are
  route changes.** `currentRoute()` splits the hash on `?` *before* splitting
  on `/` — otherwise `invoices?client=3` reads as the whole first segment and
  matches nothing — and reads `client`/`quest` with `URLSearchParams`
  (`#/invoices?client=3&quest=slug`). A garbage client id just means no
  client filter, like a bad `#/tax` year; a stale quest slug makes the list
  call fail, which clears the filters instead of stranding the page on an
  error with no way back. The two filter `<select>`s are wired directly
  after the page's `innerHTML` is written (the lore-search pattern), not
  through the delegated `change` listener, and choosing one just sets
  `location.hash` — so Back and refresh both keep it. A row is
  `renderInvoiceRow()`, the same one a quest's own invoice list uses, plus a
  line saying who it's for, which quests it covers, and when; there is
  deliberately no read-only mode, so **Issue**/**Void**/**Delete** act on the
  whole invoice from anywhere it's listed. `renderInvoiceEntry()` is a
  one-argument wrapper on purpose: `list.map(renderInvoiceRow)` would hand the
  array index in as the row's second argument, the "extra line" text.
- **Creating a client invoice opens a tab after an `await`, and says what it
  left out through one-shot module state.** The handler awaits the API, then
  calls `window.open(<render URL>, '_blank', 'noopener')` — the draft should
  just appear, as asked. A browser is allowed to refuse a window opened
  after an `await` (it worked in headless Chromium; a pop-up blocker may not
  allow it), so nothing depends on it: the new draft is also on top of the
  list with its own **View**. `pendingInvoiceNotice` ("Not on the new draft:
  Delta (it bills a flat fee …)") is a module variable set just before the
  re-render and cleared as it's shown — it describes one thing that just
  happened, not something a bookmarked URL should reproduce, which is why it
  isn't a route parameter. The page keeps the current filter if the new
  draft is still inside it and otherwise shows everything; a quest filter is
  always cleared, because which quests the draft covers isn't known there
  and guessing wrong would hide it.
- **The header is a grid, and the new dialogs opt in to a checkbox layout.**
  The banner sits in the middle column of `minmax(0,1fr) auto minmax(0,1fr)`
  and the menu in the right-hand one, where it wraps onto a second line
  rather than overlapping. The first version pinned the menu to the corner
  over a centred banner, which only works while the menu is narrower than
  the space beside the banner; measured in a real browser the four-item menu
  is about 580px and the banner about 270px, so it overlapped at every width
  up to ~1500px. At ≤1024px
  the menu collapses behind the hamburger, and that dropdown is
  absolutely positioned, so it has to reset `grid-column: auto` — a
  positioned child of a grid that names a column is placed against *that
  column*, not the header, and would be squeezed to one column's width. One
  `.tb-header__menu .tb-btn` rule styles every item, so a fifth one needs no
  new CSS. Separately, `.tb-field input` is `display: block; width: 100%`
  for every input, which stacks a checkbox or radio on its own line above
  its label text — an existing quirk of every older dialog. The
  `.tb-field--check` modifier fixes that for the two Invoices-page dialogs
  only, and is deliberately not applied globally, so the older dialogs render
  exactly as before; a global fix is a separate, optional change.

## Lore

`src/core/lore.js` owns three kinds of entry — file, url, note — behind one
`addLore()`/`searchLore()`/`deleteLore()` surface, used identically by
`src/web/api.js` and `mcp/tools.js` (with `add_lore` restricted to
note/url — see above).

**File storage is content-hashed.** An uploaded file lands at
`paths.loreDir/<quest-slug>/<sha256>.<ext>`; re-uploading identical bytes
under a different name or title reuses the existing file rather than
writing a duplicate. `deleteLore()` never deletes the file itself, only the
database row (and its FTS entry) — with content-hash sharing, there's no
cheap way to tell "orphaned" apart from "still referenced by another entry"
at delete time, and a stray file on disk costs nothing that matters for a
personal-scale tool. Search only covers `title`/`note`/`url` — a file's
actual contents are never extracted or indexed, only its metadata.

**The hash-and-store mechanism itself now lives in `src/core/documents.js`**
(`storeContentAddressedFile(rootDir, subdir, {data, originalFilename})`),
extracted out from underneath `lore.storeLoreFile()` rather than duplicated
when uploaded invoices needed the identical behavior (see "Invoicing"
below). `lore.js`'s own version is now a thin wrapper passing
`paths.loreDir` as the root — same on-disk location as always, so
`test/lore.test.js` needed no changes for the extraction. `rootDir` is a
real parameter, not something `documents.js` resolves for itself, precisely
so two callers can use two different roots: Lore keeps `paths.loreDir`,
while uploaded invoices/contracts use `paths.outDir` — its first real use,
after sitting reserved-but-empty since Phase 1.

**The multipart parser (`src/web/multipart.js`) is hand-rolled** — same
zero-dependency approach as everything else here. The one rule that
matters throughout it: nothing gets decoded to a JS string until it's
*known* to be a text field rather than file content, since file bytes can
be anything a lossy string conversion would corrupt. It was verified
against real browser-shaped bodies — Node's own `fetch` + `FormData`,
captured on a throwaway `http.Server` — rather than a hand-built
approximation of the wire format, including a byte-exact round-trip of
random binary content with a fake boundary-like string deliberately
embedded inside it. `test/multipart.test.js` keeps that verification as a
permanent regression check.

**Search queries are always safely escaped before hitting FTS5.** Raw user
text can contain FTS5 query syntax (`"`, `-`, `:`, unbalanced parens) that
would throw a syntax error rather than just fail to match — a search for
`v2 (final)?` or `some-word` is a completely reasonable thing to type.
`buildSafeMatchQuery()` quotes every word individually (escaping internal
quotes) and ANDs them together, which keeps "all these words, anywhere"
semantics while making the whole expression syntax-safe regardless of what
punctuation it contains.

**File downloads are always `Content-Disposition: attachment`, never
`inline`, plus `X-Content-Type-Options: nosniff`.** This is arbitrary
user-uploaded content served back from the app's own origin — letting a
browser render it in place (an uploaded `.html` or `.svg`, say) would be a
self-XSS route in through the front door, regardless of what Content-Type
the upload claimed. Forcing a download instead of a render means the
declared type never gets a chance to matter in a way that's exploitable.

## Invoicing

`src/core/clients.js`, `expenses.js`, `config.js`, and `invoices.js` — the
last of these is the only place that touches `invoices`/`invoice_lines`
directly; the web API and MCP tools both go through it, same "one core"
rule as everywhere else. Two invariants, both from `schema/004-invoicing.sql`,
shape almost everything in `invoices.js`:

1. **An invoice is immutable once it leaves `draft`.** `invoice_lines` are
   written once, at draft creation, from the task tree and expenses as they
   stand *right then* — `computeDraftLines()` is pure (reads, writes
   nothing) and is what both the draft-creation path and a would-be preview
   endpoint call, so a preview can never show something different from what
   creating the draft actually produces. Once issued, `snapshot_json`
   additionally freezes everything needed to reproduce the rendered
   document byte-for-byte, including business-config values that could
   themselves change later (an address, a rate). `getRenderData()` branches
   on this directly: a draft has no snapshot yet, so it builds fresh from
   current data; anything past draft reads the snapshot exclusively and
   never touches `tasks`/`time_entries`/the live business config again. The
   immutability test (`test/invoices.test.js`) proves this the blunt way —
   rename the task and log 1000 more hours against it *after* issuing, then
   assert the rendered invoice still shows the original title and total.
2. **An invoice number is allocated at issue, never reused, and — when
   counting up — never skips unless you ask it to.** Only possible if
   numbers are allocated at *issue* time, not draft-creation time — a draft
   can be generated, reviewed, and discarded without ever being sent, and if
   discarding a draft could leave a hole in the sequence, the sequence
   wouldn't be gapless. So `number`/`number_year`/`number_sequence` stay
   `NULL` for a draft's entire life, populated exactly once by
   `issueInvoice()`. (This used to read "gapless and sequential *per year*";
   the convention is now a per-profile choice and has no year — see "The
   numbering convention" below. Numbers issued under the old rule are
   untouched.)

**`createDraftInvoice()`/`createUploadedInvoice()` refuse before anything
else if `quest.invoiceable` is false** (`schema/013-quest-feature-flags.sql`)
— checked before the "no client linked" guard, since "invoicing is off for
this quest" is the more fundamental problem; telling someone to link a
client for a quest that can never be invoiced at all would be the wrong
message. This is a completely separate, earlier-stage gate from
`computeDraftLines()`'s existing `$0`-rate refusal below — a quest can
independently be invoiceable-and-unpriced (refuses with "no hourly rate
set" once there's real time to bill) or non-invoiceable-and-priced
(refuses with "invoicing turned off" regardless of rate). Neither replaces
the other, and both still run at the core level, so an MCP `generate_invoice`
call gets the identical refusal a browser would — no duplicate guard
anywhere in `mcp/tools.js`.

**`issueInvoice()` uses `BEGIN IMMEDIATE`, not a `SAVEPOINT`, and that's the
one place in this codebase where that's correct.** Everywhere else
(`completeTask`, `createDraftInvoice`) needs to compose inside a caller's
already-open transaction, so those use `SAVEPOINT`/`RELEASE
SAVEPOINT`/`ROLLBACK TO SAVEPOINT`. Issuing needs the opposite property: it
must *be* the outermost transaction, acquiring SQLite's write lock
immediately rather than at first write, so two processes racing to issue an
invoice can't both read the same "last number used" before either commits.
Because the status the caller checked was read *before* that lock was
taken, `issueInvoice()` re-reads it inside the transaction and requires it
to still be `draft` — another process may have issued or deleted the same
draft in between. `BEGIN IMMEDIATE` must never itself be called from
inside an already-open transaction (SQLite would reject the nested `BEGIN`,
the same failure mode the `SAVEPOINT` fix elsewhere exists to avoid) — which
is why `issueInvoice()` is never called from within `createDraftInvoice()`'s
savepoint or any other open transaction. This was verified directly against
the primitive itself — two real child processes, not two threads, hammering
`BEGIN IMMEDIATE` + read-max + insert + `COMMIT` against the same on-disk
SQLite file for 200 allocations total — before writing `issueInvoice()`:
zero duplicate numbers, zero gaps. `test/invoices.test.js`'s file header
documents this explicitly, so the numbering *logic* is unit-tested there
without re-proving the concurrency primitive per test.

**The numbering convention is a per-profile setting
(`schema/014-invoice-numbering.sql`, `invoice_settings`), and
`allocateNumber()` is the only thing that reads it.** Two modes. *Counting
up* issues `<prefix>NNNN` — zero-padded to at least four digits, longer
rather than truncated past 9999 — from one counter that never resets: the
next number is `max(startFrom, MAX(number_sequence) WHERE number_year IS
NULL) + 1`. The `number_year IS NULL` is what keeps older `2026-005`-style
rows out of the counter (the first new invoice is `0001`, not `0006`; the
strings can't collide). **"Start from" means the last number already
used**, not the first one to issue — so the default `0` yields `0001`,
entering `1041` yields `1042`, lowering it below what's been issued does
nothing, and raising it skips ahead on purpose. A void invoice keeps its
row, so its number is never handed out again. *Random* issues
`<prefix>` + four characters from A–Z0–9 using `crypto.randomInt`, and
requires at least one letter: an all-digit code like `0042` would be
indistinguishable from a counter number and could land on one the counter
later reaches, so excluding them (about 0.6% of codes) means the two
conventions can never collide and switching modes back and forth leaves the
counter alone. Both modes also skip any number string already taken
(`UNIQUE(number)` would otherwise turn a collision into an error that
repeats on every attempt), random gives up with a `ValidationError` after 50
tries, and `allocateNumber()` takes the generator as an injectable argument
purely so a test can force a collision. A partial unique index on
`number_sequence` (only where `number_year IS NULL`) backstops the counter at
the database level without touching random, draft, or uploaded rows (all of
whose sequence is `NULL`). `saveNumberingSettings()` validates everything
before writing anything and treats omitted fields as "keep what's stored";
changing the convention never touches an invoice already issued. The
prefix used to live in `business.config.js` as `invoiceNumberPrefix`; it
moved here, and a leftover key in an older config file is ignored rather than
carried over — every existing config had it empty, and a stale value
silently appearing in front of every number would be worse than setting it
once. The settings dialog's "next invoice will be numbered …" line is
computed in the browser from `lastUsedSequence` (there's no preview
endpoint), and a test (`test/invoice-numbering.test.js`) extracts the
dialog's real preview function from `public/app.js` and checks its text
against the number `issueInvoice()` actually issues, case by case, so the
two can't drift unnoticed.

**An invoice by client (`createDraftClientInvoice`) is one invoice across
every quest a client has, and it shares one write path with the
single-quest kind.** The quests come from `quests.listQuestsByClient`
(archived ones included). A quest with invoicing off, or one with nothing
left to bill, is skipped, and comes back in `skippedQuests` with the reason.
A quest with a *problem* — on an hourly quest a completed major task with no
time, or billable time at a $0 rate, both from the same `hourlyBlockers()` the
single-quest draft uses; on a flat-fee quest no fee set (`flatBlocker()`) —
makes the whole call refuse with one message naming every offending quest,
and writes nothing; billing some quests and quietly leaving others off is the
failure that rule exists to prevent. Each covered hourly quest becomes one
`level` 0 line (`round(Σ minutes / 60 × the quest's rate)`, rounded once per
quest, so the line is what's billed), optionally followed by one `level` 1
row per major task (amount 0), and that quest's expenses go beneath it,
named `"<description> (<quest>)"`. **A flat-fee quest goes on as its
project-fee line** — the same `buildFlatFeeLine()` its own invoice uses, so
no time is needed and it bills once ever — followed by its expenses; once its
fee is billed it comes back only for new expenses, and is skipped otherwise.
`itemizeTasks` doesn't apply to a fee. The invoice's `billing_mode` follows
what it bills: `'flat'` when it carries a fee and no time line (so an
invoice of fees prints without empty Time and Rate columns), `'hourly'`
otherwise, mixed ones included — the hourly table already leaves Time and
Rate blank on a line without them, as it does for expenses. Since a fee can
now sit on an invoice whose `project_id` is just an anchor, "has this fee
been billed?" is answered from the fee's own line (`fee_project_id`, below),
not from the invoice. `invoice_projects` records every quest
covered and `invoices.project_id` the lowest-id one as the anchor (see "Data
model"). **A client draft stamps the same `time_entries`/`expenses` rows a
quest draft does, at creation** — which is why it's listed, flagged "Client
invoice," under every quest it covers: hiding it until issued would show
that time as "Billed" with no invoice visible anywhere. Issuing builds the
snapshot's `quests` list from `invoice_projects`, and deleting the draft
unstamps every quest's time. `quests.deleteQuest` refuses a quest covered by
any invoice, anchor or not.

**Drafts are computed *inside* the savepoint, and that fixes a race that
predates client invoices.** The tavern web server and the MCP server are
separate processes writing one SQLite file. `insertDraft()` — now the one
place a draft is written, quest or client — originally had its lines
computed *before* the transaction opened, so two processes could both read
the same unbilled time; the second one's stamping `UPDATE` only touches rows
still unstamped, so it would silently stamp nothing while its lines went on
billing those minutes again: double-billed. `compute()` now runs inside the
`SAVEPOINT`, so the read and the writes belong to one snapshot and a
snapshot that went stale fails at its first write (`SQLITE_BUSY`) and rolls
back instead. Two more guards cover the same hazard from the other side: an
expense is stamped only `AND invoice_id IS NULL` and exactly one row must
change, and for an hourly invoice the minutes stamped must equal the minutes
on its level-0 lines; either failing is a plain `Error` and a rollback, never
a normal outcome. The layers are independent on purpose.
`test/client-invoices.test.js` drives a draft built on stale data, with two
real connections on one file, and it stays green if *either* the
compute-inside-the-savepoint change or the stamp checks is removed — it goes
red only with both gone, which is how the layering was confirmed — while a
second test forces each stamp to touch nothing and checks the draft is
refused and rolled back. `openDb()` also sets `PRAGMA busy_timeout = 5000`,
so ordinary write-lock contention between those two processes is a short
wait rather than an immediate failure; waiting can't repair a stale
snapshot, so that case still fails, which is the point.

**The untimed-task gate refuses only for a major task.** `hourlyBlockers()`
calls `listUntimedTasks({ topLevelOnly: true })`: a *done*, *top-level*,
*billable-itself* task whose rolled-up `totalMinutes` is 0. An invoice bills
one line per major task with its subtasks' time rolled into it, so a done
subtask with no time of its own beneath a major task that has time can't
leave anything off the bill and no longer blocks drafting (it used to, which
made a quest with one untracked subtask impossible to invoice); a major task
whose time is all on its subtasks counts as timed; an open major task never
blocks. The default `listUntimedTasks()` (every depth) is unchanged for its
auditing use — it's what the MCP `list_untimed_tasks` returns — but each
result now says `isMajorTask`, so a caller can tell which ones actually
block.

**Voiding releases the work, so void-and-reissue is a real fix
(`schema/016-void-releases-work.sql`).** The app's documented answer to a
mistaken invoice was always "void and reissue, never delete" — but voiding
used to change only the status, so the time and expenses stayed stamped to
the void invoice and a regenerated draft found "nothing to invoice": the fix
dead-ended at the void. `voidInvoice()` now clears `time_entries.invoice_id`
and `expenses.invoice_id` for the invoice, on every quest it covers, in the
same `SAVEPOINT` as the status change, so the work is unbilled again and the
mistake can be corrected where it came from — a quest's rate (a new draft
computes at the rate in force *then*), a task's logged time
(`setUnbilledTime` can now edit the released entries, which it couldn't while
they were billed), the tasks themselves — before generating a new invoice,
which is issued under the next number. This isn't a breach of invariant 1:
what's immutable is the invoice — its lines, totals, frozen snapshot, and its
number, which is never reused; a void invoice keeps all of that, and its
render now carries a **VOID** banner (from the row's `status`, never the
snapshot) so a saved or printed copy can't pass for a live one. What it no
longer has is a *claim on the work*. Only an *issued* invoice can be voided;
paid ones can't (money changed hands — correcting that is an accounting
matter, not an edit). Both `voidInvoice()` and `markPaid()` repeat the
`status = 'issued'` check inside their `UPDATE` and require one row changed,
because the status each read first can be stale: a void landing on an invoice
just marked paid would cancel a paid invoice *and* hand its work out for
billing a second time. `schema/016` applies the same rule to invoices already
void, so the data has one invariant — no void invoice holds time or expenses
— instead of "…unless voided before 016". It can't know *why* an old one was
voided: work that was written off rather than corrected becomes billable
again, as it would under the new void; mark those tasks non-billable to keep
them off future invoices.

**The bug worth knowing about if you touch `computeDraftLines()`:** it
originally billed `topLevelTask.totalMinutes` — the task's all-time rolled
up total. That's correct exactly once. The moment a second invoice gets
drafted for the same quest, `totalMinutes` still includes every minute the
*first* invoice already billed, so the second invoice would double-bill it.
The fix is `tasks.getTaskTree()`'s parallel `uninvoicedMinutes` rollup (see
"The task tree" above) plus a `time_entries.invoice_id` column:
`createDraftInvoice()` marks every consumed time entry and expense with the
new invoice's id in the same `SAVEPOINT` that writes the lines, and
`deleteInvoice()` (draft-only) sets them back to `NULL`, freeing that time
to be billed on a future draft rather than leaving it permanently marked
consumed by a draft that no longer exists. `"createDraftInvoice: doesn't
re-bill time an earlier invoice already covered"` in `test/invoices.test.js`
is the regression test for this specifically — logging more time on a task
that already has an issued invoice, then asserting a second draft bills only
the new time, not the total.

**Flat-fee invoicing is a second billing mode, not a variant invoice type.**
`quests.billing_mode` (`'hourly'` or `'flat'`, `schema/008-quest-billing-mode.sql`)
picks which of two pure line-builders `createDraftInvoice()` calls:
`computeDraftLines()` above for hourly, or `computeFlatDraftLines()` for
flat. A flat invoice never itemizes time — it emits at most one line,
`"<quest name> — project fee"`, for the quest's whole `flat_fee_cents`, with
`minutes`/`rate_cents` both `NULL` on that line (both columns were already
nullable — an expense line already left them `NULL`, so this wasn't a new
shape for `invoice_lines` to support). It skips `listUntimedTasks()`'s
refusal gate entirely: under a flat fee, time isn't what's being billed, so
a done-but-untimed task blocks nothing here the way it does for hourly.

Whether the fee has already been billed is derived, never stored —
`flatFeeConsumed()` counts fee lines for the quest
(`invoice_lines.fee_project_id`, `schema/017-flat-fee-lines.sql`) on invoices
that aren't void, the same "always compute from real rows, never a boolean
flag" rule `unissuedMinutes` follows for time. It used to count flat
*invoices* by `project_id`, which stopped working once an invoice by client
could carry a fee (its `project_id` is only an anchor); 017 backfills the
column on every existing flat invoice's fee line (its one task line), so a
fee billed before the change stays billed. One side effect, a correction:
an expenses-only flat invoice drafted while the fee's own invoice was live
used to keep the fee "billed" after that invoice was voided; it no longer
does, since it never carried the fee. A still-open *draft* counts as
consumed too, so a second draft can't be created to double-bill the same
fee while the first is undecided; deleting that draft frees it back up
automatically, since its lines simply stop existing. **Voiding frees it
too** — deliberately the opposite of what "issued invoices are permanent
records" might suggest: void-and-reissue is this app's documented way to fix a mistaken invoice, so a fee that stayed
unbillable after its only invoice was voided would defeat it. (The time the
fee covered is released as well — see "Voiding releases the work".) When the
fee bills, its line's `taskIdsInSubtree` covers every billable task in the
*entire quest*, not one subtree — the same stamping mechanism hourly lines
use, just scoped wider, so switching a flat quest back to hourly while the
flat invoice stands correctly finds nothing left to bill for time the flat
fee already covered. (Void it, and that time is unbilled again: it bills
hourly like any other.) That stamped time is the one exception to
`insertDraft()`'s "every stamped minute is a billed minute" check: time on a
quest whose fee line is on the invoice is left out of the stamped count
(the fee bills a fee, not minutes), which is also what lets a fee and hourly
lines share an invoice by client while the check still covers the hourly
ones. `listUntimedTasks()` leaves flat-fee quests out altogether — nothing
on one needs time, before invoicing or before closing it out — until the
quest switches to hourly.

`invoices.billing_mode` (`schema/009-invoice-billing-mode.sql`) — not a
third `invoice_lines.kind` value — is what an invoice remembers about which
path built it, independent of whatever the quest's *current* mode is;
`getRenderData()` reads it from the column, never from `snapshot_json`, so
an invoice issued before this migration correctly backfills to `'hourly'`.
It lives on `invoices` rather than `invoice_lines` specifically because
`invoice_lines.kind` has a table-level `CHECK` in its own `CREATE TABLE`
(`schema/004-invoicing.sql`) that SQLite can't `ALTER` without a full table
rebuild — a bad trade for one enum label, versus a brand-new column that
can carry its own fresh column-level `CHECK`.

`invoice.html.js`'s render layer has two table-builders sharing one document
shell — `renderHourlyLineTable()` (Description/Time/Rate/Amount) and
`renderFlatLineTable()` (Description/Amount only) — picked by
`data.billingMode` inside `renderInvoiceHtml()`, rather than a second full
render file: the header/bill-to/tax-footer/print-button chrome would
otherwise have to be kept in sync by hand across two files, a real drift
risk on a client-facing document. The pre-existing row renderer (renamed
`renderHourlyLineRow()`) had to become null-safe as part of this: before
flat-fee invoicing existed, `line.minutes`/`line.rateCents` were only ever
`null` on an expense line, and nothing rendered an expense line through a
cell that touched them unguarded. A flat quest's fee line is `kind: 'task'`
with both `null` — the first time a `'task'` line legitimately has no time
or rate — so the same cells needed an `!= null` check before calling
`formatMinutes`/`formatCents`, both of which still throw on `null` by design
(see `money.js`); the fix belongs at this call site, not in the shared
formatters.

**Business config is loaded fresh on every call; jurisdiction data isn't.**
`loadBusinessConfig()` deletes the file from `require.cache` before
`require()`-ing it, so a user editing their name/address/payment terms while
`turnbase serve` is already running takes effect on the next invoice, not
after a restart. `loadJurisdiction()` has no such cache-busting — tax
jurisdiction files ship inside this repo and don't change at runtime, so
there's nothing to invalidate. Both throw `ValidationError`, not a crash, on
a missing or still-templated (`'REPLACE BEFORE USE'`) config, since
generating an invoice with no business details filled in is bad input, not
a bug.

**The Settings screen (tavern UI) edits business config directly — no more
manual `cp` + hand-editing required, though that still works.**
`readBusinessConfigDraft()` and `saveBusinessConfig()` in `config.js` are a
deliberately separate pair from the strict `loadBusinessConfig()` above:
"nothing configured yet" and "still has placeholder text" are normal,
renderable states for a settings form (that's the screen whose entire job
is fixing them), not failures — `loadBusinessConfig()` staying strict
matters precisely because *invoicing* must never proceed with missing or
placeholder business info, and that has nothing to do with what the
Settings screen itself should be allowed to show. `readBusinessConfigDraft()`
never throws even for a syntax-broken file (reports it via a `loadError`
field instead) — someone could be hand-editing the file in an editor at the
same moment the tavern UI happens to load.

`saveBusinessConfig()` writes the file as `` module.exports =
${JSON.stringify(next, null, 2)} ``, not string-templated field-by-field.
That's what makes it safe against anything a user types into a form field —
a quote, a backslash, text that looks like JS — becoming a JSON string
literal rather than code: `JSON.stringify` can only ever produce inert
data syntax, never something that executes when the file is later
`require()`-d back. It writes to a temp file in the same directory and
`fs.renameSync`s it into place, rather than writing the real path directly,
so a crash mid-write (unlikely, but `turnbase serve` is meant to be
long-running) can never leave a half-written, unloadable config where a
good one used to be. One trade-off worth knowing: saving from the UI
replaces the file's explanatory comments with a short generic header —
fine for a machine-managed config, but if you'd added your own comments by
hand, a UI save will remove them.

`listJurisdictions()` (also new) scans `config/jurisdictions/*.js` and
returns each file's `code`/`displayName` for the Settings screen's dropdown
— the same "adding a jurisdiction is a new data file, no code change"
principle from the paragraph below, now actually reflected in the UI
instead of just in a comment. `config.test.js` covers all three functions
directly, including a round-trip test with deliberately tricky text
(embedded quotes, backslashes, newlines) proving the JSON.stringify
approach survives it exactly — `config.js` had no direct test coverage at
all before this, only indirect happy-path coverage via
`test/fixtures.js`'s `withBusinessConfig`.

**The rendered invoice has two distinct layouts — screen and print —
controlled entirely by `@media print` in `print.css.js`.** On screen, `body`
gets `max-width: 8.5in`, a matching `padding`, a drop shadow, and a neutral
gray `html` background — it reads as a portrait page floating on a
backdrop (the way a PDF viewer or Word/Docs shows a document), not text run
edge-to-edge across whatever width the browser window happens to be. None
of that survives into `@media print`: there, `body`'s margin/max-width/
padding/shadow are all stripped back to zero, because `@page`'s own
0.75in margin (declared once, used both on screen — where the browser
ignores `@page` entirely — and honored for real when printing) is what
actually controls the margin on a printed page or PDF; keeping both active
at once would double the margin under print. `invoice.html.js` also has one
small inline `<script>` now — the only script anywhere in `src/render/` —
wiring a fixed-position "Print / Save as PDF" button to `window.print()`,
hidden under `@media print` so it never appears in the output it produces.
There's no server-side PDF generation and none is planned: `window.print()`
opens the browser's own print dialog, and the person choosing "Save as
PDF" there *is* the download step — consistent with zero npm dependencies,
since a real PDF-generation library would be the first one.

**The invoice render grew three things for client invoices, and one print
workaround that's worth knowing about.** *"Services Rendered for: …"* sits
between the Bill To block and the table and names the covered quests
(`Alpha, Beta`), but only when the render data has a `quests` array —
drafts and newly issued snapshots do; an invoice issued before this existed
has none, and re-renders exactly as it was sent (invariant 1: a render never
changes after issue). A **void** invoice renders with a red *VOID* banner above everything else,
shown from the row's `status` (which `getRenderData()` injects), not from the
snapshot — the snapshot can't know it. *Itemization rows* (`level` 1) render indented and
muted with the rate and amount cells left blank — never passed through
`formatCents`, which throws on a blank by design — and a snapshot line
from before `level` existed is read as 0. *The totals and the payment
instructions are one `.doc-end` block after the table*, not `<tfoot>` rows
plus a separate footer as they were: printing real invoices through
Chromium at every length across a page boundary showed the Total on one
page and the payment instructions alone on the next (or Subtotal and GST
at the foot of one page with Total at the top of the next) for roughly one
length in five, and Chromium ignores `break-after: avoid` between table rows
and row-level `avoid` for a tall row, so nothing done from inside the table
helped. A plain block honours `break-inside: avoid` reliably, so the end of
the invoice is a block that moves to the next page whole if it won't fit —
worst case a last page holding just the totals and payment instructions,
which reads as a deliberate closing page. The print rules (`thead` repeats,
rows don't split, `.doc-end` stays whole) are scoped to `.doc-lines` /
`.doc-end` inside `@media print`, since `print.css.js` is shared with
contracts and the tax worksheet and must lay those out exactly as before.
There are no page numbers for the same reason — the stylesheet is shared.

**Adding a new tax jurisdiction is a new file under `config/jurisdictions/`,
never a change to `invoices.js` itself.** `config/jurisdictions/ca-bc.js` is
the only one that exists — GST and PST both default *off* (`defaultOn:
false`): registration is optional below the small-supplier threshold, and
custom software development services generally aren't PST-taxable in BC to
begin with, so neither should be silently charged by default. That file's
own header comment says the important part plainly: it's general
information for structuring an invoice, not tax advice, and the same
applies to `revenueSummary()` (a rolling 365-day approximation of CRA's
four-consecutive-quarter small-supplier test, deliberately not an exact
quarter-boundary calculation — close enough to watch the threshold approach,
not exact enough to rely on right at the edge). Confirm with an accountant
before relying on either near a real threshold.

**An uploaded invoice (`invoices.createUploadedInvoice()`) is a different
shape from a generated one, not a variant of the same one.** The real
document already exists somewhere outside Turnbase — a client who
insisted on their own template, a one-off billed some other way — so this
just files a copy and logs it. No draft stage (`status='issued'` from the
moment it's created), no `invoice_lines`, no `snapshot_json`: there's
nothing generated here to freeze or preview. `issueInvoice()` and
`getRenderData()` both refuse outright on `source='uploaded'` rather than
silently doing the wrong thing — before those guards existed,
`getRenderData()`'s fall-through branch would have happily built a
mostly-empty, misleadingly Turnbase-generated-looking render for one of
these (zero line items, `number: null`), instead of erroring. The stored
file is served directly instead, through `GET /api/invoices/:id/download`
— same `resolveUploadedInvoiceFilePath()` / `sendFile()` shape Lore's own
download route already established, same `attachment`-only,
`nosniff`-headered reasoning for the same self-XSS concern.

**It never allocates a `number` — `external_number` is its own identifier
instead — which ripples into three places that assumed every non-draft
invoice had one.** `tax.invoiceRegister()`'s `WHERE number IS NOT NULL`
widened to also admit `source = 'uploaded'`, and its `ORDER BY` moved from
`number` to `issue_date` (an uploaded row has none of the former to sort
by, but always has the latter). The tavern UI's invoice list falls back
`externalNumber || number || 'Draft'` for the same reason. And
`deleteInvoice()` gained an explicit `source='uploaded'` branch, allowed at
*any* status: the "only a draft can be deleted" rule two lines below it
exists specifically to protect the generated invoice-number sequence and the
frozen snapshot, and an upload has neither — deleting one, paid or void or
otherwise, can never leave a numbering gap it never had a number to open
in the first place. The stored file itself is left on disk either way,
same as `lore.deleteLore()` never sweeping its own files.

**Tax treatment is the one place this needed a real, considered decision,
not just a mechanical adapter change — see "Tax records" below for both
halves of it.**

## Contracts

`src/core/contracts.js` is the only place that touches `contracts`
directly — same "one core" rule as everywhere else — and follows
`invoices.js`'s shape closely: `createDraftContract()` validates and
inserts, `deleteContract()` is draft-only, `finalizeContract()` freezes a
`snapshot_json` and flips status, `getRenderData()` branches live-vs-frozen
by status exactly like `invoices.getRenderData()`. The one structural
difference: **finalizing is a single conditional `UPDATE`, not a
`BEGIN IMMEDIATE` transaction.** `issueInvoice()` needs that because it's
allocating a number (a sequential one, when counting up) two real processes
could race for;
a contract has no number to allocate, so there's nothing that specifically
needs to be the outermost transaction. If a future revision ever adds
contract numbering, revisit this — right now it would be a correctness bug
to add a number without also adding the same concurrency-safe allocation
`issueInvoice()` already proves out (see "Invoicing" above).

**`createDraftContract()`/`createUploadedContract()` refuse first if
`quest.contractsEnabled` is false** (`schema/013-quest-feature-flags.sql`),
checked before the existing "no client linked" guard for the identical
reasoning invoicing's equivalent gate uses (see "Invoicing" above) — an
uploaded contract is still a contract for the quest, so the guard applies
to both entry points, not just the generated one.

**Rendering goes through a hand-rolled markdown pipeline
(`src/render/markdown.js`), not string-templated HTML, because the source
template (`templates/ca-bc/services-agreement.md`) needs to stay reviewable
by a lawyer** — per the project plan, the services agreement should get a
one-time review before anyone relies on it with a real client, and a
lawyer reads markdown, not JS template literals embedding HTML. The parser
is deliberately narrow: headers, blank-line paragraphs, one level of
numbered lists, `**bold**`, a horizontal rule, and HTML-comment stripping
(for the template's own header note) — nothing else, because nothing else
appears in this one template. Reaching for a general-purpose markdown
library for that surface would be a dependency this project doesn't
otherwise have a reason to add.

**Placeholder substitution happens in two passes, and which pass a
placeholder goes through is a correctness decision, not a style choice.**
`renderContractHtml()` first splices three JS-computed markdown fragments
directly into the template *source*, before parsing: `{{partiesParagraph}}`,
`{{paymentTerms}}`, `{{estimatedHoursNote}}`. These are safe to treat as
trusted markdown because nothing in them is raw user text yet — they're
built from known field names and formatted numbers, and `partiesParagraph`
still contains its own `{{fullName}}`/`{{clientAddress}}`/etc. tokens
rather than real values (see below). Building it this way is also what
lets the client's address clause disappear cleanly when there isn't one on
file, instead of rendering "...of , Attention:..." with a visible gap — a
real bug caught by actually rendering a contract for a client with no
address on record, not by reading the code. *After* the template is parsed
to HTML, `fillPlaceholders()` substitutes every remaining token —
`{{fullName}}`, `{{clientName}}`, `{{scopeDescription}}`, and the tokens
`partiesParagraph` left behind — with real, HTML-escaped values. Getting
this order backwards (substituting raw user text into the markdown source
before parsing) would let a client literally named `# Evil` become a real
heading, or a scope description starting `1. ` become a real list item —
silently restructuring a legal document based on what a client happens to
be named. `test/markdown.test.js` keeps this as a permanent, explicit
regression test, not just an implicit property of the code.

**Section 3 (Expenses) splits into an always-present general clause and a
conditional itemized schedule, on purpose.** `{{expenseSchedule}}` follows
the exact same two-pass rule as `{{scopeDescription}}` above — each
expense's own description gets a placeholder token (`{{contractExpense0}}`,
`{{contractExpense1}}`, ...) resolved only *after* parsing — but unlike
`{{estimatedHoursNote}}`, it's the *only* conditional part of the section:
`buildExpenseScheduleMarkdown()` returns `''` (and the itemized list
disappears) when the contract has no `contract_expenses` rows, but the
reimbursement-scope, direct-pay-option, and overhead-exclusion paragraphs
around it are static template text, present on every contract regardless.
That split was a deliberate correction, not the original design: the first
version made the *whole* section conditional on `expenses.length`, so a
contract with nothing itemized at drafting time said nothing about
expenses at all — silent on whether the Contractor could ever bill one
that came up later. The general clause's own scope is deliberately broad
("including but not limited to...") and doesn't condition reimbursement on
the Client's prior written agreement to each specific expense, protecting
the Contractor's side of that; the overhead-exclusion paragraph
immediately after it protects the Client's side, by naming what's
explicitly *not* billable (the Contractor's own tools, office, insurance —
ordinary cost of doing business already priced into the fee or rate, never
a separate line item).

**`estimatedHours` is one of two deliberate exceptions, anywhere in this
codebase, to "Claude never assigns a time value" — and it's worth being
precise about which kind of exception it is, since the other one
(`set_task_time` — see "The MCP server" above) is safe for a completely
different reason.** `estimatedHours` is safe *by construction*:
`generate_contract`'s argument writes only to `contracts.estimated_hours`,
a column nothing else in the schema reads — `time_entries`,
`invoice_lines`, and `revenueSummary()` never join against it, sum it, or
reference it in any way. Structurally, there is no path from this field to
a bill, so the exception can't accidentally widen later without someone
deliberately adding a new code path to do it. `set_task_time`, by contrast,
is safe *by policy* — it's a direct, unrestricted write to real unbilled
time, by design (that's the whole point of the tool), gated only by an
instruction (`commands/tasks.md`) that the value must come from the user,
never be invented. Don't conflate the two: `estimatedHours` can never reach
an invoice no matter what Claude is told; `set_task_time` can, and does so
correctly, which is exactly why the "don't invent a number" instruction
matters for it in a way it never needed to for `estimatedHours`.
`test/mcp.test.js`'s guardrail test asserts both exceptions' presence
positively, unlike every real time-writing shape elsewhere, which it still
asserts the *absence* of.

**An uploaded contract lives in its own table, `uploaded_contracts`
(`schema/012-uploaded-contracts.sql`) — not a `source` column on
`contracts`, unlike how an uploaded invoice stays inside `invoices`
(see "Invoicing" above).** The difference is structural, not a style
choice: `contracts` has three constraints an uploaded document can't
satisfy, and none of them are relaxable via `ALTER TABLE` — `kind` is
`NOT NULL` with a `CHECK`, `scope_description` is `NOT NULL`, and a
table-level `CHECK` enforces the flat/hourly mutual exclusivity across
`value_cents`/`rate_cents`/`max_hours`. A real, signed agreement that
already exists outside Turnbase satisfies none of those, so it gets a
table with exactly the columns it needs instead — `title`,
`effective_date`, and the same `file_path`/`file_mime_type`/
`original_filename` shape Lore and uploaded invoices already use
(`src/core/documents.js`, rooted at `paths.outDir`).

`contracts.listContracts()` unions both tables into the one array every
caller already expects, rather than adding a second query path to the web
route, the quest-detail route, or anywhere else. `mapUploadedContractRow()`
gives each row `source: 'uploaded'` and a **synthetic** `status: 'uploaded'`
— nothing in `uploaded_contracts` actually has a status column, but
minting one this way means the tavern UI's existing status-keyed
action-button lookup handles the shape with one added table entry, not a
parallel code path. The union is re-sorted by `createdAt` in JS after both
queries return, rather than a SQL `UNION` with `ORDER BY id` — the two
tables have independent `id` sequences, so "highest id first" wouldn't mean
anything consistent once rows from both are mixed together. That
independence is also why deleting one needed its own route
(`DELETE /api/contracts/uploaded/:id`, not a reuse of
`DELETE /api/contracts/:id`): the same numeric id could otherwise belong to
an unrelated real contract in the other table. There's no Finalize action
and no such tool either — an upload is already a permanent record the
moment it exists, so unlike a draft there's nothing left to finalize;
**Delete** is the only action offered, allowed unconditionally, the same
"no numbering or snapshot to protect" reasoning `deleteInvoice()`'s
uploaded-invoice branch already uses.

**Deleting a quest or a client checks for contracts, independently of the
existing invoice check — and, since Chunk 17, for uploaded contracts too.**
`quests.deleteQuest()` and `clients.deleteClient()` each run three separate
`COUNT(*)` guards — `invoices`, `contracts`, `uploaded_contracts` — rather
than one combined query, so the error message can name which kind of record
is actually in the way. The third guard exists for the same reason the
first two do, just discovered later: `uploaded_contracts` is a genuinely
separate table (above), not a status on `contracts`, so a quest or client
whose only paper trail was an uploaded contract was — until this guard
landed — silently deletable, the exact gap
a missing `invoices`/`contracts` guard would leave. Same underlying reason
for all three: none of the three tables cascade on delete, because a
financial or legal record must outlive an attempt to delete the quest or
client it was written for.

## Archiving

`quests.archiveQuest()`/`unarchiveQuest()` (`schema/001-initial.sql`'s
`projects.status`/`archived_at` columns, unused from Phase 1 until this
feature) move a quest off the bounty board without touching anything it
owns — tasks, time, invoices, contracts all stay exactly as they were.
Both are plain, unconditional updates: unlike `deleteQuest()`, archiving
runs none of the invoice/contract/uploaded-contract guards described above,
on purpose — those guards exist specifically so archiving stays available
as the fallback when permanent deletion is blocked, and a quest with a
real invoice or contract is exactly the case where you'd reach for it.

Permanent deletion reached the web UI in the same feature —
`DELETE /api/quests/:slug` was previously reachable only from MCP's
`delete_quest`. The Archive tab's "Delete Permanently" button is where it
lives (not the bounty board itself, and not the quest's own header): a
plain `confirm()`, same friction level as Lore's/a task's delete, not
MCP's exact-title-match gate, since this is a human deleting their own
data directly rather than Claude acting on their behalf. Its confirm text
states the invoice/contract guard up front (rather than letting a user
discover it only after a 400) — the case most likely to read as a bug
otherwise, since the button appears right next to a quest sitting
harmlessly in the archive with no visible sign that deletion will refuse.

**`listQuests()` excludes archived quests by default — a behavior change
for every existing caller, not an opt-in.** Before this feature, a
status-less call returned every quest regardless of status; a quest that's
archived now has to be asked for explicitly (`status: 'archived'`, sorted
`archived_at DESC` — an archive tab's natural "most recently put away
first" order, not `created_at`'s "oldest first") or opted back in wholesale
(`includeArchived: true`). Every existing caller — the bounty board, MCP's
`list_quests`, the create/detail/link-client routes that return a summary
via `getQuestSummary()` — gets the new default automatically, since none of
them pass `includeArchived`. `tasks.listActionableTasks()` needed no
matching code change at all: it already scoped to `WHERE status = 'active'`
projects before archiving existed, so an archived quest's tasks disappear
from What's Next as a consequence of that pre-existing filter, not a new
one — `test/quests.test.js` asserts this as its own regression case rather
than trusting the inference.

**MCP's `archive_quest`/`unarchive_quest` are both deliberately ungated —
filed alongside `reopen_task`, not `delete_quest`/`delete_task`'s
exact-name-confirmation gate.** The gate exists specifically for actions
that are both destructive *and* irreversible; archiving is neither —
nothing is destroyed, and it ships its own inverse in the same feature, so
demanding a confirmation string here would be guardrail theatre with no
real action behind it. `mcp/tools.js`'s header comment says so explicitly,
and `test/mcp.test.js` asserts neither tool's schema has a `confirm`
property, the same "assert the absence" style as the hours/minutes
guardrail checks above.

## Tax records

`src/core/tax.js` — one export, `getWorksheetData(db, { year })` — is
structurally different from every other core module discussed so far, and
deliberately so.

**There is no `draft`/`final` here, no snapshot, nothing to freeze.**
Invoices and contracts are both built around the same shape: something
mutable that gets frozen permanent at a specific moment (issue, finalize).
A T2125 worksheet has no equivalent moment — the plan's own wording calls it
"a bookkeeping summary, not a filed return," and a summary that always
reflects current data is more useful for that purpose than one frozen at
some arbitrary earlier point. So `getWorksheetData()` only ever reads
`invoices`/`expenses` and recomputes everything from scratch on every call;
there's no `tax_worksheets` table, and nothing about a past call is ever
stored. Requesting the same year twice after logging one more expense just
shows the new total — there's no separate "regenerate" step, because
there's nothing to regenerate from.

**Every figure is cash-basis, bucketed by `paid_date`, not `issue_date`.**
`paidInvoiceTotals()` only counts invoices with `status = 'paid'` and a
`paid_date` inside the requested year's window — an invoice issued in
December and paid the following January belongs to the year it was
actually paid, matching the plan's literal wording ("gross revenue from
paid invoices") and the simpler, more common choice for an unincorporated
contractor's T1. It sums `subtotal_cents`, not `total_cents`: GST/PST
collected isn't the contractor's own income, it's money held for the CRA,
so it's reported separately (`gstCollectedCents`/`pstCollectedCents`) rather
than folded into revenue.

**`paidInvoiceTotals()` additionally excludes `source = 'uploaded'` —
the one binding decision this feature needed, made deliberately opposite
to how `invoices.revenueSummary()` treats the same rows.** Turnbase didn't
compute an uploaded invoice's own numbers; folding them into the automatic
T2125 gross-revenue figure would silently present someone else's
arithmetic as this app's own aggregation. `externalInvoiceTotals()` — new,
same cash-basis `paid_date` window — counts and totals them separately
instead, surfaced as `externalInvoices` and rendered as a flagged summary
row (`worksheet.html.js`, reusing the exact `.doc-flag` treatment
uncategorized expenses already get below): visible, never silently
dropped, but never blindly trusted into a real total either. The register
(`invoiceRegister()`) still lists uploaded invoices alongside generated
ones, each flagged "(uploaded)" — this is a place to *see* them, distinct
from the totals above being a place to automatically *trust* them.
`revenueSummary()` in `invoices.js` (the small-supplier threshold check)
runs the opposite way, with no `source` filter at all, and that's not an
inconsistency: undercounting a T2125 total is fixed by flagging it for
manual entry, exactly what this paragraph just described; undercounting a
*registration threshold* would silently tell the user they're safely
under it when their true revenue — real external income included — might
already be over. Same kind of number, opposite failure direction, so
deliberately opposite treatment.

**Expenses count toward the total regardless of `billable`/`taxable`.**
Those two columns describe an invoicing question — was this re-billed to a
client, does GST apply to that re-billing — completely orthogonal to
whether it was a real cost of running the business. A non-billable expense
the contractor absorbed personally is exactly as deductible as one that got
invoiced back to a client, so `expensesByCategory()` sums every expense in
the window with no filter on either flag.

**Every known category is always present in the output, even at zero — and
`uncategorized` is a separate bucket from the `other` category, on
purpose.** `expensesByCategory()` maps over all 20 keys in
`config/t2125-categories.js` unconditionally, merging in real totals where
they exist and `{ totalCents: 0, count: 0 }` where they don't, rather than
only including categories something was actually logged against — a
category that never comes up shouldn't just be silently absent from the
report; the worksheet render (below) dims zero-count rows visually instead
of omitting them. `uncategorized` (no `tax_category` set) is kept
structurally separate from `other` (an explicit category meaning "the user
looked at this and decided it belongs in T2125's 'Other expenses' line"):
folding an unreviewed expense into `other` automatically would be Turnbase
making a categorization decision on the user's behalf; the worksheet
instead flags it for review and leaves the decision to the user (or their
accountant).

**`config/t2125-categories.js`'s line numbers are a best-effort reference,
not a guarantee.** The file's own header comment and the worksheet's
on-page disclaimer (shown always, unconditionally — see below) both say so
directly: confirm both the figures and the CRA line numbers against the
real current-year Form T2125 before filing anything. This is bookkeeping
software, not a tax preparer.

**`tax_category` is the one column on `expenses` that stays editable after
the expense has been invoiced.** `expenses.updateExpense()` splits its patch
into two groups: `description`/`amountCents`/`incurredOn`/`billable`/
`taxable` all lock the moment `invoice_id` is set (same reasoning as every
other frozen-once-billed field in this codebase — a record has to stay
explainable by what an already-issued invoice's line items said it was),
but `taxCategory` has no such gate. It's pure bookkeeping metadata for the
*owner's* own tax worksheet, unrelated to what was actually billed to a
client, so recategorizing it later — routinely, at tax time, well after the
invoice went out — is not just safe but expected. `VALID_TAX_CATEGORIES`
(the 20 keys, derived once from `config/t2125-categories.js`) is exported
from `expenses.js` and reused everywhere else JS needs the list — the MCP
schema's `enum`, the tavern UI's dropdowns via `listTaxCategories()`.
`schema/006-tax-category.sql`'s own `CHECK` constraint necessarily spells
out the same 20 keys again in raw SQL (a schema file can't `require()` a JS
module), but that's the only second copy — nothing in JS hardcodes its own.

**Rendering (`src/render/worksheet.html.js`) is built as plain HTML, not
through the markdown pipeline `contract.html.js` uses.** A structured
accounting report — a summary `<dl>`, two data tables — has no need to stay
reviewable by a lawyer as prose the way a services agreement does; markdown
would just be a detour back to the same HTML this module writes directly.
It shares `print.css.js` with the other two renderers (same portrait-page
layout, same "Print / Save as PDF" button, same strict no-RPG-theme
boundary), plus a few classes of its own: `.doc-disclaimer` (visually
identical to `.doc-draft-banner` but a separate class, since this one is
never conditional on status — the worksheet always shows it, unlike a
draft invoice's banner, which disappears once issued) and `.doc-flag`
(amber, not alarm-red, for the uncategorized-expenses row — nothing is
*wrong*, just unresolved, the same distinction `tb-notice` draws in the
tavern UI). One real bug from building this: the first version never
surfaced a category's own reference note (e.g. meals & entertainment's 50%
CRA limit) anywhere in the rendered document, even though the note was
present in the data the whole time — found by actually rendering a
worksheet with a meals expense logged and reading the output, not by
reading the code. `renderCategoryNotes()` fixed it, shown only for
categories with `count > 0` (a note about an empty category has nothing to
qualify).

**`getWorksheetData()`'s figures are paired with `Formatted` display
strings, the same convention every other JSON-serving core module already
follows** (`quests.getQuestSummary()`'s `totalMinutesFormatted`,
`expenses.mapExpenseRow()`'s `amountCentsFormatted`, and so on) — added
specifically so the tavern UI's Tax Worksheet view (below) has something to
render directly, rather than reimplementing `formatCents()`'s rounding and
locale handling in `app.js`, which otherwise has no currency-math code of
its own at all. `worksheet.html.js` doesn't consume these fields — it
already imports `formatCents()` directly and formats inline, predating this
addition — so both exist side by side rather than one being migrated to the
other for no functional gain.

**The web routes**: `GET /api/tax/worksheet?year=` (JSON) and `GET
/api/tax/worksheet/render?year=` (HTML, same `{ status, html }` shape
`invoices`/`contracts` rendering uses) both call `getWorksheetData()`
directly and take no write path at all — there's nothing to issue or
finalize. `GET /api/settings/tax-categories` is a new sibling of the
existing `GET /api/settings/jurisdictions`: same purpose (reference data
for a form dropdown), same shape, just sourced from
`expenses.listTaxCategories()` instead of scanning `config/jurisdictions/`.
`PATCH /api/expenses/:id` (also new) is `updateExpense()`'s only route —
the tavern UI's inline per-row category `<select>` and the Log Expense
dialog's category field both go through it (the latter only for changing
an *existing* expense; creating one with a category set already goes
through the existing `POST .../expenses` route, which now also accepts
`taxCategory`).

**MCP**: `generate_tax_worksheet` is discussed in "The MCP server" above —
it's the one tool with no guardrail reasoning attached, being pure read-only
aggregation. `log_expense` separately gained an optional `taxCategory`
argument, `enum`-constrained to `expensesCore.VALID_TAX_CATEGORIES` (the
same exported list `updateExpense()` and the tavern UI's dropdowns use) —
letting Claude categorize an expense at the moment it logs one is safe by
the same construction argument as `generate_contract`'s `estimatedHours` —
there's no path from a tax category to a bill, a time entry, or revenue; it
only ever feeds `getWorksheetData()`'s aggregation.

**The tavern UI's Tax Worksheet view (`#/tax`, optionally `#/tax/<year>`)**
follows the same "always re-fetch, nothing cached" rule as every other
view — `renderTaxView()` fetches fresh from `GET /api/tax/worksheet` on
every visit, with prev/next-year links that just change the hash. A
malformed or missing year segment (`#/tax`, `#/tax/not-a-year`) resolves
client-side to the current year rather than surfacing a routing error for
what's really just a bookmark someone typo'd — `currentRoute()` treats a
non-integer year segment the same as no segment at all. **View / Print**
opens `/api/tax/worksheet/render` in a new tab, the identical pattern
invoice/contract rows already use. Each expense row (in the quest view, not
the tax view itself) grew an inline category `<select>` with no gate on
invoiced-or-not — unlike the row's Delete button, which disappears once an
expense is invoiced — because re-categorizing is always safe, per the
`updateExpense()` behavior above; changing it fires the dedicated `change`
listener described in "The tavern UI" above and just re-renders, the same
"every mutation just calls `render()` again" rule every other action in
this file follows.

## Testing

`node --test test/`, all in-memory (`:memory:` SQLite, opened fresh per
test via `test/fixtures.js`) — nothing touches real data, and no fixture
contains anything real, which matters once this repo is public.

`test/api.test.js` starts the real `http.Server` (`createServer(db)`) on an
ephemeral port rather than calling `handleApi()` directly, specifically to
exercise `server.js`'s own guards, not just the routing in `api.js`. One
non-obvious thing that test file documents in a comment: `fetch()` (and
anything else using the WHATWG URL parser) normalizes `..` out of a path
*before the request ever leaves the process* — confirmed empirically while
writing the path-traversal test, which is why that test uses a raw
`http.request()` with an unnormalized `path` instead. A `fetch()`-based
version of that test would have silently passed for the wrong reason (a
plain 404 for a nonexistent file, never touching the traversal guard at
all).

`test/mcp.test.js` does the same thing one layer up: it spawns the real
`mcp/server.js` process and drives it over actual stdio JSON-RPC, rather
than calling into `mcp/tools.js` directly — which is exactly how it caught
the `completeTask` savepoint bug above; a direct-call test would have missed
it entirely, since the bug only exists when a real second process actually
holds a transaction open across a nested call. Its profile-following tests
spawn *without* `TURNBASE_DATA_DIR` (the one test file that deliberately
doesn't use that escape hatch) so the server takes the real
`resolveActiveProfileForMcp()` path, with `XDG_DATA_HOME` pointed at a temp
directory instead — proving a profile switch made mid-process (flipping the
registry directly, the same effect a browser login has) is picked up on the
very next `tools/call` without a restart.

`test/profiles.test.js` covers `src/core/profiles.js` directly — filesystem
only, no HTTP or MCP involved — including a real bug the tests caught before
it shipped: `Buffer.from(hash, 'hex')` doesn't throw on invalid hex, it
silently truncates, so a corrupted stored hash without an explicit
decoded-length check would have `timingSafeEqual`-matched a same-length-zero
derived key against any password at all. `test/auth.test.js` mirrors
`test/api.test.js`'s shape — the real `http.Server`, not just the router —
to exercise the actual cookie/session mechanics: a session minted for one
profile is rejected once the server switches to another, but logging in
again as the *same* already-active profile doesn't evict an existing session
on it (two tabs, two devices). `createServer()`'s `{db, auth}` signature
means `test/api.test.js`'s own `startTestServer()` needed exactly one line
changed (`createServer({db})`, no `auth`) to keep every one of its existing
tests passing unmodified — that's not a workaround, it's the same
"no auth configured" shape the app itself supports.

`test/sessions.test.js` builds synthetic `~/.claude/projects/`-shaped
fixtures in a temp directory (never anyone's real transcripts) to test
`findProjectSessions()`'s `cwd`-matching — deliberately using an unrelated,
made-up folder name for the fixture's project directory, so the tests can't
accidentally pass by depending on the same directory-naming assumption the
function itself refuses to make.

`test/multipart.test.js` builds real multipart bodies with Node's own
`fetch`/`FormData` against a throwaway server (same reasoning as above:
testing against what a real client actually sends, not this project's own
assumption of the format) and round-trips random binary content byte-for-
byte. `test/lore.test.js` and the Lore cases added to `test/api.test.js` /
`test/mcp.test.js` point `TURNBASE_DATA_DIR` at a fresh temp directory for
the duration of any test that touches file storage — `addLore()` resolves
`paths.loreDir` independently of which database handle it's writing rows
to, so an in-memory test database alone isn't enough to keep a test from
writing real files under the real XDG path.

`test/clients.test.js`, `test/expenses.test.js`, and `test/invoices.test.js`
cover the invoicing core directly — deletion guards, tax math across every
GST/PST on/off combination, the double-billing regression described above,
numbering across a year boundary, and immutability. All three (plus the
invoicing cases added to `test/api.test.js` and `test/mcp.test.js`) need a
valid business config to exist wherever `TURNBASE_DATA_DIR` points, since
`loadBusinessConfig()` resolves that path independently of the test
database — the same shape of requirement Lore's file storage has, solved
the same way: `test/fixtures.js`'s `withBusinessConfig(fn)` wraps a test in
a temp data dir with a valid config file, cleaned up afterwards regardless
of pass or fail. `withTempDataDir(fn)` is the same wrapper minus the
pre-written config, for tests (the Settings API route, `config.test.js`'s
own coverage) that specifically need "nothing configured yet" to be a real,
reachable state rather than something `withBusinessConfig` forecloses.

`test/config.test.js` covers `config.js` directly with an explicit
`configPath` per test rather than the env-var indirection above — every
function in that module already accepts the path as a parameter (that's
the seam `withBusinessConfig`/`withTempDataDir` exist to point at the
*default* resolution of), so a plain temp file is simpler here than
routing through `TURNBASE_DATA_DIR`. Includes a round-trip test with
deliberately adversarial text (embedded quotes, backslashes, newlines)
through `saveBusinessConfig()` and back through `loadBusinessConfig()`,
proving the JSON.stringify-based serialization survives it exactly — see
"Invoicing" above for why that approach is safe by construction rather than
merely tested-and-hoped.

The invoicing work added three things to this picture.
`test/invoice-numbering.test.js` runs migration 014 against a database built
the old way (a legacy invoice keeps its number, the counter starts fresh),
and ends with two real child processes issuing invoices into one on-disk
database, asserting the numbers come out distinct and contiguous — the
allocation's whole job is to survive that race, and until then it had only
been checked by hand. `test/client-invoices.test.js` opens *two connections
on one file* to reproduce the double-billing race (one connection drafts
between the other's read and its write), runs migration 015 against a
database built the old way to prove every existing invoice gets its
`invoice_projects` row with nothing it billed lost, and its layered defenses
were mutation-checked. The same file runs migration 017 against an old-style
database (each flat invoice's fee line is marked, nothing else is) and
covers flat fees on an invoice by client: fees with no time at all, a fee
alongside hourly lines with the stamp backstop still firing, a fee billed
once across both kinds of invoice, and void freeing it.
`test/void-invoices.test.js` covers voiding: the work is released and
re-billable under a new number, the wrong-rate-on-a-client-invoice scenario
end to end, logged time becoming correctable after a void, paid invoices
refusing, the all-or-nothing rollback, both stale-status races (a void racing
a mark-paid, and the reverse — simulated by writing just before the savepoint
opens, since a write made inside it would be rolled back with it), the VOID
banner, and migration 016 against a database built the old way; each guard was
mutation-checked. The MCP tests drive `delete_draft_invoice` in-process
(`TOOLS` from `mcp/tools.js`, an in-memory database), because the only way to
put an invoice into the issued, paid, void, or uploaded state it must refuse
is the core calls the tavern UI makes — the MCP server can't. **What isn't in
the suite:** the header layout, the Invoices page and dialogs, and multi-page
printing were checked by hand in headless Chromium (driven over the DevTools
protocol, with `pdftotext`/`pdftoppm` reading the printed PDFs, against a
server using throwaway data directories), which found and fixed two real
layout problems. That harness needs a browser and poppler, so it stayed out
of a suite whose point is being hermetic and dependency-free.

`test/markdown.test.js` tests `src/render/markdown.js` directly — one test
per block type, plus a test named for what it actually guards against
("security-shaped: substituting user text after parsing means it can never
restructure the document") that renders a placeholder value containing a
literal `# Evil` heading and a `1. Fake item` list line, then asserts
neither `<h1>` nor `<li>` appears anywhere in the output. `test/contracts.test.js`
mirrors `test/invoices.test.js`'s shape — payment-field validation for both
`kind`s, draft-only deletion, and the same immutability proof (rename the
client and the quest after finalizing, assert the render is unaffected).
The `test/api.test.js` contracts integration test separately asserts that
a client with no address on file renders the parties paragraph cleanly
(no `{{` left unresolved, no visible empty clause) — the exact bug the
two-pass substitution design above was caught fixing, kept as a permanent
regression check rather than trusted to stay fixed.

`test/tax.test.js` covers `getWorksheetData()` directly: every category
present at zero for an empty year (not just absent), a three-invoice proof
that gross revenue buckets by `paid_date` across a year boundary rather than
`issue_date`, GST/PST collected on that same cash-basis window, expenses
grouping by category with a separate uncategorized bucket, the
`incurred_on`-missing-falls-back-to-`created_at` behavior, and a bad-year
rejection. The `test/api.test.js` tax integration test builds a more
realistic scenario end-to-end — a task's logged time plus a re-billed
expense on one paid invoice — and asserts the worksheet's revenue figure
correctly includes the expense reimbursement (revenue up, expense down, net
effect zero for that portion — the correct treatment for a pass-through
cost, not a bug in either direction); it also proves `PATCH
/api/expenses/:id` can recategorize an already-invoiced expense while an
amount edit on the same expense is still refused. `test/mcp.test.js` adds
the mirror image at the MCP layer: `log_expense` accepts and validates
`taxCategory`, and `generate_tax_worksheet`'s result never contains a
`business` key, a live check that the handler's destructuring actually
strips it rather than trusting the code by inspection.

## Deliberately not built yet

A few things from the full data model / plan are intentionally absent so
far, not overlooked:

- **Per-task rate overrides, in the web UI or MCP.** `invoices.js`'s
  `computeDraftLines()`/`createDraftInvoice()` both accept a
  `rateOverridesByTaskId` map — a specific top-level task can be billed at a
  rate other than the quest's default — and it's exercised in
  `test/invoices.test.js`. Nothing in `src/web/api.js`'s invoice route or
  `generate_invoice`'s MCP schema passes one through yet, so the capability
  exists in core with no way to reach it from either adapter today. A UI for
  it (per-line rate fields on the draft preview) is plan-adjacent, not
  plan-required, so it stayed out until something actually needs it.
- **Editing a draft contract, and tracking whether it's actually been
  signed.** A draft's terms are fixed at creation — there's no `PATCH`
  route or MCP tool to change `kind`/`value`/`rate`/`maxHours`/
  `scopeDescription` after the fact; the way to change a draft is delete it
  and generate another, which costs nothing since nothing about a draft is
  final. And once finalized, `contracts` has no column for "the client
  actually countersigned this" — the signature lines in the rendered
  document are for printing and signing by hand, outside the app, the same
  way `paymentInstructions` on an invoice assumes payment happens outside
  the app too. A real e-signature integration is a meaningfully different,
  heavier feature than anything the brief asked for, not a small gap in
  this one.
- **Orphaned files on disk, and text extraction from them — true of Lore
  from Phase 3, and now of uploaded invoices/contracts too.** Deleting a
  lore row, an uploaded invoice, or an uploaded contract never deletes its
  underlying file (see "Lore", "Invoicing", and "Contracts" above); nothing
  sweeps a file that ends up with zero referencing rows either, for any of
  the three. Search only ever covers Lore's title/note metadata, never a
  file's actual contents — no PDF/DOCX text extraction, which would need a
  dependency this project doesn't otherwise have a reason to add.
- **A `reopen` endpoint exists even though Phase 1's original endpoint list
  didn't spell it out.** The same plan document requires "complete and
  reopen" as core functionality and specifically calls out testing
  "reopen clears completion" — so `POST /api/tasks/:id/reopen` fills a gap in
  the endpoint list rather than adding scope beyond it.
- **No "void without releasing" (write-off), no un-void, and no link from a
  void invoice to its replacement.** Voiding always releases the work (see
  "Invoicing"), so writing time off means voiding *and* marking its tasks
  non-billable. A void invoice stays void — there is no reopening it as a
  draft under its old number, on purpose: a number that has been issued may
  already be on a client's copy, and two different documents under one number
  is worse than a spent number. Nothing records *when* or *why* an invoice was
  voided, or which invoice replaced it; the books show a void invoice and a
  later one for the same work, and that's all.
- **Persisted sessions.** `src/web/auth.js`'s session store is a plain
  in-memory `Map`, so every logged-in session is lost on a server restart —
  a deliberate simplification (see "Profiles" above), not a gap in the
  session-cookie mechanism itself. Worth a real session table if a restart
  losing everyone's login ever becomes an actual annoyance rather than a
  once-in-a-while inconvenience.
- **Simultaneous multi-profile serving from one process.** One
  `turnbase serve` process operates on exactly one active profile at a time
  (see "Profiles" above); a login that switches profiles invalidates every
  other session on the same process, including a different browser tab
  logged into a different profile. Running two profiles genuinely
  simultaneously means two `turnbase serve` processes on two ports today —
  there's no multiplexing-by-request-origin the way a real multi-tenant
  service would do it, since this was never meant to be one.
- **No audit trail for *why* a feature flag changed, and no bulk toggle
  across quests.** `setQuestFeatures()` overwrites `invoiceable`/
  `contractsEnabled`/`expensesEnabled` with no history of who flipped which
  flag when or what it used to be — same "no audit trail" gap this app
  already accepts for billing-mode changes (see "Data model" above), not a
  new inconsistency. And there's no endpoint or MCP tool to toggle a flag
  across every quest at once; each quest's flags are set one quest at a
  time, on purpose — a mistaken bulk edit would be a much worse failure
  mode than a slower correct one. Also deliberate: `create_quest`'s MCP
  schema still doesn't expose any of the three flags (see "The MCP server"
  above) — a Claude-created quest always comes out fully enabled, so this
  is a gap to preserve, not one to eventually close.
- **No page numbers on a multi-page invoice, and no way to edit a draft
  invoice.** `print.css.js` is shared with contracts and the tax worksheet, so
  a page-number footer would have to be added to all three; a long invoice
  repeats its column headings and keeps its totals together, which was the
  part that mattered. A draft invoice's lines are fixed at creation — delete it
  and draft again, which costs nothing, the same as a draft contract.
- **`deleteTask` / the MCP `delete_task` cascade-delete a task's
  `time_entries` — including ones already stamped onto an issued invoice.**
  `time_entries.task_id` is `ON DELETE CASCADE`, so deleting a task whose
  time was billed removes the stamped rows and with them the billing trail,
  even though the invoice's own lines and snapshot are untouched. Verified
  directly. Not new with invoicing by client, and not fixed by it; a guard
  that refuses to delete a task with any stamped time is the likely fix, and
  `delete_task`'s exact-title confirmation is the only thing standing between
  Claude and it today.
- **No MCP tool for the invoice-number convention, and no per-invoice number
  override.** Both on purpose (see "The MCP server" above): the convention is
  the same kind of rarely-changed personal setting as the business config, and
  a number is only ever allocated by `issueInvoice()`, never chosen.
