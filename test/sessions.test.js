'use strict';

// Entirely synthetic fixtures — never anyone's real ~/.claude/projects/.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findProjectSessions } = require('../src/core/sessions');

function makeFixtureProjectsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'turnbase-sessions-test-'));
}

function writeTranscript(projectsDir, projectDirName, sessionId, lines) {
  const dir = path.join(projectsDir, projectDirName);
  fs.mkdirSync(dir, { recursive: true });
  const content = `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`;
  fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), content);
}

test('findProjectSessions: matches on cwd, not on directory naming', () => {
  const projectsDir = makeFixtureProjectsDir();
  try {
    // Deliberately unrelated folder name — matching must not depend on
    // reverse-engineering how Claude Code names these directories.
    writeTranscript(projectsDir, 'some-opaque-encoded-name', 'session-a', [
      { type: 'user', cwd: '/home/alice/Projects/widget' },
      { type: 'ai-title', aiTitle: 'Building the widget' },
    ]);
    writeTranscript(projectsDir, 'another-folder', 'session-b', [
      { type: 'user', cwd: '/home/alice/Projects/other-thing' },
    ]);

    const results = findProjectSessions('/home/alice/Projects/widget', { claudeProjectsDir: projectsDir });
    assert.equal(results.length, 1);
    assert.equal(results[0].sessionId, 'session-a');
    assert.equal(results[0].title, 'Building the widget');
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
  }
});

test('findProjectSessions: a session with no ai-title yet is returned with title: null, not dropped', () => {
  const projectsDir = makeFixtureProjectsDir();
  try {
    writeTranscript(projectsDir, 'p', 'no-title-session', [{ type: 'user', cwd: '/home/alice/Projects/widget' }]);

    const results = findProjectSessions('/home/alice/Projects/widget', { claudeProjectsDir: projectsDir });
    assert.equal(results.length, 1);
    assert.equal(results[0].title, null);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
  }
});

test('findProjectSessions: sorts most-recently-active first', () => {
  const projectsDir = makeFixtureProjectsDir();
  try {
    writeTranscript(projectsDir, 'p', 'older', [{ cwd: '/home/alice/Projects/widget' }]);
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(projectsDir, 'p', 'older.jsonl'), past, past);

    writeTranscript(projectsDir, 'p', 'newer', [{ cwd: '/home/alice/Projects/widget' }]);

    const results = findProjectSessions('/home/alice/Projects/widget', { claudeProjectsDir: projectsDir });
    assert.deepEqual(results.map((r) => r.sessionId), ['newer', 'older']);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
  }
});

test('findProjectSessions: ignores non-.jsonl files and malformed lines without crashing', () => {
  const projectsDir = makeFixtureProjectsDir();
  try {
    const dir = path.join(projectsDir, 'p');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'README.md'), 'not a transcript');
    fs.writeFileSync(
      path.join(dir, 'messy.jsonl'),
      `not json at all\n${JSON.stringify({ cwd: '/home/alice/Projects/widget' })}\n`
    );

    const results = findProjectSessions('/home/alice/Projects/widget', { claudeProjectsDir: projectsDir });
    assert.equal(results.length, 1);
    assert.equal(results[0].sessionId, 'messy');
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
  }
});

test('findProjectSessions: returns an empty array when the projects dir does not exist', () => {
  const results = findProjectSessions('/home/alice/Projects/widget', {
    claudeProjectsDir: '/nonexistent/definitely-not-here',
  });
  assert.deepEqual(results, []);
});
