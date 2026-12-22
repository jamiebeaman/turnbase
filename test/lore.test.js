'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { testDb } = require('./fixtures');
const quests = require('../src/core/quests');
const lore = require('../src/core/lore');
const { ValidationError, NotFoundError } = require('../src/core/errors');

// addLore writes uploaded file bytes to disk (under paths.loreDir), so
// these tests point TURNBASE_DATA_DIR at a fresh temp dir per test rather
// than the real one — restored afterwards regardless of pass/fail.
function withTempDataDir(fn) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnbase-lore-test-'));
    const previous = process.env.TURNBASE_DATA_DIR;
    process.env.TURNBASE_DATA_DIR = dir;
    try {
      await fn();
    } finally {
      if (previous === undefined) delete process.env.TURNBASE_DATA_DIR;
      else process.env.TURNBASE_DATA_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function makeQuest(db, name = 'Lore Quest') {
  return quests.createQuest(db, { name });
}

test(
  'addLore: note kind requires a note, url kind requires a url',
  withTempDataDir(() => {
    const db = testDb();
    const quest = makeQuest(db);
    assert.throws(() => lore.addLore(db, quest, { kind: 'note', title: 'x' }), ValidationError);
    assert.throws(() => lore.addLore(db, quest, { kind: 'url', title: 'x' }), ValidationError);
    assert.throws(() => lore.addLore(db, quest, { kind: 'nonsense', title: 'x' }), ValidationError);
    assert.throws(() => lore.addLore(db, quest, { kind: 'note', title: '', note: 'x' }), ValidationError);
  })
);

test(
  'addLore: note and url kinds store the right fields, nothing file-related',
  withTempDataDir(() => {
    const db = testDb();
    const quest = makeQuest(db);

    const note = lore.addLore(db, quest, { kind: 'note', title: 'Call notes', note: 'wants SSO' });
    assert.equal(note.kind, 'note');
    assert.equal(note.note, 'wants SSO');
    assert.equal(note.filePath, null);

    const url = lore.addLore(db, quest, { kind: 'url', title: 'Spec', url: 'https://example.com/spec' });
    assert.equal(url.kind, 'url');
    assert.equal(url.url, 'https://example.com/spec');
    assert.equal(url.filePath, null);
  })
);

test(
  'addLore: file kind writes content-hashed bytes to disk and resolveLoreFilePath finds them',
  withTempDataDir(() => {
    const db = testDb();
    const quest = makeQuest(db);

    const entry = lore.addLore(db, quest, {
      kind: 'file',
      title: 'Requirements',
      file: { data: Buffer.from('pdf-ish bytes'), originalFilename: 'reqs.pdf', mimeType: 'application/pdf' },
    });

    assert.equal(entry.originalFilename, 'reqs.pdf');
    assert.equal(entry.mimeType, 'application/pdf');
    assert.equal(entry.sizeBytes, 13);

    const absolutePath = lore.resolveLoreFilePath(entry);
    assert.ok(fs.existsSync(absolutePath));
    assert.equal(fs.readFileSync(absolutePath, 'utf8'), 'pdf-ish bytes');
    assert.match(absolutePath, /\.pdf$/);
  })
);

test(
  'addLore: re-adding identical file content reuses the same on-disk file',
  withTempDataDir(() => {
    const db = testDb();
    const quest = makeQuest(db);
    const data = Buffer.from('identical content');

    const first = lore.addLore(db, quest, { kind: 'file', title: 'First', file: { data, originalFilename: 'a.txt' } });
    const second = lore.addLore(db, quest, {
      kind: 'file',
      title: 'Second (different metadata)',
      file: { data, originalFilename: 'b.txt' }, // same bytes, different original name
    });

    assert.equal(first.filePath, second.filePath); // same content -> same stored path
    const dir = path.dirname(lore.resolveLoreFilePath(first));
    assert.equal(fs.readdirSync(dir).length, 1); // only one file actually on disk
  })
);

test(
  'resolveLoreFilePath: null for note/url kinds',
  withTempDataDir(() => {
    const db = testDb();
    const quest = makeQuest(db);
    const note = lore.addLore(db, quest, { kind: 'note', title: 'x', note: 'y' });
    assert.equal(lore.resolveLoreFilePath(note), null);
  })
);

test(
  'deleteLore: removes the row and its FTS entry, 404s on a missing id, leaves the file on disk',
  withTempDataDir(() => {
    const db = testDb();
    const quest = makeQuest(db);
    const entry = lore.addLore(db, quest, {
      kind: 'file',
      title: 'Doomed',
      file: { data: Buffer.from('x'), originalFilename: 'x.txt' },
    });
    const absolutePath = lore.resolveLoreFilePath(entry);

    lore.deleteLore(db, entry.id);

    assert.equal(lore.getLore(db, entry.id), null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM lore_fts WHERE rowid = ?').get(entry.id).n, 0);
    assert.ok(fs.existsSync(absolutePath), 'the file itself is deliberately left on disk');
    assert.throws(() => lore.deleteLore(db, entry.id), NotFoundError);
  })
);

test(
  'searchLore: finds by title or note text, empty query lists everything, no match returns []',
  withTempDataDir(() => {
    const db = testDb();
    const quest = makeQuest(db);
    lore.addLore(db, quest, { kind: 'note', title: 'Client call', note: 'they want SSO support' });
    lore.addLore(db, quest, { kind: 'url', title: 'Design inspiration', url: 'https://example.com' });

    assert.deepEqual(
      lore.searchLore(db, { projectId: quest.id, query: 'SSO' }).map((l) => l.title),
      ['Client call']
    );
    assert.deepEqual(
      lore.searchLore(db, { projectId: quest.id, query: 'design' }).map((l) => l.title),
      ['Design inspiration']
    );
    assert.deepEqual(lore.searchLore(db, { projectId: quest.id, query: 'zzz-nonexistent' }), []);
    assert.equal(lore.searchLore(db, { projectId: quest.id, query: '' }).length, 2);
  })
);

test(
  'searchLore: query text with FTS5-special characters never throws',
  withTempDataDir(() => {
    const db = testDb();
    const quest = makeQuest(db);
    lore.addLore(db, quest, { kind: 'note', title: 'Note', note: 'v2 (final?)' });

    for (const q of ['C++', 'some-word', 'title:foo', 'unbalanced (paren', 'quote" inside', '*wildcard*']) {
      assert.doesNotThrow(() => lore.searchLore(db, { projectId: quest.id, query: q }));
    }
  })
);

test(
  'searchLore: with no projectId, searches across every quest',
  withTempDataDir(() => {
    const db = testDb();
    const questA = makeQuest(db, 'Quest A');
    const questB = makeQuest(db, 'Quest B');
    lore.addLore(db, questA, { kind: 'note', title: 'Note A', note: 'shared-term' });
    lore.addLore(db, questB, { kind: 'note', title: 'Note B', note: 'shared-term' });

    const results = lore.searchLore(db, { query: 'shared-term' });
    assert.deepEqual(
      results.map((l) => l.title).sort(),
      ['Note A', 'Note B']
    );
  })
);

test(
  'listLore: scoped to one quest, newest first',
  withTempDataDir(() => {
    const db = testDb();
    const questA = makeQuest(db, 'Quest A');
    const questB = makeQuest(db, 'Quest B');
    lore.addLore(db, questA, { kind: 'note', title: 'A1', note: 'x' });
    lore.addLore(db, questB, { kind: 'note', title: 'B1', note: 'x' });
    lore.addLore(db, questA, { kind: 'note', title: 'A2', note: 'x' });

    assert.deepEqual(lore.listLore(db, questA.id).map((l) => l.title), ['A2', 'A1']);
  })
);
