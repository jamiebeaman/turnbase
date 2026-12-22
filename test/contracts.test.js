'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { testDb, withBusinessConfig } = require('./fixtures');
const quests = require('../src/core/quests');
const clients = require('../src/core/clients');
const contracts = require('../src/core/contracts');
const { ValidationError, NotFoundError } = require('../src/core/errors');

function setupClientedQuest(db, name = 'Contract Quest') {
  let quest = quests.createQuest(db, { name });
  const client = clients.createClient(db, { name: 'Acme Corp', contactName: 'Bob Smith', email: 'bob@acme.test' });
  quest = quests.linkQuestClient(db, quest.id, client.id);
  return { quest, client };
}

test(
  'createDraftContract: refuses with no client, a bad kind, or missing/invalid payment fields',
  withBusinessConfig(() => {
    const db = testDb();
    const noClient = quests.createQuest(db, { name: 'No Client' });
    assert.throws(
      () => contracts.createDraftContract(db, noClient, { kind: 'flat', valueCents: 1000, scopeDescription: 'x' }),
      ValidationError
    );

    const { quest } = setupClientedQuest(db);
    assert.throws(
      () => contracts.createDraftContract(db, quest, { kind: 'weird', scopeDescription: 'x' }),
      ValidationError
    );
    assert.throws(
      () => contracts.createDraftContract(db, quest, { kind: 'flat', scopeDescription: 'x' }),
      /flat-fee contract needs a positive valueCents/
    );
    assert.throws(
      () => contracts.createDraftContract(db, quest, { kind: 'flat', valueCents: -5, scopeDescription: 'x' }),
      ValidationError
    );
    assert.throws(
      () => contracts.createDraftContract(db, quest, { kind: 'hourly', rateCents: 10000, scopeDescription: 'x' }),
      /positive maxHours cap/
    );
    assert.throws(
      () => contracts.createDraftContract(db, quest, { kind: 'flat', valueCents: 1000, scopeDescription: '   ' }),
      /needs a scope description/
    );
    assert.throws(
      () =>
        contracts.createDraftContract(db, quest, {
          kind: 'flat',
          valueCents: 1000,
          scopeDescription: 'x',
          estimatedHours: -1,
        }),
      /estimatedHours must be a non-negative integer/
    );
  })
);

test(
  'createDraftContract / createUploadedContract: both refuse a quest with contracts turned off',
  withBusinessConfig(() => {
    const db = testDb();
    let { quest } = setupClientedQuest(db);
    quest = quests.setQuestFeatures(db, quest.id, { contractsEnabled: false });

    assert.throws(
      () => contracts.createDraftContract(db, quest, { kind: 'flat', valueCents: 1000, scopeDescription: 'x' }),
      /contracts turned off/
    );

    const validFile = { data: Buffer.from('pdf bytes'), originalFilename: 'contract.pdf', mimeType: 'application/pdf' };
    assert.throws(
      () => contracts.createUploadedContract(db, quest, { file: validFile, title: 'Agreement' }),
      /contracts turned off/
    );
  })
);

test(
  'createDraftContract: flat and hourly both round-trip, each with only their own fields set',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupClientedQuest(db);

    const flat = contracts.createDraftContract(db, quest, {
      kind: 'flat',
      valueCents: 500000,
      estimatedHours: 40,
      scopeDescription: 'Build the booking portal',
    });
    assert.equal(flat.status, 'draft');
    assert.equal(flat.valueCents, 500000);
    assert.equal(flat.rateCents, null);
    assert.equal(flat.maxHours, null);
    assert.equal(flat.estimatedHours, 40);

    const hourly = contracts.createDraftContract(db, quest, {
      kind: 'hourly',
      rateCents: 12000,
      maxHours: 30,
      scopeDescription: 'Ongoing maintenance',
    });
    assert.equal(hourly.rateCents, 12000);
    assert.equal(hourly.maxHours, 30);
    assert.equal(hourly.valueCents, null);
    assert.equal(hourly.estimatedHours, null); // never required
  })
);

