'use strict';

// Tool definitions for the Turnbase MCP server, and the dispatch table
// mcp/server.js calls into. Each tool is { name, description, inputSchema,
// handler(db, args) }. A handler returns a plain string (used as-is) or any
// other JSON-serializable value (pretty-printed) — see callTool() in
// server.js for how that becomes a tool-call result.
//
// Restricted to what the schema actually supports. (Lore landed in Phase 3 — add_lore only
// takes note/url kinds: there's no good way to push file bytes through a
// JSON-RPC tool argument, and uploading a file isn't Claude's job when it
// doesn't have the file to begin with.)
//
// The original guardrail — Claude must never assign a time value on its
// own — held as a structural absence (no tool schema accepted an hours/
// minutes argument at all) until set_task_time was added by explicit user
// request. That's now a deliberate, narrower exception: the tool exists,
// but the safety property moved from "the code can't do it" to "the
// commands/tasks.md instructions require the number to come from the user,
// never invented or estimated by Claude" — a policy, not a capability gap,
// for this one tool specifically. What's unchanged: set_task_time only
// ever touches UNBILLED time (schema/004-invoicing.sql's time_entries —
// setUnbilledTime() only deletes/replaces rows with invoice_id IS NULL),
// so nothing it does can alter an amount already frozen onto an issued
// invoice; and complete_task still never accepts a duration under any
// circumstances — completing work and logging time are separate actions
// in this app's own model, and the guardrail on the former is unchanged.
// test/mcp.test.js's schema-regression test was updated alongside this
// tool, not bypassed — it now asserts set_task_time is the one place an
// hours/minutes-shaped argument is allowed, and that it's still absent
// everywhere else, including complete_task.
//
// set_quest_features (v2) is the second tool to take that exact shape: a
// real, unrestricted write (turns a quest's invoicing/contracts/expenses
// on or off), safeguarded by a commands/tasks.md policy rather than a
// code-level gate. The enforcement itself has zero duplicate code —
// generate_invoice/generate_contract/log_expense carry no guard of their
// own; the refusal lives entirely in src/core/ (see
// schema/013-quest-feature-flags.sql), reaching Claude only through
// server.js's existing try/catch turning a thrown ValidationError into an
// isError:true result. create_quest deliberately still doesn't expose
// these three flags at creation, the same reasoning it already withholds
// billingMode/flatFee for: a Claude-created quest comes out fully enabled,
// identical to every quest that existed before this feature, no human
// cleanup required.
//
// Invoicing (Phase 4) draws the same kind of line, just further along the
// lifecycle: generate_invoice creates a draft, full stop. issuing one is
// permanent (a real number, a document meant for a real client) in a way
// drafting isn't, so issue/mark-paid/void have no tool here either — that
// stays a decision only the tavern UI makes, deliberately, by a human.
// generate_contract (Phase 5) is the exact same shape: drafts only, and
// finalizing has no tool. It's also the one deliberate exception to the
// no-time-values guardrail above: generate_contract's estimatedHours is a
// non-binding planning estimate, explicitly allowed by the brief ("fine
// for claude to give an estimate for task completion when creating a
// contract"). It's a different thing from a billing input by construction,
// not just by convention — estimated_hours lives only on the contracts
// table (schema/005-contracts.sql) and nothing anywhere sums it into
// time_entries, an invoice, or revenue_summary.
//
// Invoicing by client extends that same line rather than moving it.
// generate_client_invoice is a draft only, like generate_invoice;
// list_invoices and get_invoice are plain reads (the summary shape they
// return is deliberately not the raw row — see summarizeInvoice). The one
// addition that destroys something is delete_draft_invoice, and it is
// ungated by a confirm string for the archive_quest reason: a discarded
// draft costs nothing, because invoices.deleteInvoice() gives its time and
// expenses back and it can simply be generated again. What stops it being
// a back door around "issuing is permanent" is the check in its HANDLER,
// not in core — core's deleteInvoice() removes an uploaded invoice at any
// status (right for the tavern UI), so the handler refuses anything that
// isn't a generated draft. The invoice-number convention (increment/random,
// start-from, prefix) has no tool here, in either direction, for the same
// reason business config has none; test/mcp.test.js asserts no tool name
// mentions numbering.
//
// add_subtask attaches one subtask to an existing task (create_tasks can
// only nest within the batch it creates). It's a plain additive write like
// create_tasks — no time, no guardrail beyond one Claude-only restriction:
// it refuses a done parent, checked in the handler rather than in core
// because the web UI's "+ Subtask" is offered on done rows too.
//
// Business config (the Settings screen's fullName/address/payment terms
// etc.) has no tool here either, in neither direction. Not a guardrail in
// the same sense as the others — there's no risk of Claude billing the
// wrong amount or deleting the wrong record — it's just a rarely-changed
// piece of the user's own identifying information with no upside to
// Claude reading or writing it programmatically. If a real use case shows
// up later (e.g. an MCP tool that needs to read the configured jurisdiction
// to explain a tax question), add a narrow read-only tool for exactly that,
// not a general get/set pair.
//
// generate_tax_worksheet (Phase 6) is the one tool in this file with no
// guardrail reasoning attached to it at all, and that's deliberate to
// note: it only ever reads existing invoices/expenses and aggregates them
// (src/core/tax.js never writes anything), so there's no "Claude might
// assign a time value" or "Claude might delete a record" question to
// guard against in the first place — it's the same shape as list_quests
// or revenue_summary, not a scaled-down version of generate_invoice.
//
// archive_quest/unarchive_quest are deliberately NOT gated the way
// delete_quest/delete_task are (see the guarded section below, where each
// handler checks confirm against the target's own name/title inline).
// That gate exists specifically for destructive-and-irreversible actions;
// archiving a quest is neither — it ships with its own inverse in this
// same pair, so asking Claude for a confirmation string here would be
// guardrail theatre, not a real safeguard. set_quest_features joins them
// as ungated-because-reversible: turning a feature off destroys nothing
// and flipping it back is one call away. Deletion stays the one place in
// this file that actually needs the confirm-string gate.

