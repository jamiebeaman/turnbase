#!/usr/bin/env node
'use strict';

// Hand-rolled MCP server: newline-delimited JSON-RPC 2.0 over stdin/stdout.
// No SDK — the wire surface needed here (initialize, tools/list, tools/call,
// plus acking notifications/initialized) is small and stable enough that
// the dependency isn't worth it, matching the zero-npm-dependency approach
// everywhere else in this project.
//
// Nothing but JSON-RPC response lines ever goes to stdout — that stream
// *is* the protocol. All logging goes to stderr via console.error.

const readline = require('node:readline');
const { openDb } = require('../src/core/db');
const { resolvePaths, resolveProfileRoot } = require('../src/core/paths');
const profiles = require('../src/core/profiles');
const { TOOLS } = require('./tools');

function respond(message) {
  if (message === null) return; // a notification: JSON-RPC requires no response at all
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

function handleInitialize(params) {
  return {
    // Echoing back whatever the client asked for (rather than declaring a
    // fixed version here) means this always agrees with whatever version
    // the actual client — Claude Code — supports, without this file needing
    // to track the spec's version history.
    protocolVersion: params?.protocolVersion || '2024-11-05',
    capabilities: { tools: {} },
    serverInfo: { name: 'turnbase', version: '0.9.0' },
  };
}

/**
 * Runs one tool call. Tool-execution failures (bad input, "no such quest") -
 * become a normal result with isError: true, per the MCP convention that
 * distinguishes "the tool ran and reported a problem" from a protocol-level
 * error — that's what lets the model see the message and adjust, rather
 * than the call just failing outright. A TurnbaseError's .message is
 * already written for a human (see core/errors.js callers), so it's used
 * directly rather than wrapped.
 */
function callTool(db, name, args) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) {
    return { content: [{ type: 'text', text: `no such tool: "${name}"` }], isError: true };
  }
  try {
    const result = tool.handler(db, args || {});
    const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
    return { content: [{ type: 'text', text }], isError: false };
  } catch (err) {
    return { content: [{ type: 'text', text: err.message }], isError: true };
  }
}

/** Returns the JSON-RPC response object to send, or null for a notification. */
function dispatch(db, message) {
  const { id, method, params } = message;

  switch (method) {
    case 'initialize':
      return { id, result: handleInitialize(params) };

    case 'notifications/initialized':
      return null;

    case 'tools/list':
      return {
        id,
        result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) },
      };

    case 'tools/call':
      return { id, result: callTool(db, params?.name, params?.arguments) };

    default:
      if (id === undefined) return null; // an unknown notification: nothing to do, nothing to report
      return { id, error: { code: -32601, message: `method not found: ${method}` } };
  }
}

/**
 * Sets TURNBASE_DATA_DIR to the active profile's folder before anything
 * opens a database, same as bin/turnbase.js's resolveActiveProfile() (see
 * profiles.resolveActiveProfileDataDir's doc comment for why the decision
 * itself is shared but the reporting isn't). Registration is a manual
 * `claude mcp add ... -- node mcp/server.js` with no env, so there's no
 * per-registration place to pass a profile — this is the only chance to
 * pick one. Refuses rather than guessing, same reasoning as the CLI: this
 * app's whole design assumes exactly one profile is active per process.
 */
function resolveActiveProfileForMcp(root) {
  const { dataDir, reason } = profiles.resolveActiveProfileDataDir(root, resolvePaths().dbPath);
  if (reason) {
    console.error(
      `turnbase mcp: no active profile to operate on (${reason}). Run \`turnbase profile list\`, ` +
        '`turnbase profile use <name>`, or `turnbase profile migrate <name>` from a terminal first.'
    );
    process.exit(1);
  }
  process.env.TURNBASE_DATA_DIR = dataDir;
}

/**
 * Re-checks the registry before every tools/call and swaps `context.db` if
 * the active profile has changed since the last check — a login in the
 * browser that switches profiles would otherwise leave this long-lived MCP
 * process writing to the OLD profile until it's restarted, exactly the
 * test-vs-real mix-up profiles exist to prevent. One readFileSync of a
 * small JSON file per tool call is a fair price for that guarantee.
 * Skipped entirely when TURNBASE_DATA_DIR is set — see main().
 */
function refreshActiveProfile(context, root) {
  const activeProfile = profiles.readRegistry(root).activeProfile;
  if (activeProfile === context.activeProfile) return;
  context.db.close();
  process.env.TURNBASE_DATA_DIR = profiles.profileDataDir(root, activeProfile);
  context.db = openDb();
  context.activeProfile = activeProfile;
}

function main() {
  // TURNBASE_DATA_DIR set is the same "skip profiles entirely, use exactly
  // this one folder" escape hatch every other entry point respects — most
  // importantly, this is how test/mcp.test.js isolates each test's server.
  const bypassProfiles = Boolean(process.env.TURNBASE_DATA_DIR);
  const root = resolveProfileRoot();
  if (!bypassProfiles) resolveActiveProfileForMcp(root);

  const context = {
    db: openDb(),
    activeProfile: bypassProfiles ? null : profiles.readRegistry(root).activeProfile,
  };
  const rl = readline.createInterface({ input: process.stdin, terminal: false });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      respond({ id: null, error: { code: -32700, message: 'parse error' } });
      return;
    }

    try {
      if (!bypassProfiles && message.method === 'tools/call') {
        refreshActiveProfile(context, root);
      }
      respond(dispatch(context.db, message));
    } catch (err) {
      // Reaching here means a bug in dispatch()/routing itself, not a tool
      // failure — callTool() already turns those into isError:true results
      // rather than throwing. Worth logging loudly; the client only gets a
      // generic message.
      console.error(err);
      respond({ id: message.id, error: { code: -32603, message: 'internal error' } });
    }
  });

  const shutdown = () => {
    context.db.close();
    process.exit(0);
  };
  rl.on('close', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