test(
  'deleteContract: only a draft, 404s on a missing id',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupClientedQuest(db);
    const draft = contracts.createDraftContract(db, quest, {
      kind: 'flat',
      valueCents: 100000,
      scopeDescription: 'x',
    });

    contracts.deleteContract(db, draft.id);
    assert.equal(contracts.getContract(db, draft.id), null);
    assert.throws(() => contracts.deleteContract(db, 999), NotFoundError);

    const final = contracts.createDraftContract(db, quest, {
      kind: 'flat',
      valueCents: 100000,
      scopeDescription: 'x',
    });
    contracts.finalizeContract(db, final.id, { effectiveDate: '2026-06-01' });
    assert.throws(() => contracts.deleteContract(db, final.id), ValidationError);
  })
);

test(
  'finalizeContract: refuses on a non-draft; getRenderData is live for a draft, frozen once finalized',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest, client } = setupClientedQuest(db);
    const draft = contracts.createDraftContract(db, quest, {
      kind: 'hourly',
      rateCents: 10000,
      maxHours: 20,
      scopeDescription: 'Original scope',
    });

    const draftView = contracts.getRenderData(db, draft.id);
    assert.equal(draftView.isDraft, true);
    assert.equal(draftView.scopeDescription, 'Original scope');

    const finalized = contracts.finalizeContract(db, draft.id, { effectiveDate: '2026-06-15' });
    assert.equal(finalized.status, 'final');
    assert.equal(finalized.effectiveDate, '2026-06-15');
    assert.throws(() => contracts.finalizeContract(db, finalized.id, {}), ValidationError);

    // IMMUTABILITY: change the client's name and the quest's name after finalizing.
    clients.updateClient(db, client.id, { name: 'RENAMED CLIENT — should not appear' });
    quests.linkQuestDirectory(db, quest.id, '/tmp/irrelevant'); // touch the quest row at all
    db.prepare("UPDATE projects SET name = 'RENAMED QUEST — should not appear' WHERE id = ?").run(quest.id);

    const frozen = contracts.getRenderData(db, finalized.id);
    assert.equal(frozen.isDraft, false);
    assert.equal(frozen.scopeDescription, 'Original scope');
    assert.equal(frozen.client.name, 'Acme Corp');
    assert.equal(frozen.quest.name, 'Contract Quest');
  })
);

test(
  'finalizeContract: defaults effectiveDate to today when none is given',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupClientedQuest(db);
    const draft = contracts.createDraftContract(db, quest, {
      kind: 'flat',
      valueCents: 100000,
      scopeDescription: 'x',
    });
    const finalized = contracts.finalizeContract(db, draft.id, {});
    assert.match(finalized.effectiveDate, /^\d{4}-\d{2}-\d{2}$/);
  })
);

test(
  'createDraftContract: expenses round-trip through getContractExpenses and getRenderData',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupClientedQuest(db);

    const noExpenses = contracts.createDraftContract(db, quest, {
      kind: 'flat',
      valueCents: 500000,
      scopeDescription: 'x',
    });
    assert.deepEqual(contracts.getContractExpenses(db, noExpenses.id), []);
    assert.equal(contracts.getRenderData(db, noExpenses.id).expensesTotalCents, 0);

    const draft = contracts.createDraftContract(db, quest, {
      kind: 'flat',
      valueCents: 500000,
      scopeDescription: 'Build the booking portal',
      expenses: [
        { description: 'Domain name', amountCents: 1500 },
        { description: 'Stock photos', amountCents: 8000 },
      ],
    });

    const expenses = contracts.getContractExpenses(db, draft.id);
    assert.deepEqual(expenses.map((e) => e.description), ['Domain name', 'Stock photos']);
    assert.deepEqual(expenses.map((e) => e.amountCents), [1500, 8000]);
    assert.equal(expenses[0].amountCentsFormatted, '$15.00');
    assert.deepEqual(
      expenses.map((e) => e.sortOrder),
      [0, 1]
    );

    const rendered = contracts.getRenderData(db, draft.id);
    assert.equal(rendered.expenses.length, 2);
    assert.equal(rendered.expensesTotalCents, 9500);
  })
);