const quests = require('../src/core/quests');
const tasksCore = require('../src/core/tasks');
const sessions = require('../src/core/sessions');
const lore = require('../src/core/lore');
const clientsCore = require('../src/core/clients');
const expensesCore = require('../src/core/expenses');
const invoicesCore = require('../src/core/invoices');
const contractsCore = require('../src/core/contracts');
const taxCore = require('../src/core/tax');
const { parseDollarsToCents } = require('../src/core/money');
const { ValidationError, NotFoundError } = require('../src/core/errors');

function requireQuestBySlug(db, slug) {
  const quest = quests.getQuestBySlug(db, slug);
  if (!quest) throw new NotFoundError(`no quest with slug "${slug}"`);
  return quest;
}

function requireTaskById(db, taskId) {
  const task = tasksCore.getTask(db, taskId);
  if (!task) throw new NotFoundError(`no task with id ${taskId}`);
  return task;
}

function requireIntegerArg(value, label) {
  if (!Number.isInteger(value)) throw new ValidationError(`${label} must be an integer`);
  return value;
}

// What Claude is shown of an invoice — not the raw core row. For an invoice by
// client, invoices.project_id is only an anchor (the lowest-id quest it
// covers, kept because the column is required — see schema/015), so passing it
// along as `projectId` would tell Claude a multi-quest invoice belongs to one
// quest. `quests` is the real answer. File paths and other storage details
// stay out too. `number` is null until the invoice is issued, and an uploaded
// invoice (one made outside Turnbase) carries its own number in externalNumber.
function summarizeInvoice(invoice) {
  return {
    id: invoice.id,
    number: invoice.number,
    externalNumber: invoice.externalNumber,
    status: invoice.status,
    scope: invoice.scope,
    source: invoice.source,
    clientId: invoice.clientId,
    clientName: invoice.clientName,
    quests: invoice.quests,
    issueDate: invoice.issueDate,
    dueDate: invoice.dueDate,
    paidDate: invoice.paidDate,
    subtotalCents: invoice.subtotalCents,
    gstCents: invoice.gstCents,
    pstCents: invoice.pstCents,
    totalCents: invoice.totalCents,
    total: invoice.totalCentsFormatted,
    createdAt: invoice.createdAt,
  };
}

// An invoice with its lines. `level` 1 is an indented itemization row under a
// quest's own line (level 0): it carries the major task's time but no amount,
// because the quest line above it already holds the money.
function summarizeInvoiceDetail(detail) {
  return {
    ...summarizeInvoice(detail),
    lines: detail.lines.map((line) => ({
      description: line.description,
      kind: line.kind,
      level: line.level,
      minutes: line.minutes,
      rateCents: line.rateCents,
      amountCents: line.amountCents,
      taxable: line.taxable,
    })),
  };
}

// Recursive JSON Schema for create_tasks' nested task/subtask specs.
const TASK_SPEC_SCHEMA = {
  $id: 'taskSpec',
  type: 'object',
  additionalProperties: false,
  properties: {
    title: { type: 'string', description: 'Task title' },
    urgency: {
      type: 'string',
      enum: tasksCore.VALID_URGENCY,
      description: 'Defaults to normal if omitted',
    },
    dueDate: { type: 'string', description: 'ISO date, YYYY-MM-DD' },
    completed: {
      type: 'boolean',
      description:
        'Mark this task already done — e.g. reconstructing a quest from a finished conversation. Never carries a ' +
        'time value; that can only be added later, by the user, in the tavern UI.',
    },
    billable: {
      type: 'boolean',
      description: 'Defaults to true. Set false for work that should never appear on an invoice.',
    },
    children: {
      type: 'array',
      items: { $ref: '#/$defs/taskSpec' },
      description: 'Subtasks, same shape, to any depth',
    },
  },
  required: ['title'],
};

function createTasksRecursive(db, projectId, parentId, specs) {
  const created = [];
  for (const spec of specs) {
    let task = tasksCore.createTask(db, {
      projectId,
      parentId,
      title: spec.title,
      urgency: spec.urgency || 'normal',
      dueDate: spec.dueDate || null,
      billable: spec.billable ?? true,
    });
    if (spec.completed) {
      task = tasksCore.completeTask(db, task.id, {}); // no time — see file header
    }
    const children =
      spec.children && spec.children.length ? createTasksRecursive(db, projectId, task.id, spec.children) : [];
    created.push({ ...task, children });
  }
  return created;
}

