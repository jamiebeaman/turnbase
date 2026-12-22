'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

function defaultProjectsDir() {
  return path.join(os.homedir(), '.claude', 'projects');
}

/**
 * Reads one transcript file looking for two things: does any line's `cwd`
 * match `targetDir`, and if so, its `ai-title` record (if the session got
 * one — very short sessions might not). Matching on the actual `cwd` field
 * every line already carries, rather than trying to reverse-engineer how
 * Claude Code names the per-project directory under
 * ~/.claude/projects/ — that encoding isn't a documented contract, and
 * guessing it wrong would silently miss real sessions instead of erroring.
 * Stops early once both are found; a session with no ai-title means
 * reading the whole file, since there's nothing to stop early for.
 */
function inspectTranscript(filePath, targetDir) {
  const content = fs.readFileSync(filePath, 'utf8');
  let matchesCwd = false;
  let aiTitle = null;

  for (const line of content.split('\n')) {
    if (!line) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue; // a partially-written or corrupted line shouldn't abort the scan
    }
    if (!matchesCwd && record.cwd === targetDir) matchesCwd = true;
    if (aiTitle === null && record.type === 'ai-title' && typeof record.aiTitle === 'string') {
      aiTitle = record.aiTitle;
    }
    if (matchesCwd && aiTitle !== null) break;
  }

  return { matchesCwd, aiTitle };
}

/**
 * Finds Claude Code sessions whose working directory was `localDir` — for
 * the MCP tool `find_project_sessions`, a filtered "/resume" scoped to one
 * quest. Read-only: this never writes anything under ~/.claude/, and never
 * touches a session's actual message content, only the `cwd` and
 * `ai-title` records every transcript already carries. A session without
 * a title yet is still returned (title: null) rather than dropped, so a
 * very recent/short session doesn't just silently disappear.
 */
function findProjectSessions(localDir, { claudeProjectsDir = defaultProjectsDir() } = {}) {
  const targetDir = path.resolve(localDir);
  const results = [];

  if (!fs.existsSync(claudeProjectsDir)) return results;

  for (const projectDir of fs.readdirSync(claudeProjectsDir)) {
    const projectPath = path.join(claudeProjectsDir, projectDir);
    let entries;
    try {
      entries = fs.readdirSync(projectPath);
    } catch {
      continue; // not actually a directory, or unreadable — skip, don't fail the whole scan
    }

    for (const entry of entries) {
      if (!entry.endsWith('.jsonl')) continue;
      const filePath = path.join(projectPath, entry);

      let stat;
      try {
        stat = fs.statSync(filePath);
      } catch {
        continue;
      }

      const { matchesCwd, aiTitle } = inspectTranscript(filePath, targetDir);
      if (!matchesCwd) continue;

      results.push({
        sessionId: path.basename(entry, '.jsonl'),
        title: aiTitle,
        lastActiveAt: stat.mtime.toISOString(),
      });
    }
  }

  results.sort((a, b) => (a.lastActiveAt < b.lastActiveAt ? 1 : -1)); // most recent first
  return results;
}

module.exports = { findProjectSessions, defaultProjectsDir };
