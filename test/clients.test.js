'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { testDb, withBusinessConfig } = require('./fixtures');
const clients = require('../src/core/clients');
const quests = require('../src/core/quests');
const tasks = require('../src/core/tasks');
const invoices = require('../src/core/invoices');
const contracts = require('../src/core/contracts');
const { ValidationError, NotFoundError } = require('../src/core/errors');

test('createClient: requires a name', () => {
  const db = testDb();
  const client = clients.createClient(db, { name: 'Acme Corp', email: 'a@acme.test' });
  assert.equal(client.name, 'Acme Corp');
  assert.throws(() => clients.createClient(db, { name: '   ' }), ValidationError);
});

test('listClients / getClientById / updateClient round-trip', () => {
  const db = testDb();
  const client = clients.createClient(db, { name: 'Acme Corp' });
  assert.deepEqual(clients.getClientById(db, client.id), client);
  assert.equal(clients.listClients(db).length, 1);

  const updated = clients.updateClient(db, client.id, { email: 'new@acme.test' });
  assert.equal(updated.email, 'new@acme.test');
  assert.equal(updated.name, 'Acme Corp'); // untouched fields survive a partial patch

  assert.throws(() => clients.updateClient(db, client.id, { name: '' }), ValidationError);
  assert.equal(clients.getClientById(db, 999), null);
  assert.throws(() => clients.updateClient(db, 999, {}), NotFoundError);
});

test('deleteClient: works with no invoices, 404s on a missing id', () => {
  const db = testDb();
  const client = clients.createClient(db, { name: 'Deletable Co' });
  clients.deleteClient(db, client.id);
  assert.equal(clients.getClientById(db, client.id), null);
  assert.throws(() => clients.deleteClient(db, client.id), NotFoundError);
});

test(
  'deleteClient: refuses once the client has an invoice',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Billed Co' });
    const quest = quests.createQuest(db, { name: 'Q', defaultRateCents: 5000 });
    quests.linkQuestClient(db, quest.id, client.id);
    const task = tasks.createTask(db, { projectId: quest.id, title: 'Work' });
    tasks.completeTask(db, task.id, { hours: 1 });
    invoices.createDraftInvoice(db, quests.getQuestById(db, quest.id), {});

    assert.throws(() => clients.deleteClient(db, client.id), ValidationError);
  })
);

test(
  'deleteClient: refuses once the client has a contract, independently of the invoice guard',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Contracted Co' });
    const quest = quests.createQuest(db, { name: 'Q' });
    quests.linkQuestClient(db, quest.id, client.id);
    contracts.createDraftContract(db, quests.getQuestById(db, quest.id), {
      kind: 'flat',
      valueCents: 100000,
      scopeDescription: 'Build the thing',
    });

    assert.throws(() => clients.deleteClient(db, client.id), /it has 1 contract/);
  })
);

test(
  'deleteClient: refuses once the client has only an uploaded contract',
  withBusinessConfig(() => {
    const db = testDb();
    const client = clients.createClient(db, { name: 'Uploaded-Contract Co' });
    const quest = quests.createQuest(db, { name: 'Q' });
    quests.linkQuestClient(db, quest.id, client.id);
    contracts.createUploadedContract(db, quests.getQuestById(db, quest.id), {
      file: { data: Buffer.from('x'), originalFilename: 'x.pdf' },
      title: 'Signed elsewhere',
    });

    assert.throws(() => clients.deleteClient(db, client.id), /it has 1 uploaded contract/);
  })
);
