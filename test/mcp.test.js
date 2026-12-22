'use strict';

// Spawns the real mcp/server.js process and drives it over actual stdio
// JSON-RPC, the same way Claude Code would — not just calling into
// mcp/tools.js directly — so this exercises the framing/dispatch in
// server.js too, not only the tool logic.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveProfileRoot } = require('../src/core/paths');
const profiles = require('../src/core/profiles');
const { TOOLS } = require('../mcp/tools');
const { testDb, withBusinessConfig } = require('./fixtures');
const quests = require('../src/core/quests');
const tasks = require('../src/core/tasks');
const clients = require('../src/core/clients');
const expenses = require('../src/core/expenses');
const invoices = require('../src/core/invoices');
const { ValidationError, NotFoundError } = require('../src/core/errors');

const SERVER_PATH = path.join(__dirname, '..', 'mcp', 'server.js');

/**
 * `extraEnv` is merged onto the current process's env; `unset` deletes keys
 * afterward (setting a key to `undefined` in the merge wouldn't reliably
 * unset it for a spawned child) — needed so the profile-following tests
 * below can spawn without TURNBASE_DATA_DIR, the "bypass profiles entirely"
 * escape hatch, even if it happens to be set in the outer process's own env.
 */
function startMcpServerWithEnv(extraEnv, { unset = [] } = {}) {
  const env = { ...process.env, ...extraEnv };
  for (const key of unset) delete env[key];
  const proc = spawn(process.execPath, [SERVER_PATH], { env, stdio: ['pipe', 'pipe', 'pipe'] });

  const rl = readline.createInterface({ input: proc.stdout });
  const pending = new Map();
  let nextId = 1;

  rl.on('line', (line) => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    const resolve = pending.get(message.id);
    if (resolve) {
      pending.delete(message.id);
      resolve(message);
    }
  });

  function call(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timed out waiting for a response to ${method}`));
      }, 5000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  function callTool(name, args) {
    return call('tools/call', { name, arguments: args });
  }

  async function stop() {
    proc.stdin.end();
    await new Promise((resolve) => proc.once('exit', resolve));
    rl.close();
  }

  return { call, callTool, stop };
}

function startMcpServer(dataDir) {
  return startMcpServerWithEnv({ TURNBASE_DATA_DIR: dataDir });
}

const VALID_BUSINESS_CONFIG = `module.exports = {
  fullName: 'Jane Doe',
  jobTitle: 'Independent Software Contractor',
  address: '123 Main St\\nVictoria, BC V8V 0A1',
  phone: '', email: '', gstNumber: '',
  paymentInstructions: 'Make all cheques payable to "Jane Doe". Thank you.',
  paymentTermsDays: 15, jurisdiction: 'ca-bc',
};
`;

// A business config is written unconditionally — harmless for tests that
// never touch invoicing, necessary for the ones that do (generate_invoice
// calls loadBusinessConfig()).
function tempDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnbase-mcp-test-'));
  fs.writeFileSync(path.join(dir, 'business.config.js'), VALID_BUSINESS_CONFIG);
  return dir;
}

async function withServer(fn) {
  const dataDir = tempDataDir();
  const server = startMcpServer(dataDir);
  try {
    await fn(server);
  } finally {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

/**
 * A server spawned WITHOUT TURNBASE_DATA_DIR, so it goes through the real
 * profile-resolution path (mcp/server.js's resolveActiveProfileForMcp) —
 * `setup(root)` runs first, before the server starts, to create whatever
 * profiles the test needs (resolveActiveProfileForMcp refuses to start
 * with none). No business config is written anywhere here; these tests
 * only touch list_quests/create_quest.
 */
async function withProfileServer(setup, fn) {
  const xdgDataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'turnbase-mcp-profile-test-'));
  const root = resolveProfileRoot({ XDG_DATA_HOME: xdgDataHome });
  await setup(root);

  const server = startMcpServerWithEnv({ XDG_DATA_HOME: xdgDataHome }, { unset: ['TURNBASE_DATA_DIR'] });
  try {
    await fn(server, root);
  } finally {
    await server.stop();
    fs.rmSync(xdgDataHome, { recursive: true, force: true });
  }
}

test('MCP: initialize echoes the requested protocol version and declares the tools capability', () =>
  withServer(async (server) => {
    const res = await server.call('initialize', { protocolVersion: '2099-01-01' });
    assert.equal(res.result.protocolVersion, '2099-01-01');
    assert.deepEqual(res.result.capabilities, { tools: {} });
  }));

test(
  'MCP: tools/list exposes every tool with a valid schema, and time-writing is scoped to exactly set_task_time',
  () =>
    withServer(async (server) => {
      const res = await server.call('tools/list');
      const tools = res.result.tools;
      assert.ok(tools.length > 10);

      for (const tool of tools) {
        assert.equal(typeof tool.name, 'string');
        assert.equal(typeof tool.description, 'string');
        assert.equal(tool.inputSchema.type, 'object');
      }

      // set_task_time is a deliberate, user-requested exception to the
      // original "no tool can ever write a time value" guardrail (see
      // mcp/tools.js's header comment) — confirm it's there with exactly
      // the shape expected, only taskId required (hours/minutes both
      // optional — omitting both clears the time to zero, a real target,
      // not a mistake).
      const setTaskTime = tools.find((t) => t.name === 'set_task_time');
      assert.ok(setTaskTime, 'expected a set_task_time tool');
      assert.deepEqual(Object.keys(setTaskTime.inputSchema.properties).sort(), ['hours', 'minutes', 'note', 'taskId']);
      assert.deepEqual(setTaskTime.inputSchema.required, ['taskId']);

      // Everywhere else, the original guardrail still holds exactly as
      // before — checked against what the server would actually hand a
      // real client, not just against the source, so this fails if a
      // future edit ever reintroduces a time-writing parameter anywhere
      // OTHER than the one deliberate exception above. complete_task in
      // particular still never accepts a duration in its own schema (the
      // separate behavioral test below proves the handler ignores one even
      // if a client sends it anyway) — completing work and logging time
      // stay separate actions in this app's model.
      const otherTools = tools.filter((t) => t.name !== 'set_task_time');
      const otherSchemaText = JSON.stringify(otherTools);
      assert.doesNotMatch(otherSchemaText, /"hours"|"minutes"(?!Formatted)/);
      assert.ok(!otherTools.some((t) => /log_time|set_time|add_time/.test(t.name)));

      // Same reasoning, one lifecycle stage further along: generate_invoice
      // creates a draft only. issuing/marking paid/voiding — the actions that
      // make an invoice permanent or record real money changing hands — have
      // no tool at all, on purpose (see mcp/tools.js's header comment).
      assert.ok(!tools.some((t) => /issue_invoice|mark_.*paid|void_invoice/.test(t.name)));

      // generate_contract draws the identical line one step later: drafts
      // only, no tool to finalize one into a permanent document.
      assert.ok(!tools.some((t) => /finalize_contract/.test(t.name)));

      // estimatedHours is the other deliberate, brief-sanctioned exception
      // to the no-time-values guardrail — confirm it's actually there (not
      // accidentally dropped) rather than just absent like every real
      // time-writing field.
      assert.match(JSON.stringify(tools), /"estimatedHours"/);

      // set_quest_features is the second tool to take set_task_time's exact
      // shape: a real, unrestricted write, gated by a commands/tasks.md
      // policy rather than a code-level confirm string — reversible, so it
      // belongs with archive_quest/unarchive_quest, not delete_quest.
      const setQuestFeatures = tools.find((t) => t.name === 'set_quest_features');
      assert.ok(setQuestFeatures, 'expected a set_quest_features tool');
      assert.deepEqual(
        Object.keys(setQuestFeatures.inputSchema.properties).sort(),
        ['contractsEnabled', 'expensesEnabled', 'invoiceable', 'questSlug']
      );
      assert.deepEqual(setQuestFeatures.inputSchema.required, ['questSlug']);
      assert.ok(!('confirm' in setQuestFeatures.inputSchema.properties));

      // create_quest deliberately still doesn't expose the flags at
      // creation, same as it already withholds billingMode/flatFee — a
      // Claude-created quest comes out fully enabled, no cleanup needed.
      const createQuest = tools.find((t) => t.name === 'create_quest');
      assert.ok(!('invoiceable' in createQuest.inputSchema.properties));
      assert.ok(!('contractsEnabled' in createQuest.inputSchema.properties));
      assert.ok(!('expensesEnabled' in createQuest.inputSchema.properties));

      // Invoicing by client: lookups and drafting only. The four tools exist
      // with exactly these shapes, and the guardrail names above (issue /
      // paid / void) are still absent — checked by name here and by schema
      // below, so a future edit can't add one under a different spelling
      // without this test noticing it.
      const byName = (name) => tools.find((t) => t.name === name);
      for (const name of ['list_invoices', 'get_invoice', 'generate_client_invoice', 'delete_draft_invoice']) {
        assert.ok(byName(name), `expected a ${name} tool`);
      }
      assert.deepEqual(Object.keys(byName('list_invoices').inputSchema.properties).sort(), ['clientId', 'questSlug', 'status']);
      assert.deepEqual(byName('list_invoices').inputSchema.required ?? [], []);
      assert.deepEqual(byName('list_invoices').inputSchema.properties.status.enum, [...invoices.VALID_STATUSES]);
      assert.deepEqual(Object.keys(byName('get_invoice').inputSchema.properties), ['invoiceId']);
      assert.deepEqual(byName('get_invoice').inputSchema.required, ['invoiceId']);
      assert.deepEqual(
        Object.keys(byName('generate_client_invoice').inputSchema.properties).sort(),
        ['chargeGst', 'chargePst', 'clientId', 'itemizeTasks']
      );
      assert.deepEqual(byName('generate_client_invoice').inputSchema.required, ['clientId']);
      assert.deepEqual(Object.keys(byName('delete_draft_invoice').inputSchema.properties), ['invoiceId']);
      assert.deepEqual(byName('delete_draft_invoice').inputSchema.required, ['invoiceId']);
      // Discarding a draft is reversible (generate it again), so — like
      // archive_quest — it has no confirm string; the guard is in the handler.
      assert.ok(!('confirm' in byName('delete_draft_invoice').inputSchema.properties));

      // Nothing here can issue, pay, void, or renumber: no tool name mentions
      // those, and the invoice-number convention (increment/random, start-from,
      // prefix) has no tool at all, in either direction.
      // (list_unpaid_invoices is a read, so "paid" alone can't be the test.)
      assert.ok(
        !tools.some((t) => /^(issue|mark|void|set_invoice|update_invoice)|numbering|invoice_settings/.test(t.name)),
        'no issue/mark-paid/void/numbering tool'
      );
      assert.ok(!tools.some((t) => /issueDate|paidDate|prefix|startFrom/.test(JSON.stringify(t.inputSchema))));
    })
);

test('MCP: set_task_time replaces (not adds to) a task\'s unbilled time, and never touches already-billed time', () =>
  withServer(async (server) => {
    await server.callTool('create_quest', { name: 'Time Tool Quest' });
    const created = await server.callTool('create_tasks', {
      questSlug: 'time-tool-quest',
      tasks: [{ title: 'Solo task' }],
    });
    const taskId = JSON.parse(created.result.content[0].text)[0].id;

    const set1 = await server.callTool('set_task_time', { taskId, hours: 1, minutes: 30 });
    assert.equal(set1.result.isError, false);

    const quest1 = JSON.parse((await server.callTool('get_quest', { questSlug: 'time-tool-quest' })).result.content[0].text);
    assert.equal(quest1.tasks[0].ownMinutes, 90);

    // Setting again REPLACES the total — not additive, same as the UI's own edit dialog.
    const set2 = await server.callTool('set_task_time', { taskId, minutes: 15 });
    assert.equal(set2.result.isError, false);
    const quest2 = JSON.parse((await server.callTool('get_quest', { questSlug: 'time-tool-quest' })).result.content[0].text);
    assert.equal(quest2.tasks[0].ownMinutes, 15, 'setting to 15m must replace the earlier 90m, not add to it');

    // Omitting both hours and minutes clears it to zero, a real target.
    const clear = await server.callTool('set_task_time', { taskId });
    assert.equal(clear.result.isError, false);
    const quest3 = JSON.parse((await server.callTool('get_quest', { questSlug: 'time-tool-quest' })).result.content[0].text);
    assert.equal(quest3.tasks[0].ownMinutes, 0);

    // Negative time is still rejected, same underlying validation as the web UI.
    const negative = await server.callTool('set_task_time', { taskId, minutes: -5 });
    assert.equal(negative.result.isError, true);
  }));

test('MCP: create_quest -> create_tasks (nested, some pre-completed) -> get_quest round-trip', () =>
  withServer(async (server) => {
    const created = await server.callTool('create_quest', { name: 'MCP Test Quest' });
    assert.equal(created.result.isError, false);

    const batch = await server.callTool('create_tasks', {
      questSlug: 'mcp-test-quest',
      tasks: [{ title: 'Top', children: [{ title: 'Sub', completed: true }] }],
    });
    assert.equal(batch.result.isError, false);

    const quest = await server.callTool('get_quest', { questSlug: 'mcp-test-quest' });
    const body = JSON.parse(quest.result.content[0].text);
    assert.equal(body.tasks[0].children[0].status, 'done');
    assert.equal(body.tasks[0].children[0].ownMinutes, 0); // completed via MCP -> always untimed
  }));

test('MCP: create_tasks accepts billable:false, and set_task_billable flips it afterward', () =>
  withServer(async (server) => {
    await server.callTool('create_quest', { name: 'Billable Flag Quest' });
    const created = await server.callTool('create_tasks', {
      questSlug: 'billable-flag-quest',
      tasks: [{ title: 'Freebie', billable: false }, { title: 'Normal' }],
    });
    const tasksCreated = JSON.parse(created.result.content[0].text);
    const freebie = tasksCreated.find((t) => t.title === 'Freebie');
    const normal = tasksCreated.find((t) => t.title === 'Normal');
    assert.equal(freebie.billable, false);
    assert.equal(normal.billable, true); // default when omitted

    const flipped = await server.callTool('set_task_billable', { taskId: freebie.id, billable: true });
    assert.equal(flipped.result.isError, false);
    assert.equal(JSON.parse(flipped.result.content[0].text).billable, true);
  }));

test('MCP: list_untimed_tasks says which tasks are major — the only ones that block an hourly invoice', () =>
  withServer(async (server) => {
    await server.callTool('create_quest', { name: 'Untimed Flags Quest', defaultRate: '60' });
    await server.callTool('link_quest_client', { questSlug: 'untimed-flags-quest', name: 'Acme' });
    await server.callTool('create_tasks', {
      questSlug: 'untimed-flags-quest',
      tasks: [{ title: 'Major', completed: true, children: [{ title: 'Sub', completed: true }] }],
    });

    const listed = await server.callTool('list_untimed_tasks', { questSlug: 'untimed-flags-quest' });
    assert.equal(listed.result.isError, false);
    const found = JSON.parse(listed.result.content[0].text);
    assert.deepEqual(found.map((t) => [t.title, t.isMajorTask]).sort(), [['Major', true], ['Sub', false]]);

    // The major task blocks the invoice; the refusal names it, never the subtask.
    const blocked = await server.callTool('generate_invoice', { questSlug: 'untimed-flags-quest' });
    assert.equal(blocked.result.isError, true);
    assert.match(blocked.result.content[0].text, /"Major"/);
    assert.doesNotMatch(blocked.result.content[0].text, /"Sub"/);

    // Time on the major task (the user's call, via set_task_time) unblocks it even though the subtask is still untimed.
    await server.callTool('set_task_time', { taskId: found.find((t) => t.isMajorTask).id, hours: 1 });
    const drafted = await server.callTool('generate_invoice', { questSlug: 'untimed-flags-quest' });
    assert.equal(drafted.result.isError, false);
    assert.equal(JSON.parse(drafted.result.content[0].text).subtotalCents, 6000);
  }));

test('MCP: add_subtask attaches under an existing open task, refuses a done or missing parent, and never logs time', () =>
  withServer(async (server) => {
    const getBody = async () =>
      JSON.parse((await server.callTool('get_quest', { questSlug: 'subtask-quest' })).result.content[0].text);

    const tools = (await server.call('tools/list')).result.tools;
    const addSubtask = tools.find((t) => t.name === 'add_subtask');
    assert.ok(addSubtask, 'expected an add_subtask tool');
    assert.deepEqual(
      Object.keys(addSubtask.inputSchema.properties).sort(),
      ['billable', 'dueDate', 'parentTaskId', 'title', 'urgency']
    );
    assert.deepEqual(addSubtask.inputSchema.required, ['parentTaskId', 'title']);

    await server.callTool('create_quest', { name: 'Subtask Quest' });
    const created = await server.callTool('create_tasks', {
      questSlug: 'subtask-quest',
      tasks: [{ title: 'Main' }, { title: 'Other main' }],
    });
    const [main, otherMain] = JSON.parse(created.result.content[0].text);

    // Attaches to a task that already existed — the thing create_tasks can't do.
    const added = await server.callTool('add_subtask', {
      parentTaskId: main.id,
      title: 'Child',
      urgency: 'high',
      dueDate: '2030-01-15',
      billable: false,
      // A well-behaved client never sends this (the schema doesn't declare
      // it), but the no-time guardrail has to hold even if one did.
      hours: 5,
      minutes: 30,
    });
    assert.equal(added.result.isError, false);
    const child = JSON.parse(added.result.content[0].text);
    assert.equal(child.parentId, main.id);
    assert.equal(child.projectId, main.projectId);
    assert.equal(child.urgency, 'high');
    assert.equal(child.dueDate, '2030-01-15');
    assert.equal(child.billable, false);

    // Defaults match create_tasks' when omitted, and any depth works — the
    // parent doesn't have to be a top-level task.
    const grandchild = JSON.parse(
      (await server.callTool('add_subtask', { parentTaskId: child.id, title: 'Grandchild' })).result.content[0].text
    );
    assert.equal(grandchild.parentId, child.id);
    assert.equal(grandchild.urgency, 'normal');
    assert.equal(grandchild.billable, true);

    const body = await getBody();
    const mainNode = body.tasks.find((t) => t.id === main.id);
    assert.equal(mainNode.children[0].title, 'Child');
    assert.equal(mainNode.children[0].children[0].title, 'Grandchild');
    assert.equal(mainNode.children[0].ownMinutes, 0, 'add_subtask must never log time, even if sent hours/minutes');
    assert.equal(body.tasks.find((t) => t.id === otherMain.id).children.length, 0);

    // A done parent is refused, and nothing gets created under it.
    await server.callTool('complete_task', { taskId: otherMain.id });
    const refused = await server.callTool('add_subtask', { parentTaskId: otherMain.id, title: 'Too late' });
    assert.equal(refused.result.isError, true);
    assert.match(refused.result.content[0].text, /already done/);
    assert.equal((await getBody()).tasks.find((t) => t.id === otherMain.id).children.length, 0);

    // ...until it's actually reopened.
    await server.callTool('reopen_task', { taskId: otherMain.id });
    const afterReopen = await server.callTool('add_subtask', { parentTaskId: otherMain.id, title: 'Now fine' });
    assert.equal(afterReopen.result.isError, false);

    const missing = await server.callTool('add_subtask', { parentTaskId: 999999, title: 'Orphan' });
    assert.equal(missing.result.isError, true);

    const badUrgency = await server.callTool('add_subtask', { parentTaskId: main.id, title: 'X', urgency: 'someday' });
    assert.equal(badUrgency.result.isError, true);

    const blankTitle = await server.callTool('add_subtask', { parentTaskId: main.id, title: '   ' });
    assert.equal(blankTitle.result.isError, true);
  }));

test('MCP: complete_task ignores an hours/minutes argument even if a client sends one anyway', () =>
  withServer(async (server) => {
    await server.callTool('create_quest', { name: 'Guardrail Quest' });
    const created = await server.callTool('create_tasks', {
      questSlug: 'guardrail-quest',
      tasks: [{ title: 'Solo task' }],
    });
    const taskId = JSON.parse(created.result.content[0].text)[0].id;

    // A well-behaved client never sends this — the schema doesn't declare
    // it — but the guardrail has to hold even if one did.
    await server.callTool('complete_task', { taskId, hours: 5, minutes: 30 });

    const quest = await server.callTool('get_quest', { questSlug: 'guardrail-quest' });
    const body = JSON.parse(quest.result.content[0].text);
    assert.equal(body.tasks[0].ownMinutes, 0);
  }));

test('MCP: delete_quest refuses without an exact name match, succeeds with one', () =>
  withServer(async (server) => {
    await server.callTool('create_quest', { name: 'Protect Me' });

    const wrong = await server.callTool('delete_quest', { questSlug: 'protect-me', confirm: 'yes' });
    assert.equal(wrong.result.isError, true);

    const stillThere = await server.callTool('get_quest', { questSlug: 'protect-me' });
    assert.equal(stillThere.result.isError, false);

    const right = await server.callTool('delete_quest', { questSlug: 'protect-me', confirm: 'Protect Me' });
    assert.equal(right.result.isError, false);
  }));

test('MCP: archive_quest/unarchive_quest round-trip, ungated (no confirm), and list_quests hides archived by default', () =>
  withServer(async (server) => {
    await server.callTool('create_quest', { name: 'Archivable' });

    const list = await server.call('tools/list');
    const archiveSchema = list.result.tools.find((t) => t.name === 'archive_quest').inputSchema;
    const unarchiveSchema = list.result.tools.find((t) => t.name === 'unarchive_quest').inputSchema;
    // Reversible, so neither tool should demand the exact-name confirmation
    // delete_quest/delete_task require — that gate is specifically for
    // destructive, irreversible actions.
    assert.ok(!('confirm' in archiveSchema.properties));
    assert.ok(!('confirm' in unarchiveSchema.properties));

    const archived = await server.callTool('archive_quest', { questSlug: 'archivable' });
    assert.equal(archived.result.isError, false);
    assert.equal(JSON.parse(archived.result.content[0].text).status, 'archived');

    // list_quests with no status argument now excludes archived quests —
    // the same default change the tavern board's own fetch gets.
    const defaultList = await server.callTool('list_quests', {});
    assert.ok(!JSON.parse(defaultList.result.content[0].text).some((q) => q.slug === 'archivable'));

    const archivedList = await server.callTool('list_quests', { status: 'archived' });
    assert.ok(JSON.parse(archivedList.result.content[0].text).some((q) => q.slug === 'archivable'));

    const unarchived = await server.callTool('unarchive_quest', { questSlug: 'archivable' });
    assert.equal(unarchived.result.isError, false);
    assert.equal(JSON.parse(unarchived.result.content[0].text).status, 'active');

    const restoredList = await server.callTool('list_quests', {});
    assert.ok(JSON.parse(restoredList.result.content[0].text).some((q) => q.slug === 'archivable'));
  }));

test('MCP: set_quest_billing switches modes and preserves the other mode\'s amount', () =>
  withServer(async (server) => {
    await server.callTool('create_quest', { name: 'Billing Mode Quest', defaultRate: '80' });

    const flat = await server.callTool('set_quest_billing', {
      questSlug: 'billing-mode-quest',
      mode: 'flat',
      flatFee: '5000.00',
    });
    assert.equal(flat.result.isError, false);
    const flatBody = JSON.parse(flat.result.content[0].text);
    assert.equal(flatBody.billingMode, 'flat');
    assert.equal(flatBody.flatFeeCents, 500000);
    assert.equal(flatBody.defaultRateCents, 8000, 'the hourly rate must survive switching to flat');

    // A fresh quest, never switched to flat before — nothing to fall back
    // to, so this must actually fail rather than silently defaulting.
    await server.callTool('create_quest', { name: 'Never Priced Quest' });
    const missingFee = await server.callTool('set_quest_billing', {
      questSlug: 'never-priced-quest',
      mode: 'flat',
    });
    assert.equal(missingFee.result.isError, true);

    const backToHourly = await server.callTool('set_quest_billing', {
      questSlug: 'billing-mode-quest',
      mode: 'hourly',
    });
    const hourlyBody = JSON.parse(backToHourly.result.content[0].text);
    assert.equal(hourlyBody.billingMode, 'hourly');
    assert.equal(hourlyBody.defaultRateCents, 8000);
    assert.equal(hourlyBody.flatFeeCents, 500000, 'flipping back to hourly must not discard the flat fee');
  }));

test('MCP: add_lore (note/url only) and search_lore round-trip', () =>
  withServer(async (server) => {
    await server.callTool('create_quest', { name: 'Lore Quest' });

    const note = await server.callTool('add_lore', {
      questSlug: 'lore-quest',
      kind: 'note',
      title: 'Overheard requirement',
      note: 'needs webhook support',
    });
    assert.equal(note.result.isError, false);

    await server.callTool('add_lore', {
      questSlug: 'lore-quest',
      kind: 'url',
      title: 'Spec link',
      url: 'https://example.com/spec',
    });

    // add_lore has no file-kind path at all — not a rejected argument, no
    // such capability. The schema's kind enum is exactly ['note', 'url'].
    const list = await server.call('tools/list');
    const addLoreSchema = list.result.tools.find((t) => t.name === 'add_lore').inputSchema;
    assert.deepEqual(addLoreSchema.properties.kind.enum, ['note', 'url']);

    const found = await server.callTool('search_lore', { questSlug: 'lore-quest', query: 'webhook' });
    const results = JSON.parse(found.result.content[0].text);
    assert.deepEqual(results.map((r) => r.title), ['Overheard requirement']);

    const missingUrl = await server.callTool('add_lore', { questSlug: 'lore-quest', kind: 'url', title: 'x' });
    assert.equal(missingUrl.result.isError, true);
  }));

test('MCP: generate_invoice drafts only — refuses on an untimed completed task, never issues', () =>
  withServer(async (server) => {
    await server.callTool('create_quest', { name: 'Invoice Quest' });

    // No client, no time yet — should refuse, not guess.
    const noClient = await server.callTool('generate_invoice', { questSlug: 'invoice-quest' });
    assert.equal(noClient.result.isError, true);

    await server.callTool('link_quest_client', { questSlug: 'invoice-quest', name: 'Acme Corp' });

    // create_tasks completing a task via MCP never logs time (the Phase 2
    // guardrail) — so the very next thing that must happen is generate_invoice
    // refusing, proving the two guardrails compose correctly rather than
    // silently omitting the untimed work from the bill.
    await server.callTool('create_tasks', {
      questSlug: 'invoice-quest',
      tasks: [{ title: 'Feature work', completed: true }],
    });
    const untimed = await server.callTool('generate_invoice', { questSlug: 'invoice-quest' });
    assert.equal(untimed.result.isError, true);
    assert.match(untimed.result.content[0].text, /no time logged/);

    const unpaidBefore = await server.callTool('list_unpaid_invoices', {});
    assert.equal(unpaidBefore.result.content[0].text, 'No unpaid invoices.');
  }));

test('MCP: log_expense and generate_invoice succeed once there is something real to bill', () =>
  withServer(async (server) => {
    await server.callTool('create_quest', { name: 'Billable Quest', defaultRate: '90' });
    await server.callTool('link_quest_client', { questSlug: 'billable-quest', name: 'Acme Corp' });
    await server.callTool('log_expense', { questSlug: 'billable-quest', description: 'Hosting', amount: '10.00' });

    const draft = await server.callTool('generate_invoice', { questSlug: 'billable-quest' });
    assert.equal(draft.result.isError, false);
    const body = JSON.parse(draft.result.content[0].text);
    assert.equal(body.status, 'draft');
    assert.equal(body.number, null); // MCP can never produce anything beyond a draft
    assert.equal(body.subtotalCents, 1000); // just the expense — no time logged yet
  }));

test(
  'MCP: set_quest_features refuses generate_invoice/generate_contract/log_expense when the matching flag is off',
  () =>
    withServer(async (server) => {
      await server.callTool('create_quest', { name: 'Feature Flag Quest', defaultRate: '90' });
      await server.callTool('link_quest_client', { questSlug: 'feature-flag-quest', name: 'Acme Corp' });
      const created = await server.callTool('create_tasks', {
        questSlug: 'feature-flag-quest',
        tasks: [{ title: 'Billable work' }],
      });
      const taskId = JSON.parse(created.result.content[0].text)[0].id;
      await server.callTool('set_task_time', { taskId, hours: 1 });

      const off = await server.callTool('set_quest_features', {
        questSlug: 'feature-flag-quest',
        invoiceable: false,
        contractsEnabled: false,
        expensesEnabled: false,
      });
      assert.equal(off.result.isError, false);

      const invoiceRefusal = await server.callTool('generate_invoice', { questSlug: 'feature-flag-quest' });
      assert.equal(invoiceRefusal.result.isError, true);
      assert.match(invoiceRefusal.result.content[0].text, /turned off/);

      const contractRefusal = await server.callTool('generate_contract', {
        questSlug: 'feature-flag-quest',
        kind: 'flat',
        value: '1000.00',
        scopeDescription: 'x',
      });
      assert.equal(contractRefusal.result.isError, true);
      assert.match(contractRefusal.result.content[0].text, /turned off/);

      const expenseRefusal = await server.callTool('log_expense', {
        questSlug: 'feature-flag-quest',
        description: 'Hosting',
        amount: '10.00',
      });
      assert.equal(expenseRefusal.result.isError, true);
      assert.match(expenseRefusal.result.content[0].text, /turned off/);

      // A partial call re-enables just one — proves both the refusal was
      // really the flag (not something else broken) and that the ?? patch
      // reaches the database through the real server, not just core.
      await server.callTool('set_quest_features', { questSlug: 'feature-flag-quest', invoiceable: true });
      const invoiceNowWorks = await server.callTool('generate_invoice', { questSlug: 'feature-flag-quest' });
      assert.equal(invoiceNowWorks.result.isError, false);

      const contractStillOff = await server.callTool('generate_contract', {
        questSlug: 'feature-flag-quest',
        kind: 'flat',
        value: '1000.00',
        scopeDescription: 'x',
      });
      assert.equal(
        contractStillOff.result.isError,
        true,
        'contractsEnabled must still be off — the partial call only touched invoiceable'
      );
    })
);

test(
  'MCP: get_quest/list_quests expose the feature flags, and a single-flag set_quest_features call leaves the others alone',
  () =>
    withServer(async (server) => {
      await server.callTool('create_quest', { name: 'Readable Flags Quest' });

      const initial = JSON.parse(
        (await server.callTool('get_quest', { questSlug: 'readable-flags-quest' })).result.content[0].text
      );
      assert.equal(initial.invoiceable, true);
      assert.equal(initial.contractsEnabled, true);
      assert.equal(initial.expensesEnabled, true);

      await server.callTool('set_quest_features', { questSlug: 'readable-flags-quest', contractsEnabled: false });

      const updated = JSON.parse(
        (await server.callTool('get_quest', { questSlug: 'readable-flags-quest' })).result.content[0].text
      );
      assert.equal(updated.invoiceable, true, 'omitted flags must not be cleared');
      assert.equal(updated.contractsEnabled, false);
      assert.equal(updated.expensesEnabled, true);

      const list = JSON.parse((await server.callTool('list_quests', {})).result.content[0].text);
      assert.equal(list.find((q) => q.slug === 'readable-flags-quest').contractsEnabled, false);
    })
);

test('MCP: log_expense accepts an optional taxCategory, and rejects an invalid one', () =>
  withServer(async (server) => {
    await server.callTool('create_quest', { name: 'Category Quest' });

    const bad = await server.callTool('log_expense', {
      questSlug: 'category-quest',
      description: 'Domain renewal',
      amount: '20.00',
      taxCategory: 'not_a_real_category',
    });
    assert.equal(bad.result.isError, true);

    const good = await server.callTool('log_expense', {
      questSlug: 'category-quest',
      description: 'Domain renewal',
      amount: '20.00',
      taxCategory: 'office_expenses',
    });
    assert.equal(good.result.isError, false);
    const body = JSON.parse(good.result.content[0].text);
    assert.equal(body.taxCategory, 'office_expenses');
  }));

test('MCP: generate_tax_worksheet aggregates read-only, and never echoes business config back', () =>
  withServer(async (server) => {
    await server.callTool('create_quest', { name: 'Tax Quest' });
    await server.callTool('log_expense', {
      questSlug: 'tax-quest',
      description: 'Domain renewal',
      amount: '20.00',
      taxCategory: 'office_expenses',
    });

    const res = await server.callTool('generate_tax_worksheet', { year: new Date().getFullYear() });
    assert.equal(res.result.isError, false);
    const body = JSON.parse(res.result.content[0].text);

    // getWorksheetData() bundles business config in for the HTML renderer's
    // benefit — the handler must strip it before Claude ever sees it.
    assert.equal('business' in body, false);

    const office = body.expenseCategories.find((c) => c.key === 'office_expenses');
    assert.equal(office.totalCents, 2000);
    assert.equal(office.count, 1);
    assert.equal(body.totalExpensesCents, 2000);
  }));

test('MCP: generate_contract drafts only — flat and hourly both work, estimatedHours never affects billing', () =>
  withServer(async (server) => {
    await server.callTool('create_quest', { name: 'Contract Quest' });
    await server.callTool('link_quest_client', { questSlug: 'contract-quest', name: 'Acme Corp' });

    const flat = await server.callTool('generate_contract', {
      questSlug: 'contract-quest',
      kind: 'flat',
      value: '5000.00',
      estimatedHours: 40,
      scopeDescription: 'Build a booking portal.',
      expenses: [{ description: 'Domain renewal', amount: '15.00' }],
    });
    assert.equal(flat.result.isError, false);
    const flatBody = JSON.parse(flat.result.content[0].text);
    assert.equal(flatBody.status, 'draft');
    assert.equal(flatBody.valueCents, 500000);
    assert.equal(flatBody.estimatedHours, 40);

    const badExpense = await server.callTool('generate_contract', {
      questSlug: 'contract-quest',
      kind: 'flat',
      value: '5000.00',
      scopeDescription: 'Build a booking portal.',
      expenses: [{ description: 'Bad', amount: '0.00' }],
    });
    assert.equal(badExpense.result.isError, true);

    const missingCap = await server.callTool('generate_contract', {
      questSlug: 'contract-quest',
      kind: 'hourly',
      rate: '100.00',
      scopeDescription: 'Ongoing support.',
    });
    assert.equal(missingCap.result.isError, true); // hourly requires maxHours

    const hourly = await server.callTool('generate_contract', {
      questSlug: 'contract-quest',
      kind: 'hourly',
      rate: '100.00',
      maxHours: 20,
      scopeDescription: 'Ongoing support.',
    });
    assert.equal(hourly.result.isError, false);

    // No finalize/delete tool exists for Claude to reach for — the draft
    // just sits there until a human acts on it in the tavern UI.
    const list = await server.call('tools/list');
    assert.ok(!list.result.tools.some((t) => t.name === 'finalize_contract'));
  }));

// ------------------------------------------------- invoices: lookups + drafting

function toolJson(res) {
  assert.equal(res.result.isError, false, res.result.content?.[0]?.text);
  return JSON.parse(res.result.content[0].text);
}

test('MCP: a client invoice is drafted, read back by list_invoices/get_invoice, and discarded without losing the time', () =>
  withServer(async (server) => {
    // Acme: Alpha ($100/hr, 2h + a $10 expense), Beta ($50/hr, 1h30m) and
    // Delta, a $500 flat-fee quest with no time at all. Other Co: Gamma, which
    // must stay out of Acme's invoice.
    await server.callTool('create_quest', { name: 'Alpha', defaultRate: '100' });
    await server.callTool('link_quest_client', { questSlug: 'alpha', name: 'Acme Corp' });
    const acme = toolJson(await server.callTool('list_clients', {}))[0];
    await server.callTool('create_quest', { name: 'Beta', defaultRate: '50' });
    await server.callTool('link_quest_client', { questSlug: 'beta', clientId: acme.id });
    await server.callTool('create_quest', { name: 'Delta' });
    await server.callTool('link_quest_client', { questSlug: 'delta', clientId: acme.id });
    await server.callTool('set_quest_billing', { questSlug: 'delta', mode: 'flat', flatFee: '500.00' });
    await server.callTool('create_quest', { name: 'Gamma', defaultRate: '100' });
    await server.callTool('link_quest_client', { questSlug: 'gamma', name: 'Other Co' });

    const timeOn = async (questSlug, title, args) => {
      const created = toolJson(await server.callTool('create_tasks', { questSlug, tasks: [{ title }] }));
      await server.callTool('set_task_time', { taskId: created[0].id, ...args });
    };
    await timeOn('alpha', 'Build', { hours: 2 });
    await timeOn('beta', 'Design', { hours: 1, minutes: 30 });
    await timeOn('gamma', 'Elsewhere', { hours: 1 });
    await server.callTool('log_expense', { questSlug: 'alpha', description: 'Hosting', amount: '10.00' });

    // Nothing to read yet.
    assert.equal((await server.callTool('list_invoices', {})).result.content[0].text, 'No invoices match.');

    const draft = toolJson(await server.callTool('generate_client_invoice', { clientId: acme.id, itemizeTasks: true }));
    assert.equal(draft.status, 'draft');
    assert.equal(draft.scope, 'client');
    assert.equal(draft.number, null, 'MCP can never produce a numbered invoice');
    assert.equal(draft.clientName, 'Acme Corp');
    assert.deepEqual(draft.quests.map((q) => q.name), ['Alpha', 'Beta', 'Delta']);
    assert.equal(draft.subtotalCents, 20000 + 7500 + 1000 + 50000);
    assert.deepEqual(
      draft.lines.map((l) => [l.description, l.level, l.minutes, l.amountCents]),
      // [description, level, minutes, amountCents]: each quest's line, its
      // itemized major tasks beneath, and its expenses named for the quest.
      [
        ['Alpha', 0, 120, 20000],
        ['Build', 1, 120, 0],
        ['Hosting (Alpha)', 0, null, 1000],
        ['Beta', 0, 90, 7500],
        ['Design', 1, 90, 0],
        ['Delta — project fee', 0, null, 50000],
      ]
    );
    assert.deepEqual(draft.skippedQuests, []);
    // The anchor column is storage, not an answer to "which quest" — it must not leak as one.
    assert.ok(!('projectId' in draft) && !('filePath' in draft));

    // list_invoices: by client, by each covered quest, not by an uncovered one, and by status.
    const byClient = toolJson(await server.callTool('list_invoices', { clientId: acme.id }));
    assert.deepEqual(byClient.map((i) => i.id), [draft.id]);
    assert.ok(!('lines' in byClient[0]), 'the list is summaries; lines come from get_invoice');
    for (const slug of ['alpha', 'beta']) {
      assert.deepEqual(toolJson(await server.callTool('list_invoices', { questSlug: slug })).map((i) => i.id), [draft.id]);
    }
    assert.equal((await server.callTool('list_invoices', { questSlug: 'gamma' })).result.content[0].text, 'No invoices match.');
    assert.equal((await server.callTool('list_invoices', { status: 'issued' })).result.content[0].text, 'No invoices match.');
    assert.equal(toolJson(await server.callTool('list_invoices', { status: 'draft' })).length, 1);

    // get_invoice returns the same invoice with its lines.
    const detail = toolJson(await server.callTool('get_invoice', { invoiceId: draft.id }));
    assert.equal(detail.id, draft.id);
    assert.equal(detail.lines.length, draft.lines.length);

    // The time and the expense were marked billed, so a second ask finds nothing.
    const again = await server.callTool('generate_client_invoice', { clientId: acme.id });
    assert.equal(again.result.isError, true);
    assert.match(again.result.content[0].text, /nothing to invoice/);

    // Discarding the draft hands both back: the same invoice can be drafted again.
    const discarded = await server.callTool('delete_draft_invoice', { invoiceId: draft.id });
    assert.equal(discarded.result.isError, false);
    assert.match(discarded.result.content[0].text, /unbilled again/);
    assert.equal((await server.callTool('list_invoices', {})).result.content[0].text, 'No invoices match.');
    const redone = toolJson(await server.callTool('generate_client_invoice', { clientId: acme.id }));
    assert.equal(redone.subtotalCents, draft.subtotalCents);
    assert.ok(!redone.lines.some((l) => l.level === 1), 'itemizeTasks defaults to off');
  }));

test('MCP: the invoice lookups and generate_client_invoice reject bad arguments instead of guessing', () =>
  withServer(async (server) => {
    const text = (res) => res.result.content[0].text;
    for (const [name, args, message] of [
      ['list_invoices', { clientId: 'abc' }, /clientId must be an integer/],
      ['list_invoices', { clientId: 999 }, /no client with id 999/],
      ['list_invoices', { questSlug: 'nope' }, /no quest with slug "nope"/],
      ['list_invoices', { status: 'bogus' }, /status/],
      ['get_invoice', { invoiceId: 999 }, /no invoice with id 999/],
      ['get_invoice', { invoiceId: '1' }, /invoiceId must be an integer/],
      ['generate_client_invoice', { clientId: 999 }, /no client with id 999/],
      ['generate_client_invoice', {}, /clientId must be an integer/],
      ['delete_draft_invoice', { invoiceId: 999 }, /no invoice with id 999/],
      ['delete_draft_invoice', {}, /invoiceId must be an integer/],
    ]) {
      const res = await server.callTool(name, args);
      assert.equal(res.result.isError, true, `${name} ${JSON.stringify(args)} should be refused`);
      assert.match(text(res), message, `${name} ${JSON.stringify(args)}`);
    }

    // A client with no quests yet is a refusal that says so, not an empty invoice.
    await server.callTool('create_quest', { name: 'Lonely' });
    await server.callTool('link_quest_client', { questSlug: 'lonely', name: 'No Time Co' });
    const clientsList = toolJson(await server.callTool('list_clients', {}));
    const noTime = await server.callTool('generate_client_invoice', { clientId: clientsList[0].id });
    assert.equal(noTime.result.isError, true);
    assert.match(text(noTime), /nothing to invoice/);
  }));

test('MCP: generate_client_invoice names every quest at fault in one refusal and bills none of them', () =>
  withServer(async (server) => {
    await server.callTool('create_quest', { name: 'Fine', defaultRate: '100' });
    await server.callTool('link_quest_client', { questSlug: 'fine', name: 'Acme Corp' });
    const acme = toolJson(await server.callTool('list_clients', {}))[0];
    await server.callTool('create_quest', { name: 'Broken', defaultRate: '100' });
    await server.callTool('link_quest_client', { questSlug: 'broken', clientId: acme.id });

    const fine = toolJson(await server.callTool('create_tasks', { questSlug: 'fine', tasks: [{ title: 'Timed' }] }));
    await server.callTool('set_task_time', { taskId: fine[0].id, hours: 1 });
    // A completed major task with no time logged — MCP completion never logs time.
    await server.callTool('create_tasks', { questSlug: 'broken', tasks: [{ title: 'Untimed work', completed: true }] });

    const refused = await server.callTool('generate_client_invoice', { clientId: acme.id });
    assert.equal(refused.result.isError, true);
    assert.match(refused.result.content[0].text, /"Broken"/);
    assert.match(refused.result.content[0].text, /no time logged/);
    assert.doesNotMatch(refused.result.content[0].text, /"Fine"/);
    // Nothing was written, so "Fine"'s time is still there to bill.
    assert.equal((await server.callTool('list_invoices', {})).result.content[0].text, 'No invoices match.');
  }));

// delete_draft_invoice is the one MCP tool that removes an invoice. These run
// the handler in-process so each status can be put in place with the same core
// calls the tavern UI makes — the MCP server has no way to issue, pay or void
// anything, which is the point.

function invoiceTool(name) {
  return TOOLS.find((t) => t.name === name);
}

function draftReadyDb() {
  const db = testDb();
  const client = clients.createClient(db, { name: 'Acme Corp' });
  const quest = quests.linkQuestClient(
    db,
    quests.createQuest(db, { name: 'Alpha', defaultRateCents: 10000 }).id,
    client.id
  );
  const task = tasks.createTask(db, { projectId: quest.id, title: 'Build' });
  tasks.completeTask(db, task.id, { minutes: 60 });
  return { db, client, quest };
}

const stampedTime = (db) => db.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE invoice_id IS NOT NULL').get().n;
const invoiceRows = (db) => db.prepare('SELECT COUNT(*) AS n FROM invoices').get().n;

test(
  'delete_draft_invoice: discards a generated draft (quest or client) and un-bills its time and expenses',
  withBusinessConfig(() => {
    const { db, client, quest } = draftReadyDb();
    expenses.logExpense(db, quest.id, { description: 'Hosting', amountCents: 1000 });

    for (const make of [
      () => invoices.createDraftInvoice(db, quest),
      () => invoices.createDraftClientInvoice(db, client),
    ]) {
      const draft = make();
      assert.equal(stampedTime(db), 1);
      const message = invoiceTool('delete_draft_invoice').handler(db, { invoiceId: draft.id });
      assert.match(message, /Discarded the draft invoice for Acme Corp/);
      assert.match(message, /Alpha/);
      assert.equal(invoiceRows(db), 0);
      assert.equal(stampedTime(db), 0, 'the time is unbilled again');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM expenses WHERE invoice_id IS NOT NULL').get().n, 0);
    }
  })
);

test(
  'delete_draft_invoice: refuses an issued, paid or void invoice, leaving it and its billed time alone',
  withBusinessConfig(() => {
    const { db, quest } = draftReadyDb();
    const run = (id) => invoiceTool('delete_draft_invoice').handler(db, { invoiceId: id });

    const issued = invoices.issueInvoice(db, invoices.createDraftInvoice(db, quest).id);
    assert.throws(() => run(issued.id), (e) => e instanceof ValidationError && /is issued, not a draft/.test(e.message));
    assert.equal(invoices.getInvoice(db, issued.id).status, 'issued');
    assert.equal(stampedTime(db), 1, 'issued time stays billed');

    invoices.markPaid(db, issued.id, {});
    assert.throws(() => run(issued.id), (e) => e instanceof ValidationError && /is paid, not a draft/.test(e.message));

    // A void invoice's number is spent for good; it is no more deletable than a paid one.
    const task = tasks.createTask(db, { projectId: quest.id, title: 'More' });
    tasks.completeTask(db, task.id, { minutes: 30 });
    const second = invoices.issueInvoice(db, invoices.createDraftInvoice(db, quest).id);
    invoices.voidInvoice(db, second.id);
    assert.throws(() => run(second.id), (e) => e instanceof ValidationError && /is void, not a draft/.test(e.message));

    assert.equal(invoiceRows(db), 2, 'both records survive');
  })
);

test(
  'delete_draft_invoice: refuses an uploaded invoice at every status, though core would delete one',
  withBusinessConfig(() => {
    const { db, quest } = draftReadyDb();
    const run = (id) => invoiceTool('delete_draft_invoice').handler(db, { invoiceId: id });
    const upload = (externalNumber) =>
      invoices.createUploadedInvoice(db, quest, {
        file: { data: Buffer.from('pdf bytes'), originalFilename: `${externalNumber}.pdf` },
        externalNumber,
        issueDate: '2026-06-01',
        subtotalCents: 50000,
      });

    const first = upload('EXT-1');
    assert.equal(first.status, 'issued');
    assert.throws(() => run(first.id), (e) => e instanceof ValidationError && /outside Turnbase/.test(e.message));
    assert.ok(invoices.getInvoice(db, first.id), 'the uploaded record is still there');

    const second = upload('EXT-2');
    invoices.markPaid(db, second.id, {});
    assert.throws(() => run(second.id), (e) => e instanceof ValidationError && /outside Turnbase/.test(e.message));
    assert.equal(invoiceRows(db), 2);

    // The reason the handler checks at all: core removes an uploaded invoice without being asked twice.
    invoices.deleteInvoice(db, first.id);
    assert.equal(invoiceRows(db), 1);
  })
);

test(
  'delete_draft_invoice / get_invoice / generate_client_invoice: a missing or non-integer id is refused by the handler itself',
  withBusinessConfig(() => {
    const { db } = draftReadyDb();
    const call = (name, args) => () => invoiceTool(name).handler(db, args);
    assert.throws(call('delete_draft_invoice', { invoiceId: 999 }), NotFoundError);
    assert.throws(call('delete_draft_invoice', { invoiceId: 1.5 }), ValidationError);
    assert.throws(call('get_invoice', { invoiceId: 999 }), NotFoundError);
    assert.throws(call('generate_client_invoice', { clientId: 999 }), NotFoundError);
    assert.throws(call('generate_client_invoice', { clientId: '1' }), ValidationError);
  })
);

test(
  'generate_client_invoice: a non-boolean itemizeTasks is refused rather than coerced',
  withBusinessConfig(() => {
    const { db, client } = draftReadyDb();
    assert.throws(
      () => invoiceTool('generate_client_invoice').handler(db, { clientId: client.id, itemizeTasks: 'yes' }),
      ValidationError
    );
    assert.equal(invoiceRows(db), 0);
    assert.equal(stampedTime(db), 0, 'a refused call bills nothing');
  })
);

test('MCP: an unknown method is a JSON-RPC error, not a crash', () =>
  withServer(async (server) => {
    const res = await server.call('not/a/real/method');
    assert.equal(res.error.code, -32601);
  }));

test('MCP: follows the active profile, and picks up a mid-process switch on the next tools/call', () =>
  withProfileServer(
    async (root) => {
      await profiles.createProfile(root, { name: 'alpha', password: 'alpha-pass' });
      await profiles.createProfile(root, { name: 'beta', password: 'beta-pass' });
      // alpha is auto-activated as the first profile created — the same
      // state bin/turnbase.js's resolveActiveProfileForMcp() would see at
      // real startup.
    },
    async (server, root) => {
      const created = await server.callTool('create_quest', { name: 'Alpha Quest' });
      assert.equal(created.result.isError, false);

      const alphaList = JSON.parse((await server.callTool('list_quests', {})).result.content[0].text);
      assert.deepEqual(
        alphaList.map((q) => q.name),
        ['Alpha Quest']
      );

      // Flip the registry directly, the same effect a login in the
      // browser has — no server restart.
      profiles.setActiveProfile(root, 'beta');

      const betaList = JSON.parse((await server.callTool('list_quests', {})).result.content[0].text);
      assert.deepEqual(betaList, [], "beta's dataset is separate — it must not see alpha's quest");

      const createdInBeta = await server.callTool('create_quest', { name: 'Beta Quest' });
      assert.equal(createdInBeta.result.isError, false);
      const betaListAfter = JSON.parse((await server.callTool('list_quests', {})).result.content[0].text);
      assert.deepEqual(
        betaListAfter.map((q) => q.name),
        ['Beta Quest']
      );

      // Switching back must not have lost or mixed anything into alpha's data.
      profiles.setActiveProfile(root, 'alpha');
      const alphaListAfter = JSON.parse((await server.callTool('list_quests', {})).result.content[0].text);
      assert.deepEqual(
        alphaListAfter.map((q) => q.name),
        ['Alpha Quest']
      );
    }
  ));

test('MCP: refuses to start with no profiles at all, rather than falling back to a legacy path', async () => {
  const xdgDataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'turnbase-mcp-no-profile-test-'));
  try {
    const env = { ...process.env, XDG_DATA_HOME: xdgDataHome };
    delete env.TURNBASE_DATA_DIR;
    const proc = spawn(process.execPath, [SERVER_PATH], { env, stdio: ['pipe', 'pipe', 'pipe'] });

    let stderr = '';
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    const [code] = await new Promise((resolve) => proc.once('exit', (c, signal) => resolve([c, signal])));
    assert.equal(code, 1);
    assert.match(stderr, /no active profile to operate on/);
  } finally {
    fs.rmSync(xdgDataHome, { recursive: true, force: true });
  }
});