const TOOLS = [
  // ---------------------------------------------------------------- read

  {
    name: 'list_quests',
    description: "Lists every quest (project) with summary stats — status, open/overdue task counts, time logged.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', enum: quests.VALID_STATUSES, description: 'Optional filter' },
      },
    },
    handler(db, { status } = {}) {
      return quests.listQuests(db, { status }).map((q) => quests.getQuestSummary(db, q));
    },
  },

  {
    name: 'get_quest',
    description: 'Gets one quest by slug, with its full task tree (subtasks nested, time rolled up through parents).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { questSlug: { type: 'string' } },
      required: ['questSlug'],
    },
    handler(db, { questSlug }) {
      const quest = requireQuestBySlug(db, questSlug);
      const tree = tasksCore.getTaskTree(db, quest.id);
      return { ...quests.getQuestSummary(db, quest), tasks: tree.map(tasksCore.serializeTaskNode) };
    },
  },

  {
    name: 'whats_next',
    description:
      "Ranked list of actionable work across every active quest (or one, if questSlug is given) — most overdue " +
      'first, then urgency, then soonest due date. A task only appears once none of its own subtasks are still ' +
      'open, so this always points at real, doable work, not a parent waiting on something else.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { questSlug: { type: 'string', description: 'Optional — omit to rank across all active quests' } },
    },
    handler(db, { questSlug } = {}) {
      const projectId = questSlug ? requireQuestBySlug(db, questSlug).id : undefined;
      const results = tasksCore.listActionableTasks(db, { projectId });
      return results.length === 0 ? 'Nothing actionable right now.' : results;
    },
  },

  {
    name: 'list_untimed_tasks',
    description:
      'Done tasks with no time logged against them, at every depth. Only the ones with isMajorTask: true (top-level ' +
      "tasks) block an hourly invoice — a done subtask with no time of its own doesn't, as long as its major task " +
      'has time somewhere beneath it. Checked across every quest by default, not just active ones, since this ' +
      "matters most right before closing a quest out. Flat-fee quests are left out: they don't need time logged.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { questSlug: { type: 'string', description: 'Optional — omit to check every quest' } },
    },
    handler(db, { questSlug } = {}) {
      const projectId = questSlug ? requireQuestBySlug(db, questSlug).id : undefined;
      const results = tasksCore.listUntimedTasks(db, { projectId });
      return results.length === 0 ? 'No untimed completed tasks.' : results;
    },
  },

  {
    name: 'get_quest_dir',
    description: "Gets a quest's linked local working directory, if it has one.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { questSlug: { type: 'string' } },
      required: ['questSlug'],
    },
    handler(db, { questSlug }) {
      const quest = requireQuestBySlug(db, questSlug);
      return quest.localDir
        ? { questSlug: quest.slug, localDir: quest.localDir }
        : `"${quest.name}" has no local directory linked yet — see link_quest_dir.`;
    },
  },

  {
    name: 'find_project_sessions',
    description:
      "Finds past Claude Code sessions whose working directory matches the quest's linked local directory — a " +
      "filtered '/resume' scoped to one quest. Read-only; never touches session content, only each transcript's " +
      'recorded working directory and title.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { questSlug: { type: 'string' } },
      required: ['questSlug'],
    },
    handler(db, { questSlug }) {
      const quest = requireQuestBySlug(db, questSlug);
      if (!quest.localDir) {
        return `"${quest.name}" has no local directory linked yet — see link_quest_dir.`;
      }
      const results = sessions.findProjectSessions(quest.localDir);
      return results.length === 0 ? `No sessions found with working directory "${quest.localDir}".` : results;
    },
  },

  {
    name: 'search_lore',
    description:
      "Searches a quest's Lore (uploaded files, links, notes) by title/note/url text. Omit query to list " +
      'everything instead of searching. Omit questSlug to search across every quest.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        questSlug: { type: 'string', description: 'Optional — omit to search every quest' },
        query: { type: 'string', description: 'Optional — omit to list rather than search' },
      },
    },
    handler(db, { questSlug, query } = {}) {
      const projectId = questSlug ? requireQuestBySlug(db, questSlug).id : undefined;
      const results = lore.searchLore(db, { projectId, query });
      return results.length === 0 ? 'No matching lore.' : results;
    },
  },

  {
    name: 'list_clients',
    description: 'Lists every client on record.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    handler(db) {
      const results = clientsCore.listClients(db);
      return results.length === 0 ? 'No clients yet.' : results;
    },
  },

  {
    name: 'list_unpaid_invoices',
    description:
      'Lists issued invoices not yet marked paid, across every quest (or one, if questSlug is given). ' +
      "Draft invoices don't appear here — they haven't been sent to anyone yet.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { questSlug: { type: 'string', description: 'Optional — omit to check every quest' } },
    },
    handler(db, { questSlug } = {}) {
      const projectId = questSlug ? requireQuestBySlug(db, questSlug).id : undefined;
      const results = invoicesCore.listInvoices(db, { projectId, status: 'issued' });
      return results.length === 0 ? 'No unpaid invoices.' : results.map(summarizeInvoice);
    },
  },

  {
    name: 'list_invoices',
    description:
      'Lists invoices across every quest — for finding one, seeing what is outstanding, or checking what has been ' +
      'billed to a client — drafts first, then newest issue date. Each one says which client it is for and which ' +
      'quests it covers (an invoice by client covers several). Filter by questSlug (every invoice covering that ' +
      'quest), clientId, and/or status; leave them all out for everything. Uploaded invoices (made outside ' +
      'Turnbase) are included, with their own number in externalNumber. Use get_invoice for the lines on one.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        questSlug: { type: 'string', description: 'Only invoices covering this quest' },
        clientId: { type: 'integer', description: 'Only invoices for this client (see list_clients)' },
        status: { type: 'string', enum: invoicesCore.VALID_STATUSES },
      },
    },
    handler(db, { questSlug, clientId, status } = {}) {
      const projectId = questSlug ? requireQuestBySlug(db, questSlug).id : undefined;
      if (clientId != null) {
        requireIntegerArg(clientId, 'clientId');
        if (!clientsCore.getClientById(db, clientId)) throw new NotFoundError(`no client with id ${clientId}`);
      }
      if (status && !invoicesCore.VALID_STATUSES.includes(status)) {
        throw new ValidationError(`status must be one of ${invoicesCore.VALID_STATUSES.join(', ')}`);
      }
      const results = invoicesCore.listInvoices(db, { projectId, clientId: clientId ?? undefined, status });
      return results.length === 0 ? 'No invoices match.' : results.map(summarizeInvoice);
    },
  },

  {
    name: 'get_invoice',
    description:
      'Gets one invoice by id: who it is for, the quests it covers, its dates and totals, and every line on it. ' +
      "On an invoice by client, a quest's line (level 0) holds its time, rate and amount, and may be followed by " +
      'indented lines (level 1) — its major tasks, with their time but no amount of their own, since the quest line ' +
      "above holds the money. A draft's number is null until it is issued in the tavern UI. An uploaded invoice " +
      'has no lines.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { invoiceId: { type: 'integer' } },
      required: ['invoiceId'],
    },
    handler(db, { invoiceId }) {
      requireIntegerArg(invoiceId, 'invoiceId');
      const detail = invoicesCore.getInvoiceDetail(db, invoiceId);
      if (!detail) throw new NotFoundError(`no invoice with id ${invoiceId}`);
      return summarizeInvoiceDetail(detail);
    },
  },

  {
    name: 'revenue_summary',
    description:
      'Checks taxable revenue (issued + paid invoice subtotals, before GST/PST) against the small-supplier ' +
      "registration threshold. A rolling 365-day approximation of CRA's four-consecutive-quarter test, not an " +
      'exact calculation — general information, not tax advice. Confirm with an accountant near the threshold.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    handler(db) {
      return invoicesCore.revenueSummary(db, {});
    },
  },

  {
    name: 'generate_tax_worksheet',
    description:
      'Builds a T2125 worksheet for one calendar year (defaults to the current year) — gross revenue from paid ' +
      'invoices, expenses grouped into CRA T2125 categories, net income, an invoice register, and GST/PST ' +
      'collected. This is a bookkeeping summary to hand to an accountant or transcribe onto a real T2125, not a ' +
      'filed return, and not tax advice. Category line numbers are a best-effort reference, not guaranteed to ' +
      "match the current tax year's actual form.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { year: { type: 'integer', description: 'Calendar year, e.g. 2026. Optional — defaults to the current year.' } },
    },
    handler(db, { year } = {}) {
      // getWorksheetData() bundles the business config in too, for the HTML
      // renderer's header — Claude has no reason to see the user's own
      // name/address echoed back through a tool result, matching the
      // "no tool reads business config" line drawn in this file's header.
      const { business, ...worksheet } = taxCore.getWorksheetData(db, { year });
      return worksheet;
    },
  },

  // --------------------------------------------------------------- write

  {
    name: 'create_quest',
    description: 'Posts a new quest (project) to the board.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string' },
        defaultRate: { type: 'string', description: 'Hourly rate in dollars, e.g. "85.00". Optional.' },
        localDir: { type: 'string', description: 'Absolute path to the project working directory. Optional.' },
        notes: { type: 'string' },
      },
      required: ['name'],
    },
    handler(db, { name, defaultRate, localDir, notes }) {
      const defaultRateCents = defaultRate != null && defaultRate !== '' ? parseDollarsToCents(defaultRate) : 0;
      const quest = quests.createQuest(db, { name, defaultRateCents, localDir: localDir || null, notes: notes || null });
      return quests.getQuestSummary(db, quest);
    },
  },

  {
    name: 'create_tasks',
    description:
      'Adds one or more major tasks (optionally with nested subtasks) to a quest in one call — e.g. reconstructing ' +
      'a quest from a conversation that already did some of the work. Set completed: true on anything already ' +
      'finished; this never logs time for it, even so — only the user can do that, in the tavern UI.',
    inputSchema: {
      type: 'object',
      $defs: { taskSpec: TASK_SPEC_SCHEMA },
      additionalProperties: false,
      properties: {
        questSlug: { type: 'string' },
        tasks: { type: 'array', items: { $ref: '#/$defs/taskSpec' }, minItems: 1 },
      },
      required: ['questSlug', 'tasks'],
    },
    handler(db, { questSlug, tasks: taskSpecs }) {
      const quest = requireQuestBySlug(db, questSlug);
      if (!Array.isArray(taskSpecs) || taskSpecs.length === 0) {
        throw new ValidationError('tasks must be a non-empty array');
      }
      db.exec('BEGIN');
      try {
        const created = createTasksRecursive(db, quest.id, null, taskSpecs);
        db.exec('COMMIT');
        return created;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  },

  {
    name: 'add_subtask',
    description:
      'Adds one subtask under an existing task that is still open — create_tasks can only nest subtasks inside ' +
      'a batch it creates, not attach one to a task that already exists. Get the parent\'s taskId from get_quest. ' +
      'Refuses if the parent is already done (reopen_task it first, if the user actually wants that). Never logs ' +
      'time — that can only be entered by the user, in the tavern UI.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        parentTaskId: { type: 'integer', description: 'The open task to add this subtask under' },
        title: { type: 'string', description: 'Subtask title' },
        urgency: {
          type: 'string',
          enum: tasksCore.VALID_URGENCY,
          description: 'Defaults to normal if omitted',
        },
        dueDate: { type: 'string', description: 'ISO date, YYYY-MM-DD' },
        billable: {
          type: 'boolean',
          description: 'Defaults to true. Set false for work that should never appear on an invoice.',
        },
      },
      required: ['parentTaskId', 'title'],
    },
    handler(db, { parentTaskId, title, urgency, dueDate, billable }) {
      const parent = requireTaskById(db, parentTaskId);
      // A Claude-side restriction, deliberately not in tasksCore.createTask:
      // the web UI's "+ Subtask" is offered on done rows too, and changing
      // that isn't what was asked for. Refusing here also keeps a done
      // parent from ending up with an open child.
      if (parent.status === 'done') {
        throw new ValidationError(
          `"${parent.title}" is already done — reopen it first if a subtask really belongs under it`
        );
      }
      return tasksCore.createTask(db, {
        projectId: parent.projectId,
        parentId: parent.id,
        title,
        urgency: urgency || 'normal',
        dueDate: dueDate || null,
        billable: billable ?? true,
      });
    },
  },

  {
    name: 'complete_task',
    description:
      'Marks a task done. Never accepts or assigns a time value — that can only be entered by the user, in the ' +
      'tavern UI. If asked to log how long something took, say that has to be done there.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { taskId: { type: 'integer' } },
      required: ['taskId'],
    },
    handler(db, { taskId }) {
      const task = tasksCore.completeTask(db, taskId, {});
      return `Marked "${task.title}" complete. No time was logged for it.`;
    },
  },

  {
    name: 'reopen_task',
    description: 'Reopens a done task. Any time already logged against it stays logged.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { taskId: { type: 'integer' } },
      required: ['taskId'],
    },
    handler(db, { taskId }) {
      return tasksCore.reopenTask(db, taskId);
    },
  },

  {
    name: 'set_task_urgency',
    description: 'Sets a task\'s urgency level.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        taskId: { type: 'integer' },
        urgency: { type: 'string', enum: tasksCore.VALID_URGENCY },
      },
      required: ['taskId', 'urgency'],
    },
    handler(db, { taskId, urgency }) {
      return tasksCore.updateTask(db, taskId, { urgency });
    },
  },

  {
    name: 'set_task_due_date',
    description: "Sets a task's due date, or clears it if dueDate is omitted or null.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        taskId: { type: 'integer' },
        dueDate: { type: ['string', 'null'], description: 'ISO date, YYYY-MM-DD, or null to clear' },
      },
      required: ['taskId'],
    },
    handler(db, { taskId, dueDate }) {
      return tasksCore.updateTask(db, taskId, { dueDate: dueDate ?? null });
    },
  },

  {
    name: 'set_task_billable',
    description:
      'Sets whether a task is billable. Non-billable tasks (and any time logged on them) never appear on a ' +
      'generated invoice, even if the quest has a client and a rate — the task and its time still exist for the ' +
      "user's own records, they just never bill.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        taskId: { type: 'integer' },
        billable: { type: 'boolean' },
      },
      required: ['taskId', 'billable'],
    },
    handler(db, { taskId, billable }) {
      return tasksCore.updateTask(db, taskId, { billable });
    },
  },

  {
    name: 'set_task_time',
    description:
      "Sets a task's total unbilled time — REPLACES whatever's currently unbilled on it, this is not " +
      'additive. Time already billed on an issued invoice is untouched either way, regardless of what this ' +
      'is called with. Omitting both hours and minutes clears the unbilled time to zero. Only call this with ' +
      'a duration the user explicitly told you in this conversation — never estimate, guess, or infer one ' +
      'yourself. If the user wants to add to the current total rather than replace it (e.g. "log another ' +
      '45 minutes"), read the task\'s current time first (get_quest) and pass the computed new total, not ' +
      'the delta.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        taskId: { type: 'integer' },
        hours: { type: 'number', minimum: 0 },
        minutes: { type: 'number', minimum: 0 },
        note: { type: 'string' },
      },
      required: ['taskId'],
    },
    handler(db, { taskId, hours, minutes, note }) {
      return tasksCore.setUnbilledTime(db, taskId, { hours, minutes, note });
    },
  },

  {
    name: 'add_task_note',
    description: "Sets a task's free-form note.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        taskId: { type: 'integer' },
        note: { type: 'string' },
      },
      required: ['taskId', 'note'],
    },
    handler(db, { taskId, note }) {
      return tasksCore.updateTask(db, taskId, { note });
    },
  },

  {
    name: 'link_quest_dir',
    description:
      "Points a quest at a local working directory, so find_project_sessions and get_quest_dir can use it.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        questSlug: { type: 'string' },
        localDir: { type: 'string', description: 'Absolute path' },
      },
      required: ['questSlug', 'localDir'],
    },
    handler(db, { questSlug, localDir }) {
      const quest = requireQuestBySlug(db, questSlug);
      return quests.linkQuestDirectory(db, quest.id, localDir);
    },
  },

  {
    name: 'add_lore',
    description:
      "Files a note or a link under a quest's Lore — e.g. jotting down something learned mid-conversation, right " +
      'when it\'s cheapest to capture. Only note/url kinds; uploading an actual file has to happen in the tavern ' +
      'UI.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        questSlug: { type: 'string' },
        kind: { type: 'string', enum: ['note', 'url'] },
        title: { type: 'string' },
        note: { type: 'string', description: 'The note body (kind: note), or an optional description (kind: url)' },
        url: { type: 'string', description: 'Required for kind: url' },
      },
      required: ['questSlug', 'kind', 'title'],
    },
    handler(db, { questSlug, kind, title, note, url }) {
      const quest = requireQuestBySlug(db, questSlug);
      return lore.addLore(db, quest, { kind, title, note, url });
    },
  },

  {
    name: 'link_quest_client',
    description:
      'Points a quest at a client — required before generate_invoice will work for it. Links an existing client ' +
      'by id, or creates one on the fly and links that (give name/contactName/email/address instead of clientId).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        questSlug: { type: 'string' },
        clientId: { type: 'integer', description: 'Link an existing client by id' },
        name: { type: 'string', description: 'Create a new client with this name — used when clientId is omitted' },
        contactName: { type: 'string' },
        email: { type: 'string' },
        address: { type: 'string' },
      },
      required: ['questSlug'],
    },
    handler(db, { questSlug, clientId, name, contactName, email, address }) {
      const quest = requireQuestBySlug(db, questSlug);
      const client =
        clientId != null
          ? clientsCore.getClientById(db, clientId)
          : clientsCore.createClient(db, { name, contactName, email, address });
      if (!client) throw new NotFoundError(`no client with id ${clientId}`);
      return quests.linkQuestClient(db, quest.id, client.id);
    },
  },

  {
    name: 'archive_quest',
    description:
      'Archives a quest — takes it off the bounty board (and out of list_quests\' default results) without ' +
      'deleting anything. Reversible with unarchive_quest, so unlike delete_quest this needs no confirmation.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { questSlug: { type: 'string' } },
      required: ['questSlug'],
    },
    handler(db, { questSlug }) {
      const quest = requireQuestBySlug(db, questSlug);
      return quests.archiveQuest(db, quest.id);
    },
  },

  {
    name: 'unarchive_quest',
    description: 'Reverses archive_quest — the quest is active again and back on the bounty board.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { questSlug: { type: 'string' } },
      required: ['questSlug'],
    },
    handler(db, { questSlug }) {
      const quest = requireQuestBySlug(db, questSlug);
      return quests.unarchiveQuest(db, quest.id);
    },
  },

  {
    name: 'set_quest_billing',
    description:
      "Sets a quest's billing mode — an hourly rate (the default) or a flat fee. generate_invoice bills " +
      'accordingly: hourly rolls up logged time x rate as usual; flat bills the fee once, in full, the first ' +
      'time there is anything to invoice. Switching modes keeps whichever amount you set for the other one, so ' +
      'flipping back later restores it.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        questSlug: { type: 'string' },
        mode: { type: 'string', enum: quests.VALID_BILLING_MODES },
        rate: { type: 'string', description: 'Hourly rate in dollars, e.g. "85.00" — only used when mode is hourly' },
        flatFee: { type: 'string', description: 'Flat fee in dollars, e.g. "5000.00" — required when mode is flat' },
      },
      required: ['questSlug', 'mode'],
    },
    handler(db, { questSlug, mode, rate, flatFee }) {
      const quest = requireQuestBySlug(db, questSlug);
      return quests.setQuestBilling(db, quest.id, {
        billingMode: mode,
        defaultRateCents: rate != null && rate !== '' ? parseDollarsToCents(rate) : undefined,
        flatFeeCents: flatFee != null && flatFee !== '' ? parseDollarsToCents(flatFee) : undefined,
      });
    },
  },

  {
    name: 'set_quest_features',
    description:
      "Turns a quest's invoicing, contracts, and expenses on or off — whether the quest can use those " +
      'features at all, not what it bills. A quest with invoicing off refuses generate_invoice; contracts off ' +
      'refuses generate_contract; expenses off refuses log_expense. Nothing already recorded is hidden or ' +
      'deleted either way — existing invoices, contracts and expenses stay exactly where they are and stay ' +
      'visible in the tavern UI. Only pass the flags you actually mean to change; omitted ones keep their ' +
      'current value. Only call this when the user explicitly asks — never as a side effect of another ' +
      'request, and never to work around a refusal from one of the tools above.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        questSlug: { type: 'string' },
        invoiceable: { type: 'boolean', description: 'Whether this quest can be invoiced at all' },
        contractsEnabled: { type: 'boolean', description: 'Whether contracts can be drafted for this quest' },
        expensesEnabled: { type: 'boolean', description: 'Whether expenses can be logged against this quest' },
      },
      required: ['questSlug'],
    },
    handler(db, { questSlug, invoiceable, contractsEnabled, expensesEnabled }) {
      const quest = requireQuestBySlug(db, questSlug);
      return quests.setQuestFeatures(db, quest.id, { invoiceable, contractsEnabled, expensesEnabled });
    },
  },

  {
    name: 'log_expense',
    description: "Logs a reimbursable expense against a quest. Refuses if the quest's expenses feature is turned off (see set_quest_features).",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        questSlug: { type: 'string' },
        description: { type: 'string' },
        amount: { type: 'string', description: 'Dollar amount, e.g. "19.99"' },
        incurredOn: { type: 'string', description: 'ISO date, YYYY-MM-DD. Optional.' },
        billable: { type: 'boolean', description: 'Defaults to true' },
        taxable: { type: 'boolean', description: 'Defaults to true' },
        taxCategory: {
          type: 'string',
          enum: expensesCore.VALID_TAX_CATEGORIES,
          description:
            'Which CRA T2125 category this belongs to, for generate_tax_worksheet. Optional — leave it out if ' +
            "unsure; it's easy to set later in the tavern UI, and an uncategorized expense still counts toward " +
            "the worksheet's total, just flagged for review.",
        },
      },
      required: ['questSlug', 'description', 'amount'],
    },
    handler(db, { questSlug, description, amount, incurredOn, billable, taxable, taxCategory }) {
      const quest = requireQuestBySlug(db, questSlug);
      const amountCents = parseDollarsToCents(amount);
      return expensesCore.logExpense(db, quest.id, { description, amountCents, incurredOn, billable, taxable, taxCategory });
    },
  },

  {
    name: 'generate_invoice',
    description:
      "Creates a draft invoice from a quest's logged time and uninvoiced billable expenses — a draft only, never " +
      "issued. A flat-fee quest bills its fee once instead, and needs no time logged at all. Refuses if the " +
      "quest's invoicing feature is turned off (see set_quest_features), it has no client linked, nothing to " +
      'bill yet, or (hourly quests only) a completed major (top-level) task with no time logged against it — a ' +
      "subtask with no time of its own doesn't block it. Issuing, marking paid, " +
      "and voiding all happen in the tavern UI only — there's no tool for any of them: issuing makes an invoice " +
      'a permanent, numbered document meant for a real client, which stays a decision only the user makes, ' +
      'deliberately. To bill everything for a client across all their quests on one invoice, use ' +
      'generate_client_invoice instead.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        questSlug: { type: 'string' },
        chargeGst: { type: 'boolean', description: "Defaults to the jurisdiction's own default (off for ca-bc)" },
        chargePst: { type: 'boolean', description: "Defaults to the jurisdiction's own default (off for ca-bc)" },
      },
      required: ['questSlug'],
    },
    handler(db, { questSlug, chargeGst, chargePst }) {
      const quest = requireQuestBySlug(db, questSlug);
      return invoicesCore.createDraftInvoice(db, quest, { chargeGst, chargePst });
    },
  },

  {
    name: 'generate_client_invoice',
    description:
      'Creates a draft invoice for a CLIENT — everything not yet invoiced across every invoiceable quest linked ' +
      'to them (archived quests included): one line per hourly quest, its total unbilled time at its own rate; ' +
      "each flat-fee quest's project fee, if it hasn't been invoiced yet (no time needed); plus those quests' " +
      "unbilled billable expenses. A draft only, never issued. With itemizeTasks, each hourly quest's line is " +
      'followed by its major tasks, indented, with their time; the totals are identical either way. Quests ' +
      'with invoicing turned off and quests with nothing to bill yet are left out and listed in skippedQuests ' +
      'with the reason. Refuses, naming every quest at fault and writing nothing, if any hourly quest has a ' +
      'completed major task with no time logged or billable time at a $0 rate, or a flat-fee quest has no fee. The time and expenses it bills are marked as billed, so asking twice ' +
      'finds nothing new; delete_draft_invoice gives them back. Get the clientId from list_clients. Issuing, ' +
      'marking paid and voiding happen in the tavern UI only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        clientId: { type: 'integer', description: 'See list_clients' },
        itemizeTasks: {
          type: 'boolean',
          description: "List each quest's major tasks, indented, under its line. Defaults to false.",
        },
        chargeGst: { type: 'boolean', description: "Defaults to the jurisdiction's own default (off for ca-bc)" },
        chargePst: { type: 'boolean', description: "Defaults to the jurisdiction's own default (off for ca-bc)" },
      },
      required: ['clientId'],
    },
    handler(db, { clientId, itemizeTasks, chargeGst, chargePst }) {
      requireIntegerArg(clientId, 'clientId');
      const client = clientsCore.getClientById(db, clientId);
      if (!client) throw new NotFoundError(`no client with id ${clientId}`);
      const draft = invoicesCore.createDraftClientInvoice(db, client, { itemizeTasks, chargeGst, chargePst });
      return {
        ...summarizeInvoiceDetail(invoicesCore.getInvoiceDetail(db, draft.id)),
        skippedQuests: draft.skippedQuests,
      };
    },
  },

  {
    name: 'delete_draft_invoice',
    description:
      'Discards a DRAFT invoice that was generated here (by generate_invoice or generate_client_invoice), giving ' +
      'back the time and expenses it had marked as billed so they can be invoiced again. Refuses anything that is ' +
      'not a generated draft: an issued, paid or void invoice is a permanent record, and an uploaded invoice is the ' +
      'record of a document made outside Turnbase — removing either is for the user, in the tavern UI. Not ' +
      'confirmation-gated, because a draft can simply be generated again, but only discard one when the user asks, ' +
      'or when it is one you generated in this conversation and they have said it is wrong — never to tidy up a ' +
      "draft you weren't asked about.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { invoiceId: { type: 'integer' } },
      required: ['invoiceId'],
    },
    handler(db, { invoiceId }) {
      requireIntegerArg(invoiceId, 'invoiceId');
      const invoice = invoicesCore.getInvoiceDetail(db, invoiceId);
      if (!invoice) throw new NotFoundError(`no invoice with id ${invoiceId}`);
      // Checked HERE, not left to core: invoices.deleteInvoice() deletes an
      // uploaded invoice at any status (right for the tavern UI — an upload
      // has no gapless number or frozen snapshot to protect), which is
      // exactly what this tool must never do on Claude's say-so.
      if (invoice.source === 'uploaded') {
        throw new ValidationError(
          `invoice ${invoiceId} is the record of a document made outside Turnbase — only the user can remove it, in the tavern UI`
        );
      }
      if (invoice.status !== 'draft') {
        throw new ValidationError(
          `invoice ${invoice.number || invoiceId} is ${invoice.status}, not a draft — only a draft can be discarded; ` +
            'an issued invoice is a permanent record'
        );
      }
      invoicesCore.deleteInvoice(db, invoiceId);
      const covered = invoice.quests.map((q) => q.name).join(', ');
      return `Discarded the draft invoice for ${invoice.clientName} (${covered}; ${invoice.totalCentsFormatted}). Its time and expenses are unbilled again.`;
    },
  },

  {
    name: 'generate_contract',
    description:
      "Creates a draft services agreement for a quest — a draft only, never finalized. Refuses if the quest's " +
      'contracts feature is turned off (see set_quest_features). Requires a client linked first (see ' +
      'link_quest_client). estimatedHours is a non-binding planning estimate for the scope described, shown in ' +
      "the document — never a billing input; it's a separate concept from logged or invoiced time. Finalizing " +
      "(making it a permanent document meant for a real client) happens in the tavern UI only — there's no tool " +
      'for it.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        questSlug: { type: 'string' },
        kind: { type: 'string', enum: ['flat', 'hourly'] },
        value: { type: 'string', description: 'Total flat fee in dollars, e.g. "5000.00" — required if kind is "flat"' },
        rate: { type: 'string', description: 'Hourly rate in dollars, e.g. "120.00" — required if kind is "hourly"' },
        maxHours: { type: 'integer', description: 'Maximum billable hours cap — required if kind is "hourly"' },
        estimatedHours: {
          type: 'integer',
          description: 'Non-binding planning estimate for the scope described, shown in the document. Optional.',
        },
        scopeDescription: { type: 'string', description: 'What work this contract covers' },
        expenses: {
          type: 'array',
          description: 'Project-related expenses the Client will reimburse alongside the fee/rate above. Optional.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              description: { type: 'string' },
              amount: { type: 'string', description: 'Dollar amount, e.g. "120.00"' },
            },
            required: ['description', 'amount'],
          },
        },
      },
      required: ['questSlug', 'kind', 'scopeDescription'],
    },
    handler(db, { questSlug, kind, value, rate, maxHours, estimatedHours, scopeDescription, expenses }) {
      const quest = requireQuestBySlug(db, questSlug);
      return contractsCore.createDraftContract(db, quest, {
        kind,
        valueCents: value != null ? parseDollarsToCents(value) : undefined,
        rateCents: rate != null ? parseDollarsToCents(rate) : undefined,
        maxHours,
        estimatedHours,
        scopeDescription,
        expenses: expenses?.map((expense) => ({
          description: expense.description,
          amountCents: parseDollarsToCents(expense.amount),
        })),
      });
    },
  },

  // -------------------------------------------------------------- guarded

  {
    name: 'delete_quest',
    description:
      'Deletes a quest and everything under it — every task and logged time entry. Destructive and irreversible. ' +
      "Requires confirm to exactly equal the quest's name; never ask the user to just say yes, make them state the " +
      'name.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        questSlug: { type: 'string' },
        confirm: { type: 'string', description: "Must exactly match the quest's name" },
      },
      required: ['questSlug', 'confirm'],
    },
    handler(db, { questSlug, confirm }) {
      const quest = requireQuestBySlug(db, questSlug);
      if (confirm !== quest.name) {
        throw new ValidationError(
          `confirm must exactly match the quest's name ("${quest.name}") to delete it — got "${confirm || ''}"`
        );
      }
      quests.deleteQuest(db, quest.id);
      return `Deleted quest "${quest.name}" and everything under it.`;
    },
  },

  {
    name: 'delete_task',
    description:
      'Deletes a task and any subtasks/time entries under it. Destructive and irreversible. Requires confirm to ' +
      "exactly equal the task's title; never ask the user to just say yes, make them state the title.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        taskId: { type: 'integer' },
        confirm: { type: 'string', description: "Must exactly match the task's title" },
      },
      required: ['taskId', 'confirm'],
    },
    handler(db, { taskId, confirm }) {
      const task = requireTaskById(db, taskId);
      if (confirm !== task.title) {
        throw new ValidationError(
          `confirm must exactly match the task's title ("${task.title}") to delete it — got "${confirm || ''}"`
        );
      }
      tasksCore.deleteTask(db, taskId);
      return `Deleted task "${task.title}" and any subtasks under it.`;
    },
  },
];

module.exports = { TOOLS };