test(
  'createDraftContract: rejects an empty description or a non-positive expense amount, writing nothing at all',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupClientedQuest(db);
    const draftArgs = { kind: 'flat', valueCents: 500000, scopeDescription: 'x' };

    assert.throws(
      () =>
        contracts.createDraftContract(db, quest, { ...draftArgs, expenses: [{ description: '   ', amountCents: 1000 }] }),
      /every contract expense needs a description/
    );
    assert.throws(
      () =>
        contracts.createDraftContract(db, quest, {
          ...draftArgs,
          expenses: [{ description: 'Bad', amountCents: 0 }],
        }),
      /positive integer amountCents/
    );
    assert.throws(
      () =>
        contracts.createDraftContract(db, quest, {
          ...draftArgs,
          expenses: [{ description: 'Bad', amountCents: -100 }],
        }),
      ValidationError
    );
    assert.throws(
      () =>
        contracts.createDraftContract(db, quest, {
          ...draftArgs,
          expenses: [{ description: 'Fine', amountCents: 1000 }, { description: 'Bad', amountCents: 1.5 }],
        }),
      ValidationError
    );

    // Every attempt above failed validation before the SAVEPOINT even
    // opened — no contract row, and so no orphaned expense row either.
    assert.equal(contracts.listContracts(db, { projectId: quest.id }).length, 0);
  })
);

test(
  'deleteContract: cascades to its own expenses',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupClientedQuest(db);
    const draft = contracts.createDraftContract(db, quest, {
      kind: 'flat',
      valueCents: 500000,
      scopeDescription: 'x',
      expenses: [{ description: 'Domain name', amountCents: 1500 }],
    });

    contracts.deleteContract(db, draft.id);
    assert.deepEqual(
      db.prepare('SELECT * FROM contract_expenses WHERE contract_id = ?').all(draft.id),
      []
    );
  })
);

test(
  "finalizeContract: a finalized contract's snapshot is unaffected by later changes to contract_expenses",
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupClientedQuest(db);
    const draft = contracts.createDraftContract(db, quest, {
      kind: 'flat',
      valueCents: 500000,
      scopeDescription: 'x',
      expenses: [{ description: 'Domain name', amountCents: 1500 }],
    });
    const finalized = contracts.finalizeContract(db, draft.id, { effectiveDate: '2026-06-01' });

    // Nothing in this app's API can add an expense to an already-finalized
    // contract — this reaches past that on purpose, the same way the
    // existing finalize-immutability test above reaches past updateClient
    // to prove the *snapshot* doesn't care, not just that the normal path
    // is blocked.
    db.prepare('INSERT INTO contract_expenses (contract_id, description, amount_cents) VALUES (?, ?, ?)').run(
      finalized.id,
      'Added after finalizing — should not appear',
      999999
    );

    const frozen = contracts.getRenderData(db, finalized.id);
    assert.equal(frozen.expenses.length, 1);
    assert.equal(frozen.expensesTotalCents, 1500);
    assert.deepEqual(frozen.expenses.map((e) => e.description), ['Domain name']);
  })
);

