# Turnbase

An RPG-styled project tracker for freelancers who don't want to lose track of
the side quests while pushing the main story forward.

Quests (projects), tasks and subtasks, urgency, due dates and logged time
live on a bounty board with a cozy fireside-tavern feel. The documents
Turnbase generates from that data — invoices, contracts, and a T2125 tax
worksheet — stay strictly professional; the theme is for you, not for your
clients. See
[HOW-IT-WORKS.md](HOW-IT-WORKS.md) for the architecture, and
[project-plan.md](project-plan.md) for the full multi-phase plan this is
being built against.

**Status: the original six-phase plan, plus a second round of fixes and
features from actually using it.** Quests, tasks, time, the tavern UI, an
MCP server so Claude Code can work the same board via `/tasks`, Lore
(research docs, links and notes, with full-text search), invoicing —
clients, expenses, draft invoices generated from logged time (**hourly**
or **flat-fee**, for one quest or for a whole client at once), numbered
issuing in whichever convention you pick, and a strictly professional
print-ready HTML render — contracts: a BC independent-contractor services
agreement (with its own itemized, reimbursable expenses), drafted for a
quest and a client, immutable once finalized — and a T2125 tax worksheet,
built fresh from existing invoices/expenses on every request rather than
stored, with a category assignable per expense. On top of that: **archiving**
a quest instead of only ever deleting or keeping it forever, a **billable**
flag per task, **uploading** an invoice or contract created outside Turnbase
entirely, so it still shows up where it needs to, and **profiles** — named,
password-protected datasets (a test one to keep developing against, a real
one for actual client work), so switching between them is a login, not a
file-system operation.

## Requirements

- **Node 22.5 or newer** (built-in `node:sqlite` needs it; on Node 22.x you
  may also need `--experimental-sqlite` — Turnbase will tell you clearly if
  so, rather than fail with a confusing error). Node 24+ needs no flag.
- Nothing else. No `npm install`, no build step, no database server.

## Setup

```sh
node bin/turnbase.js profile create <name>
node bin/turnbase.js serve
```

Then open <http://127.0.0.1:7777> and log in as the profile you just
created. `serve` accepts `--port N` to use a different port. See
**Profiles** below for what a profile is and why there's a login screen at
all; `node bin/turnbase.js init` is still there if you want the data
directory set up (and the business-config hint printed) without opening a
browser first — it operates on whichever profile is currently active.

## Where your data lives

Nothing under this checkout is ever your data — that's deliberate, since this
repo is meant to be safe to publish. Everything Turnbase stores lives outside
it, following the XDG Base Directory spec, one folder per profile:

| What | Where (default) |
| --- | --- |
| Profile registry | `~/.local/share/turnbase/profiles.json` |
| Database | `~/.local/share/turnbase/profiles/<name>/turnbase.db` |
| Lore files | `~/.local/share/turnbase/profiles/<name>/lore/<quest-slug>/` |
| Uploaded documents | `~/.local/share/turnbase/profiles/<name>/out/` |
| Business config | `~/.local/share/turnbase/profiles/<name>/business.config.js` |

`XDG_DATA_HOME` is respected if you have it set (the profile registry and
every profile folder move under it). `TURNBASE_DATA_DIR`, if set, bypasses
profiles entirely — everything above collapses into that one folder instead,
with no login screen and no `profiles/<name>/` nesting; this is what every
test in this repo uses to stay isolated. See `src/core/paths.js`.

`turnbase init` creates the active profile's directories, but never a
business config file — that one's not auto-created, since it holds your real
name/address and shouldn't spring into existence with placeholder text you
might forget to fill in. Easiest way to set it up: log in, click
**Settings** in the header, and fill in the form — the board also shows a
banner linking straight there until it's done. Prefer editing a file by hand
instead? That still works:

```sh
cp config/business.config.example.js ~/.local/share/turnbase/profiles/<name>/business.config.js
```

(`turnbase init` prints the exact path for your active profile and reminds
you if the file isn't there yet.) Either way works interchangeably, even on
the same file — the Settings screen's next save just overwrites whatever was
there, comments and all. A *generated* invoice or contract is rendered as
HTML on request, never saved to `out/` — "Print to PDF" from the browser's
print dialog is the save-as-PDF step, which is why `src/render/print.css.js`
has real `@page` rules. `out/` holds *uploaded* documents instead — an
invoice or contract created and sent outside Turnbase entirely, filed here
as a record (see **Upload Invoice** below) — the one place this app writes
a file to disk that isn't Lore, and content-addressed the same way Lore's
own files are (`src/core/documents.js`, shared by both).

## Profiles

A profile is a completely separate dataset — its own database, Lore files,
uploaded documents, and business config — so you can keep a `test` profile
to develop or experiment against without it ever mixing with a `real` one
doing actual client work. This matters concretely for invoicing: the invoice
counter is kept per database, so test invoices and real ones can't share a
profile without real client-facing numbering having gaps in it.

```sh
node bin/turnbase.js profile list              # names, marking which is active
node bin/turnbase.js profile create <name>      # prompts for a password
node bin/turnbase.js profile use <name>         # switch which one `serve`/`init` operate on
node bin/turnbase.js profile migrate <name>     # one-time: move a pre-profiles install here
```

Day to day, switching profiles is a **login**, not a CLI command: the
password prompt on the web UI is how you pick which profile a given browser
session is working in, and logging in as a different profile switches the
whole running server to it (any other tab logged into the profile you just
left gets signed out automatically — it was pointed at a database handle
that no longer exists). Claude Code's `/tasks` integration follows the same
switch, re-checking which profile is active before every tool call — but
since it's a separate long-lived process, it needs its MCP connection
reconnected (or Claude Code restarted) to notice a switch made *before* it
started.

**One profile is active per running server process at a time** — this is
not a hosted multi-tenant app, and was never meant to serve two profiles'
data simultaneously from one process. If you want two profiles genuinely
open at once, run two `turnbase serve` instances on different ports and log
into a different profile on each.

**The password is a courtesy gate on the web UI, not encryption.** The
underlying SQLite files sit in plain, readable form on disk regardless of
which profile is active or logged into — same as before profiles existed.
What it actually protects against is fat-fingering real client work into
the wrong dataset, not someone with access to your machine reading the
files directly.

## Using it

- **Post a Quest** from the bounty board. Three toggles decide what the
  quest can do at all, independent of anything it bills: **Invoiceable**
  (off by default on a new quest), **Contracts**, and **Expenses** (both on
  by default). Invoicing, once turned on, is either an **hourly rate** or a
  **flat fee** — the **Quest Settings** cog on a quest's own header switches
  between them any time, without losing whichever amount you're not
  currently using, and is also where all three toggles can be changed later
  and where the quest can be **renamed**. Renaming changes only the name
  shown everywhere: the quest's address (its slug, in links and what
  Claude uses to refer to it) stays the same, and an invoice already issued
  keeps the name it was issued under.
  Turning one off never hides or deletes anything already recorded against
  that quest — it only stops you from creating more of that kind of thing;
  an existing invoice, contract, or expense stays exactly where it is,
  editable and manageable as before. A quest also takes a local directory
  (used later by the MCP tools to find your project's files).
- Inside a quest, **add major tasks**, and **subtasks** under any task, each
  with its own urgency and due date.
- **Check a task off** to complete it. Logging time is optional right there
  in the same dialog — the brief this was built from treats it as something
  you *may* record at completion, not something required.
- **Edit** a task to change its title, urgency, or due date — and it's also
  where its time lives. The hours/minutes fields show exactly how much
  unbilled time the task currently has, and saving sets it to whatever's
  there — type a bigger number to add to it, a smaller one to correct an
  overestimate, same as editing the title. (Once time has actually been
  billed on an invoice, it's locked permanently — editing here only ever
  touches what hasn't gone out yet.) Edit is also where **Delete** lives,
  removing the task and any subtasks/logged time under it (irreversible,
  confirmed with a plain prompt first). Click the checkbox again (or the
  explicit **Reopen** button that appears on a done task) to un-complete it.
- Each task row shows its **unbilled time** — the figure that matters for
  what's left to invoice — plus a **Billed: X** note once some of it has
  gone out on an invoice. A task only shows up in the **Active** list while
  there's still something open or unbilled about it; once it (and every
  subtask under it) is done and every minute has actually been **issued**
  (not just drafted — a draft invoice is still freely discardable, so it
  alone doesn't count), the whole thing moves together to the **History**
  tab, out of your way.
- **What's Next**, at the top of the board, ranks actionable work across every
  active quest — most overdue first, then by urgency, then by due date. A
  task only shows up there once none of its subtasks are still open; until
  then, the subtask is where the real work is.
- Time rolls up: a task's displayed total includes everything logged against
  its subtasks, to any depth.
- **Lore**, inside a quest, holds research: an uploaded file, a link, or a
  typed note. Drag a file straight onto the Lore section to add it, or use
  "+ Add Lore" for a link/note or a more deliberate upload. Search box
  behavior doubles as a listing — leave the query empty to see everything.
  Re-uploading identical file content reuses the stored copy rather than
  duplicating it; deleting an entry never deletes a file another entry might
  still share.
- **Settings**, in the header, is where your business details (name,
  address, payment terms, tax jurisdiction) get filled in — required once,
  before the first invoice. The board shows a banner linking straight there
  until it's done. Editing the underlying file by hand still works too
  (see "Where your data lives" above); both ways write the same file. How
  invoices are *numbered* isn't here — that's **Invoice Settings** on the
  **Invoices** page (below), per profile. An `invoiceNumberPrefix` left in an
  older config file is ignored; set the prefix there instead.
- **Link a Client** to a quest before invoicing it — either an existing one
  or a new one, filled in on the spot. **Log Expenses** against a quest as
  they come up (hosting, a paid asset, anything reimbursable — needs
  Expenses turned on for that quest, see **Post a Quest** above); mark one
  non-billable if it's just for your own records, or non-taxable if it
  shouldn't carry GST/PST when it's re-billed. Optionally assign a **tax
  category** (one of CRA Form T2125's expense lines) at the same time, or
  later — the select next to each expense in the list re-categorizes it on
  the spot, even one that's already been invoiced (recategorizing is your
  own bookkeeping and has nothing to do with what was billed to a client,
  unlike its description/amount/date, which lock once invoiced).
- **Generate Invoice**, once a quest has a client, something to bill, and
  Invoiceable turned on (see **Post a Quest** above). An
  **hourly** quest drafts one line per top-level task (its own logged time
  plus every subtask's, rolled up) and one line per not-yet-invoiced billable
  expense; if any completed *major* (top-level) task has no time logged
  anywhere under it, drafting refuses outright rather than silently leaving
  that work off the bill — log the time (or reopen and re-complete it)
  first. A subtask with no time of its own never blocks anything: its time,
  if it has any, is rolled into its major task's line, and a major task
  whose time is all on its subtasks counts as timed. A
  **flat-fee** quest instead drafts a single project-fee line, billed exactly
  once no matter how many tasks or how much time the quest ends up with
  (voiding an invoice that billed it makes it available again; deleting a
  still-draft one does too), plus the same expense lines as hourly — and
  never demands time be logged before drafting, since time isn't what's
  being billed (a flat-fee quest can have no tasks or time at all; its
  tasks never show up as "untimed" either). A draft, either way, is just a
  preview — nothing about it is final, and it can be deleted freely. Every invoice opens with a **Services
  Rendered for:** line naming the quest (or quests) it bills — except ones
  issued before that line existed, which still render exactly as they were
  sent.
- **Issue** a draft when it's ready to actually send. This is the
  one-way door: issuing assigns a permanent invoice number, in the
  convention chosen under **Invoice Settings** below (`0042` counting up, or
  a random code like `K7Q2`), and freezes everything about
  the invoice — line items, totals, your business details as they stood
  right then — so it renders identically forever, even if you later edit
  your address or rename the task it billed. An issued invoice can no
  longer be deleted, only **marked paid** or **voided**. Voiding keeps the
  numbered record for your books — marked **VOID** wherever it's viewed or
  printed, and its number is never reused — but it **lets go of the work it
  billed**: its time and expenses, on every quest it covers, go back to
  unbilled. So the fix for a mistake (a wrong rate, a mis-logged time) is to
  void the invoice, correct the quest's rate or the task's time, generate a
  new invoice and issue that one, under a new number. It only works until an
  invoice is **marked paid**; a paid invoice can't be voided. If you void to
  write the work off instead, mark its tasks non-billable, or it will show up
  on the next invoice.
- **View** an invoice to open its render in a new tab — plain, professional
  HTML with none of the tavern theme, laid out as a portrait page rather
  than edge-to-edge text. A draft's render shows a "DRAFT" banner and
  reflects live data; an issued invoice's render is read straight from its
  frozen snapshot. **To download a PDF**, click the **Print / Save as PDF**
  button on that page (or just Ctrl/Cmd+P) and choose "Save as PDF" as the
  destination in your browser's print dialog — there's no separate download
  button because that button already opens the exact same native dialog.
- **Upload Invoice** for one you created and sent outside Turnbase
  entirely — a client who insisted on their own invoice format, or one-off
  work billed some other way. Needs the file, its own invoice number
  (there's no generated one for this), and an issue date; the subtotal/
  GST/PST breakdown is optional but the total isn't. It's issued
  immediately (no draft stage, no **Issue** action), can be **marked
  paid**, **voided**, or **deleted** at any status — unlike a generated
  invoice, deleting one never leaves a numbering gap, since it never had a
  number to begin with. It still shows up in the Tax Worksheet's invoice
  register, flagged, but its amount is deliberately excluded from the
  worksheet's automatic gross-revenue total: Turnbase didn't compute those
  numbers, so it won't silently present someone else's arithmetic as its
  own. **View** downloads the original file instead of opening a render —
  there's nothing generated here to render.
- **Invoices**, in the header next to Tax Worksheet, is one page for every
  invoice you have, across all quests — drafts pinned to the top, then
  newest issue date first — which you can filter by client and by quest.
  Each row says who it's for and which quests it covers, and offers the same
  actions a quest's own invoice list does (**View**, **Issue**, **Mark Paid**,
  **Void**, and **Delete** for a draft).
  - **Generate an Invoice** invoices a **client**: everything not yet
    invoiced across every quest linked to them, on one invoice — one line
    per hourly quest (its total time at that quest's own rate), with that
    quest's billable expenses beneath it. Tick **Itemize major tasks under
    each quest** to also list each hourly quest's major tasks, indented
    under its line, with their time; the totals come out identical either
    way. A **flat-fee quest** goes on as its project-fee line, with no time
    logged needed — once: after its fee is on an invoice (this kind or the
    quest's own), it only comes back for new billable expenses. An invoice
    of nothing but flat fees (and expenses) prints without the Time and
    Rate columns. Archived quests are included. **Quests with Invoiceable
    turned off, and quests with nothing left to bill, are skipped** — the
    page tells you which, and why. If any hourly quest has a completed
    major task with no time, the whole invoice refuses and names every
    quest at fault, rather than billing some and quietly leaving the rest. The draft opens in a new tab (if
    your browser blocks the pop-up, its row has a **View** link). It is
    listed, flagged **Client invoice**, under every quest it covers, and
    the time and expenses it bills count as billed from the moment it's
    drafted — delete the draft and they're unbilled again. Once it's issued,
    the tasks it billed move to each covered quest's History tab. A long
    invoice flows onto further pages with its column headings repeated and
    the totals and payment instructions kept together at the end.
  - **Invoice Settings** chooses how invoices are numbered. **Count up**
    (the default) issues `0001`, `0002`, … from a single counter that never
    resets — not even in January — at least four digits wide, wider when it
    has to be. **Start from** is the last number you've already used, for
    carrying on an existing system: enter `1041` and the next invoice is
    `1042`; the default `0000` makes the first one `0001`. Lowering it below
    what's already been issued changes nothing, and the dialog always shows
    the number the next invoice will get. **Random code** issues a random
    four-character code (capital letters and digits, always at least one
    letter, e.g. `K7Q2`) instead. Either way an optional **prefix** goes in
    front (`INV-0042`). A change only affects invoices issued from then on:
    numbers already issued, including older ones like `2026-004`, never
    change and are never reused, even when voided.
- **Generate Contract**, once a quest has a client and Contracts turned on
  (see **Post a Quest** above), drafts a services
  agreement covering scope, payment, IP assignment, confidentiality,
  independent-contractor status, liability, and termination — either a
  **flat fee** or an **hourly rate with a maximum-hours cap** (the brief's
  requirement for hourly contracts: a cap the client can see up front).
  **Estimated hours** is optional and purely descriptive — a planning note
  shown in the document, never a billing figure. Optionally itemize
  **reimbursable expenses** already known at drafting time — autofill them
  from the quest's own logged expenses, or add them by hand; either way,
  the agreement's Expenses section also states the general right to bill a
  *later* expense that wasn't known yet, and separately spells out what's
  *not* billable (your own tools, office, and other ordinary overhead). A
  draft can be edited by deleting it and generating again; **Finalize** is
  the one-way door, freezing the document (business details, client, terms,
  as they stood right then) so it renders identically forever — a finalized
  contract can no longer be deleted.
- **Upload Contract** for a signed agreement made outside Turnbase entirely.
  Needs the file and a title; the effective date defaults to today if you
  leave it blank. There's no draft stage and no **Finalize** action — it's
  already a permanent record the moment it's uploaded — so **Delete** is
  the only action offered, allowed any time. **View** downloads the
  original file instead of opening a render.
- **Tax Worksheet**, in the header, is a T2125 summary for one calendar
  year — gross revenue from paid invoices, expenses grouped by category,
  net income, GST/PST collected, and an invoice register — arrow between
  years, or **View / Print** for the same strictly professional render the
  invoice/contract pages use. Unlike an invoice or contract, there's nothing
  to draft or finalize here: it's rebuilt fresh from current data every time
  you open it, not a stored document, since it's a bookkeeping summary to
  hand to an accountant, not a filed return.
- **Archive a Quest**, from its own header, to take it off the bounty board
  without deleting anything — every task, invoice, and contract underneath
  stays exactly as it was. Archived quests move to the board's own
  **Archive** tab, where **Unarchive** brings one right back, and
  **Delete Permanently** is also there for when you actually want it gone
  — confirmed with a plain prompt that states up front whether an invoice
  or contract will block it, so you're not surprised by a refusal after
  the fact.
- Deleting a quest or a client is blocked once either has any invoice,
  contract, or uploaded contract, drafts included — delete the draft first
  if you want it gone (an uploaded invoice or contract has no draft stage,
  so just delete it directly); once an invoice is issued or a contract
  finalized, the quest/client it was for can no longer be deleted at all,
  only archived.

## Claude Code integration (MCP)

Turnbase ships an MCP server (`mcp/server.js`) so Claude Code can read and
work the same board — no separate setup for it, no npm package, just a Node
process talking JSON-RPC over stdio. It follows whichever profile (see
**Profiles** above) is active, re-checking before every tool call — so a
profile switch made in the browser takes effect on Claude's very next call,
no restart needed, as long as the MCP connection was already running when
the switch happened. Refuses to start at all if no profile exists yet.

**Wiring it up is a one-time step you run yourself** — this repo never
touches your global Claude Code config on its own:

```sh
claude mcp add turnbase -- node /absolute/path/to/turnbase/mcp/server.js
```

For a literal `/tasks` slash command, copy the one in this repo to your
commands directory:

```sh
cp commands/tasks.md ~/.claude/commands/tasks.md
```

**What Claude can do:** list and create quests (`list_quests` excludes
archived ones unless asked for by status, same default the bounty board
itself uses), add tasks and nested subtasks (optionally pre-marked complete
— e.g. reconstructing a quest from a conversation that already did some of
the work), add a subtask under a task that already exists and is still open
(`add_subtask` — it refuses a done parent, and like every task-creating
tool never logs time), mark tasks complete or reopen them, set urgency/due
date/notes/billable flag, set a quest's billing mode (hourly rate or flat
fee), archive or unarchive a quest, link a quest to a local directory, find
past Claude Code sessions whose working directory matches a quest's, search
Lore or file a note/link under it, link a quest to a client (existing or
created on the fly), log an expense (optionally with a T2125 tax category),
set or correct a task's logged time (`set_task_time` — see the caveat right
below; this writes a real, billable time value), turn a quest's invoicing,
contracts, or expenses on or off (`set_quest_features` — see the same
caveat; this is a real write too, just a reversible one),
look up invoices (by quest, client, or status — `list_invoices`,
`get_invoice`), draft an invoice for one quest (`generate_invoice`) or for
everything a client has across all their quests, flat fees included
(`generate_client_invoice`, optionally itemizing each hourly quest's major
tasks),
discard a draft it generated (`delete_draft_invoice`), draft a services
contract (flat fee or hourly-with-a-cap,
with an optional estimated-hours planning note and optionally itemized
reimbursable expenses), list clients and unpaid invoices, check logged
revenue against the small-supplier tax threshold, and build a tax worksheet
for a given year (the same read-only aggregation the tavern UI's Tax
Worksheet page shows — Claude never writes anything through this tool, so
it carries none of the guardrail reasoning below). `delete_quest`/
`delete_task` exist but refuse to run unless told the *exact* name or title
to confirm — never just "yes." `archive_quest`/`unarchive_quest` need no
such confirmation: archiving deletes nothing, and ships its own inverse in
the same feature.

**What it can't do, on purpose:** upload an actual file — to Lore, or as an
uploaded invoice or contract — take an invoice or a contract past draft, or
change how invoices are numbered.
None of those have a tool — not a restricted one, not one guarded by a
prompt instruction, just none at all. `complete_task` marks work done
without ever asking for or accepting a duration (logging time and
completing a task stay separate actions, even now that time-logging exists
elsewhere); `add_lore` only takes note/url kinds, and there's no
`upload_invoice`/`upload_contract` tool at all, since there's no good way to
push file bytes through a JSON-RPC tool argument and it isn't Claude's job
to upload a file it doesn't have; `generate_invoice`/
`generate_client_invoice`/`generate_contract` each create a draft and stop
there — issuing an invoice or finalizing a contract both happen in the
tavern UI only, since either one turns a discardable preview into a
permanent document meant for a real client, which stays a decision only the
user makes, deliberately. The same goes for marking an invoice paid or
voiding it, and for the numbering convention (counting up or random,
start-from, prefix): no tool touches them. `delete_draft_invoice` can only
discard a *generated draft* — it refuses an issued, paid, or void invoice,
and an uploaded one (the record of a document made outside Turnbase) even
though the tavern UI can delete that. All of this is enforced at the code
level (`test/mcp.test.js` asserts `add_lore`'s kind enum has no `file`
option, that no issue/mark-paid/void/finalize/numbering tool exists at all,
and that `delete_draft_invoice` refuses each of those invoice states), not
by asking Claude nicely.

**Time and feature flags are the two exceptions, and both take the same
shape, worth being precise about.** Originally no tool could write a time
value at all — a structural absence, not a rule Claude followed.
`set_task_time` (added by explicit request, since this is meant to be
*used* for real work, not just demoed) is now a real, unrestricted write: it
sets a task's total unbilled time, replacing whatever's there. What's still
true: it can never touch time already billed on an issued invoice (only
unbilled rows are ever touched), and `complete_task` still can't accept a
duration under any circumstances. What's different: the "don't invent a
number" protection is now a *policy* Claude is instructed to follow
(`commands/tasks.md`: only log a duration the user actually gave in the
conversation, never estimate one, and confirm the resulting total
afterward), not something the code structurally prevents.
`set_quest_features` followed the identical precedent once it existed: a
real write with no `confirm` argument to fight through, safeguarded by the
same kind of `commands/tasks.md` policy (confirm which quest and which
flag(s) before calling it, never as a side effect of something else, and
never to route around `generate_invoice`/`generate_contract`/`log_expense`
refusing because a feature is off for that quest — tell the user and stop
instead of flipping the flag and retrying). Ungated at the code level for
the same reason `archive_quest`/`unarchive_quest` are: turning a flag back
on is instant and destroys nothing, unlike `delete_quest`/`delete_task`,
which keep the exact-name confirmation gate because there's no undo for
those. `delete_draft_invoice` is the same shape as `archive_quest`: no
`confirm` argument, because a discarded draft can simply be generated again
(its time and expenses go back to unbilled), with a `commands/tasks.md`
policy that Claude only discards a draft when asked, or when it's one it
generated in the conversation and you've said is wrong — and the
refusal of anything that *isn't* a generated draft is in code, not policy.
`generate_contract`'s `estimatedHours` remains the separate, older
exception it always was — a non-binding planning note with no path into an
invoice, a time entry, or the revenue tracker.

## Testing

```sh
node --test test/
```

Every test runs against an in-memory SQLite database (`:memory:`). Tests
that touch file storage — Lore, uploaded invoices, uploaded contracts —
also point `TURNBASE_DATA_DIR` at a fresh temp directory for the duration,
restored afterwards. Profile and login tests build their own throwaway
profile registries the same way. Nothing ever touches your real data or the
real XDG paths, and none of the fixtures contain anything real.

## Security notes

- The server binds to `127.0.0.1` only. It's still a single-user local tool,
  not a hosted service — the login screen (see **Profiles** above) gates
  which profile a browser session can act on, not access to the machine
  itself. The password is a courtesy, not encryption: the SQLite files
  remain plain-readable on disk to anyone with local access, same as before
  profiles existed.
- Writes are rejected unless the request's `Origin` is absent or loopback —
  that check runs unconditionally, on every mutation. A non-empty body also
  needs `Content-Type: application/json` or `multipart/form-data` (a Lore,
  invoice, or contract file upload needs the latter); a form *can* send
  that cross-origin, so it's the Origin check doing the real work there,
  not the content type. See the comment above `isSafeOrigin()` in
  `src/web/server.js` for the full reasoning.
- Every file download — Lore, an uploaded invoice, an uploaded contract —
  is always `Content-Disposition: attachment` (never `inline`) plus
  `X-Content-Type-Options: nosniff` — arbitrary uploaded content served
  back from the app's own origin must never get a chance to render in-place
  (an uploaded `.html`, say), or that's a self-XSS route in through the
  front door.

## Project layout

```
bin/turnbase.js       CLI: init, serve, profile (list/use/create/migrate)
src/core/             all business logic — the only place rules should live
                      (includes profiles.js: the profile registry, password
                      hashing, migration — filesystem only, no HTTP/MCP)
src/render/           professional document HTML/CSS — invoice.html.js,
                      contract.html.js, worksheet.html.js, print.css.js,
                      markdown.js (hand-rolled markdown-to-HTML, scoped to
                      what a legal template needs). Must never import from
                      public/tavern.css
src/web/              HTTP: server.js (transport/security), api.js (routes),
                      multipart.js (hand-rolled multipart/form-data parser),
                      auth.js (cookies, sessions, profile-switch on login)
mcp/                  MCP server for Claude Code: server.js (protocol), tools.js (tool defs)
commands/tasks.md     /tasks slash command — copy to ~/.claude/commands/ yourself
public/               the tavern UI — plain HTML/CSS/JS, no build step
config/               business.config.example.js (template, copy elsewhere
                      to use), jurisdictions/ (tax rates/thresholds as data),
                      t2125-categories.js (CRA expense category reference)
templates/ca-bc/      services-agreement.md — the contract template, plain
                      markdown so it stays reviewable by a lawyer, not HTML
schema/               numbered SQL migrations, applied in order at startup
test/                 node:test suite
```

## Licence

Copyright 2026 Jamie Beaman. All rights reserved. The source is public so that it can
be read. No licence is given to copy, change, run or reuse it. The VT323 font in
`public/fonts/` is third-party and keeps its own licence (`public/fonts/VT323-OFL.txt`).