test(
  'createUploadedContract: validates client, file, and title; defaults effectiveDate to today',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupClientedQuest(db);
    const noClientQuest = quests.createQuest(db, { name: 'No Client' });
    const validFile = { data: Buffer.from('pdf bytes'), originalFilename: 'contract.pdf', mimeType: 'application/pdf' };

    assert.throws(
      () => contracts.createUploadedContract(db, noClientQuest, { file: validFile, title: 'Agreement' }),
      /no client linked/
    );
    assert.throws(() => contracts.createUploadedContract(db, quest, { title: 'Agreement' }), /needs file data/);
    assert.throws(() => contracts.createUploadedContract(db, quest, { file: validFile }), /needs a title/);
    assert.throws(
      () => contracts.createUploadedContract(db, quest, { file: validFile, title: 'Agreement', effectiveDate: 'nope' }),
      /not a valid date/
    );

    const uploaded = contracts.createUploadedContract(db, quest, { file: validFile, title: 'Agreement' });
    assert.match(uploaded.effectiveDate, /^\d{4}-\d{2}-\d{2}$/);
  })
);

test(
  'createUploadedContract: round-trips as source/status "uploaded", writes the file to disk',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupClientedQuest(db);

    const uploaded = contracts.createUploadedContract(db, quest, {
      file: { data: Buffer.from('pdf bytes'), originalFilename: 'agreement.pdf', mimeType: 'application/pdf' },
      title: 'Signed Agreement',
      effectiveDate: '2026-06-01',
    });

    assert.equal(uploaded.source, 'uploaded');
    assert.equal(uploaded.status, 'uploaded');
    assert.equal(uploaded.title, 'Signed Agreement');
    assert.equal(uploaded.effectiveDate, '2026-06-01');
    assert.equal(uploaded.originalFilename, 'agreement.pdf');
    assert.equal(contracts.getUploadedContract(db, uploaded.id).title, 'Signed Agreement');

    const absolutePath = contracts.resolveUploadedContractFilePath(uploaded);
    assert.ok(fs.existsSync(absolutePath));
    assert.equal(fs.readFileSync(absolutePath, 'utf8'), 'pdf bytes');

    // A generated contract has nothing to resolve a file for.
    assert.equal(contracts.resolveUploadedContractFilePath({ source: 'generated', filePath: null }), null);
  })
);

test(
  'listContracts: unions generated and uploaded contracts, newest first by createdAt',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupClientedQuest(db);

    const generated = contracts.createDraftContract(db, quest, {
      kind: 'flat',
      valueCents: 100000,
      scopeDescription: 'x',
    });
    db.prepare("UPDATE contracts SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(generated.id);

    const uploaded = contracts.createUploadedContract(db, quest, {
      file: { data: Buffer.from('x'), originalFilename: 'x.pdf' },
      title: 'Older Upload',
    });
    db.prepare("UPDATE uploaded_contracts SET created_at = '2026-02-01T00:00:00.000Z' WHERE id = ?").run(uploaded.id);

    const newerUpload = contracts.createUploadedContract(db, quest, {
      file: { data: Buffer.from('y'), originalFilename: 'y.pdf' },
      title: 'Newer Upload',
    });
    db.prepare("UPDATE uploaded_contracts SET created_at = '2026-03-01T00:00:00.000Z' WHERE id = ?").run(newerUpload.id);

    const list = contracts.listContracts(db, { projectId: quest.id });
    assert.deepEqual(
      list.map((c) => c.source === 'uploaded' ? c.title : 'generated'),
      ['Newer Upload', 'Older Upload', 'generated']
    );
  })
);

test(
  'deleteUploadedContract: works unconditionally (no draft/final status), 404s on a missing id, leaves the file on disk',
  withBusinessConfig(() => {
    const db = testDb();
    const { quest } = setupClientedQuest(db);
    const uploaded = contracts.createUploadedContract(db, quest, {
      file: { data: Buffer.from('x'), originalFilename: 'x.pdf' },
      title: 'Doomed',
    });
    const absolutePath = contracts.resolveUploadedContractFilePath(uploaded);

    contracts.deleteUploadedContract(db, uploaded.id);

    assert.equal(contracts.getUploadedContract(db, uploaded.id), null);
    assert.ok(fs.existsSync(absolutePath), 'the file itself is deliberately left on disk');
    assert.throws(() => contracts.deleteUploadedContract(db, uploaded.id), NotFoundError);
  })
);
