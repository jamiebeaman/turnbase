'use strict';

// Integration tests against the real http.Server (createServer), not just
// the route handler — this is what actually exercises the CSRF/content-type
// guards in server.js, since handleApi() alone never sees headers.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { testDb, withBusinessConfig, withTempDataDir } = require('./fixtures');
const { createServer } = require('../src/web/server');

// Both Lore file uploads and invoice generation need TURNBASE_DATA_DIR
// pointed at somewhere real: addLore() resolves paths.loreDir independently
// of which db handle it's writing rows to, and invoices.js needs a business
// config to load. withBusinessConfig (test/fixtures.js) covers both — a
// temp data dir with a valid config, restored/removed afterwards regardless
// of pass or fail.

// fetch()/undici normalize ".." out of a URL before a request ever leaves
// the process, so they can't exercise serveStatic()'s own traversal guard —
// only a raw request with a literal, un-normalized path can. http.request()
// with an explicit `path` sends it verbatim, which is what's needed here.
function rawGet(baseUrl, rawPath) {
  const { hostname, port } = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, path: rawPath, method: 'GET' }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode }));
    });
    req.on('error', reject);
    req.end();
  });
}

// No `auth` — these tests exercise the core API surface directly, the same
// "no auth configured" shape createServer() supports on purpose (see its
// doc comment in server.js). test/auth.test.js covers the login/session
// layer itself.
function startTestServer() {
  const db = testDb();
  const server = createServer({ db });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, db, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function stopTestServer(server, db) {
  return new Promise((resolve) => {
    server.close(() => {
      db.close();
      resolve();
    });
  });
}

test('API: create quest, add task, complete it, see it reflected everywhere', async () => {
  const { server, db, baseUrl } = await startTestServer();
  try {
    const questRes = await fetch(`${baseUrl}/api/quests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Integration Quest', defaultRate: '50' }),
    });
    assert.equal(questRes.status, 201);
    const quest = await questRes.json();
    assert.equal(quest.slug, 'integration-quest');
    assert.equal(quest.defaultRateCents, 5000);

    const taskRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questSlug: quest.slug, title: 'Do the thing', urgency: 'high' }),
    });
    assert.equal(taskRes.status, 201);
    const task = await taskRes.json();

    const completeRes = await fetch(`${baseUrl}/api/tasks/${task.id}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hours: 2, note: 'done' }),
    });
    assert.equal(completeRes.status, 200);

    const detail = await (await fetch(`${baseUrl}/api/quests/${quest.slug}`)).json();
    assert.equal(detail.totalMinutes, 120);
    assert.equal(detail.tasks[0].status, 'done');

    const list = await (await fetch(`${baseUrl}/api/quests`)).json();
    assert.equal(list.find((q) => q.slug === quest.slug).totalMinutesFormatted, '2h');
  } finally {
    await stopTestServer(server, db);
  }
});

test('API: POST /api/quests omitting the three feature flags defaults all of them to true', async () => {
  const { server, db, baseUrl } = await startTestServer();
  try {
    const quest = await fetch(`${baseUrl}/api/quests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Default Flags Quest' }),
    }).then((r) => r.json());
    assert.equal(quest.invoiceable, true);
    assert.equal(quest.contractsEnabled, true);
    assert.equal(quest.expensesEnabled, true);
  } finally {
    await stopTestServer(server, db);
  }
});

test('API: POST /api/quests/:slug/features toggles flags, and a subsequent GET reflects them', async () => {
  const { server, db, baseUrl } = await startTestServer();
  try {
    const quest = await fetch(`${baseUrl}/api/quests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Toggle Flags Quest' }),
    }).then((r) => r.json());

    const updated = await fetch(`${baseUrl}/api/quests/${quest.slug}/features`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invoiceable: false }),
    }).then((r) => r.json());
    assert.equal(updated.invoiceable, false);
    assert.equal(updated.contractsEnabled, true, 'omitted flags must not be cleared');
    assert.equal(updated.expensesEnabled, true);

    const fetched = await fetch(`${baseUrl}/api/quests/${quest.slug}`).then((r) => r.json());
    assert.equal(fetched.invoiceable, false);
  } finally {
    await stopTestServer(server, db);
  }
});

test('API: POST /api/quests/:slug/name renames the quest and leaves its slug (and so its URL) alone', async () => {
  const { server, db, baseUrl } = await startTestServer();
  try {
    const quest = await fetch(`${baseUrl}/api/quests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Typo Qeust' }),
    }).then((r) => r.json());

    const res = await fetch(`${baseUrl}/api/quests/${quest.slug}/name`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Typo Quest' }),
    });
    assert.equal(res.status, 200);
    const renamed = await res.json();
    assert.equal(renamed.name, 'Typo Quest');
    assert.equal(renamed.slug, quest.slug);

    const fetched = await fetch(`${baseUrl}/api/quests/${quest.slug}`).then((r) => r.json());
    assert.equal(fetched.name, 'Typo Quest');

    const blank = await fetch(`${baseUrl}/api/quests/${quest.slug}/name`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '   ' }),
    });
    assert.equal(blank.status, 400);

    const missing = await fetch(`${baseUrl}/api/quests/no-such-quest/name`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Anything' }),
    });
    assert.equal(missing.status, 404);
  } finally {
    await stopTestServer(server, db);
  }
});

test(
  'API: a quest feature turned off makes the matching create route refuse with a 400',
  withBusinessConfig(async () => {
    const { server, db, baseUrl } = await startTestServer();
    try {
      const quest = await fetch(`${baseUrl}/api/quests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Restricted API Quest', defaultRate: '80' }),
      }).then((r) => r.json());
      await fetch(`${baseUrl}/api/quests/${quest.slug}/client`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Acme Corp' }),
      });
      await fetch(`${baseUrl}/api/quests/${quest.slug}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invoiceable: false, contractsEnabled: false, expensesEnabled: false }),
      });

      const invoiceRes = await fetch(`${baseUrl}/api/quests/${quest.slug}/invoices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(invoiceRes.status, 400);

      const contractRes = await fetch(`${baseUrl}/api/quests/${quest.slug}/contracts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'flat', value: '1000.00', scopeDescription: 'x' }),
      });
      assert.equal(contractRes.status, 400);

      const expenseRes = await fetch(`${baseUrl}/api/quests/${quest.slug}/expenses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'Hosting', amount: '10.00' }),
      });
      assert.equal(expenseRes.status, 400);
    } finally {
      await stopTestServer(server, db);
    }
  })
);

test('API: archive/unarchive a quest, then permanently delete it', async () => {
  const { server, db, baseUrl } = await startTestServer();
  try {
    const quest = await (
      await fetch(`${baseUrl}/api/quests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Archive API Quest' }),
      })
    ).json();

    // Archived quests leave the default list but show up under the
    // archived filter.
    const archiveRes = await fetch(`${baseUrl}/api/quests/${quest.slug}/archive`, { method: 'POST' });
    assert.equal(archiveRes.status, 200);
    const archived = await archiveRes.json();
    assert.equal(archived.status, 'archived');

    const defaultList = await (await fetch(`${baseUrl}/api/quests`)).json();
    assert.ok(!defaultList.some((q) => q.slug === quest.slug));
    const archivedList = await (await fetch(`${baseUrl}/api/quests?status=archived`)).json();
    assert.ok(archivedList.some((q) => q.slug === quest.slug));

    // Unarchive puts it back.
    const unarchiveRes = await fetch(`${baseUrl}/api/quests/${quest.slug}/unarchive`, { method: 'POST' });
    assert.equal(unarchiveRes.status, 200);
    assert.equal((await unarchiveRes.json()).status, 'active');
    const restoredList = await (await fetch(`${baseUrl}/api/quests`)).json();
    assert.ok(restoredList.some((q) => q.slug === quest.slug));

    // Permanent delete is a real DELETE route — the first one this app has
    // ever had for a quest.
    const deleteRes = await fetch(`${baseUrl}/api/quests/${quest.slug}`, { method: 'DELETE' });
    assert.equal(deleteRes.status, 200);
    assert.deepEqual(await deleteRes.json(), { deleted: true });
    assert.equal((await fetch(`${baseUrl}/api/quests/${quest.slug}`)).status, 404);
  } finally {
    await stopTestServer(server, db);
  }
});

test('API: rejects cross-origin writes and non-JSON writes, leaves no trace', async () => {
  const { server, db, baseUrl } = await startTestServer();
  try {
    const evilRes = await fetch(`${baseUrl}/api/quests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
      body: JSON.stringify({ name: 'Should not exist' }),
    });
    assert.equal(evilRes.status, 403);

    const formRes = await fetch(`${baseUrl}/api/quests`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ name: 'Should also not exist' }),
    });
    assert.equal(formRes.status, 415);

    const list = await (await fetch(`${baseUrl}/api/quests`)).json();
    assert.equal(list.length, 0);
  } finally {
    await stopTestServer(server, db);
  }
});

test('API: maps validation and not-found errors to 400/404, not 500', async () => {
  const { server, db, baseUrl } = await startTestServer();
  try {
    const missing = await fetch(`${baseUrl}/api/quests/does-not-exist`);
    assert.equal(missing.status, 404);

    const badTask = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 999, title: 'x' }),
    });
    assert.equal(badTask.status, 404);

    const badUrgency = await fetch(`${baseUrl}/api/quests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Fine' }),
    }).then((r) => r.json());

    const badUrgencyTask = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questSlug: badUrgency.slug, title: 'x', urgency: 'nope' }),
    });
    assert.equal(badUrgencyTask.status, 400);
  } finally {
    await stopTestServer(server, db);
  }
});

test('API: static file serving blocks path traversal out of public/', async () => {
  const { server, db, baseUrl } = await startTestServer();
  try {
    // A literal ".." would be normalized away by any standards-compliant
    // HTTP client before it left the process — this sends the raw bytes a
    // client that skips normalization (or a hand-crafted request) could,
    // which is exactly what the guard in serveStatic() exists to catch.
    const res = await rawGet(baseUrl, '/../../../../etc/passwd');
    assert.equal(res.status, 403);
  } finally {
    await stopTestServer(server, db);
  }
});

test('API: a bodyless mutation is not rejected for missing Content-Type', async () => {
  const { server, db, baseUrl } = await startTestServer();
  try {
    const quest = await fetch(`${baseUrl}/api/quests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Bodyless Test Quest' }),
    }).then((r) => r.json());
    const task = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questSlug: quest.slug, title: 'X' }),
    }).then((r) => r.json());

    // A plain DELETE, and a plain POST with no options at all — as real
    // clients actually send them, with no Content-Type and no body to
    // require one for. Neither should hit the 415 guard, which exists to
    // reject a *wrong* content type on a real body, not the absence of one.
    const reopen = await fetch(`${baseUrl}/api/tasks/${task.id}/reopen`, { method: 'POST' });
    assert.equal(reopen.status, 200);
  } finally {
    await stopTestServer(server, db);
  }
});

test(
  'API: Lore — add note/url via JSON, add a file via multipart, search, download, delete',
  withBusinessConfig(async () => {
    const { server, db, baseUrl } = await startTestServer();
    try {
      const quest = await fetch(`${baseUrl}/api/quests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Lore API Quest' }),
      }).then((r) => r.json());

      const note = await fetch(`${baseUrl}/api/quests/${quest.slug}/lore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'note', title: 'Call notes', note: 'wants SSO support' }),
      }).then((r) => r.json());
      assert.equal(note.kind, 'note');

      const form = new FormData();
      form.set('title', 'Requirements');
      form.set('file', new Blob(['%PDF fake'], { type: 'application/pdf' }), 'reqs.pdf');
      const fileEntry = await fetch(`${baseUrl}/api/quests/${quest.slug}/lore`, { method: 'POST', body: form }).then(
        (r) => r.json()
      );
      assert.equal(fileEntry.kind, 'file');
      assert.equal(fileEntry.originalFilename, 'reqs.pdf');

      const list = await fetch(`${baseUrl}/api/quests/${quest.slug}/lore`).then((r) => r.json());
      assert.equal(list.length, 2);

      const search = await fetch(`${baseUrl}/api/quests/${quest.slug}/lore?q=SSO`).then((r) => r.json());
      assert.deepEqual(search.map((l) => l.title), ['Call notes']);

      const download = await fetch(`${baseUrl}/api/lore/${fileEntry.id}/download`);
      assert.equal(download.status, 200);
      assert.equal(download.headers.get('content-type'), 'application/pdf');
      assert.match(download.headers.get('content-disposition'), /attachment/);
      assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(await download.text(), '%PDF fake');

      const del = await fetch(`${baseUrl}/api/lore/${note.id}`, { method: 'DELETE' });
      assert.equal(del.status, 200);

      const afterDelete = await fetch(`${baseUrl}/api/quests/${quest.slug}/lore`).then((r) => r.json());
      assert.equal(afterDelete.length, 1);
    } finally {
      await stopTestServer(server, db);
    }
  })
);

test(
  'API: Invoicing — inline client creation, expense, draft, render, issue, mark paid',
  withBusinessConfig(async () => {
    const { server, db, baseUrl } = await startTestServer();
    try {
      const quest = await fetch(`${baseUrl}/api/quests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Invoice API Quest', defaultRate: '80' }),
      }).then((r) => r.json());

      const linked = await fetch(`${baseUrl}/api/quests/${quest.slug}/client`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Acme Corp', email: 'acme@test.com' }),
      }).then((r) => r.json());
      assert.ok(linked.clientId);

      await fetch(`${baseUrl}/api/quests/${quest.slug}/expenses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'Hosting', amount: '10.00' }),
      });

      const task = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ questSlug: quest.slug, title: 'Work' }),
      }).then((r) => r.json());
      await fetch(`${baseUrl}/api/tasks/${task.id}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hours: 2 }),
      });

      const draft = await fetch(`${baseUrl}/api/quests/${quest.slug}/invoices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }).then((r) => r.json());
      assert.equal(draft.status, 'draft');
      assert.equal(draft.subtotalCents, 17000); // 2h @ $80 + $10 expense

      const draftHtml = await fetch(`${baseUrl}/api/invoices/${draft.id}/render`).then((r) => r.text());
      assert.match(draftHtml, /DRAFT/);

      const issued = await fetch(`${baseUrl}/api/invoices/${draft.id}/issue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ issueDate: '2026-06-15' }),
      }).then((r) => r.json());
      assert.equal(issued.number, '0001');

      // Bodyless POST, exactly as the tavern UI actually sends it.
      const paidRes = await fetch(`${baseUrl}/api/invoices/${draft.id}/mark-paid`, { method: 'POST' });
      assert.equal(paidRes.status, 200);
      const paid = await paidRes.json();
      assert.equal(paid.status, 'paid');

      const deleteIssuedRes = await fetch(`${baseUrl}/api/invoices/${draft.id}`, { method: 'DELETE' });
      assert.equal(deleteIssuedRes.status, 400); // only a draft can be deleted
    } finally {
      await stopTestServer(server, db);
    }
  })
);

test(
  'API: invoice numbering settings — defaults, save, 400 on bad input, and issued numbers follow them',
  withBusinessConfig(async () => {
    const { server, db, baseUrl } = await startTestServer();
    try {
      const json = { 'Content-Type': 'application/json' };
      const getSettings = () => fetch(`${baseUrl}/api/settings/invoice-numbering`).then((r) => r.json());
      const postSettings = (body) =>
        fetch(`${baseUrl}/api/settings/invoice-numbering`, { method: 'POST', headers: json, body: JSON.stringify(body) });

      assert.deepEqual(await getSettings(), {
        mode: 'increment',
        startFrom: 0,
        prefix: '',
        lastUsedSequence: 0,
        nextNumberPreview: '0001',
      });

      // The form sends start-from as the digit string the user typed.
      const saved = await postSettings({ mode: 'increment', startFrom: '0100', prefix: 'INV-' });
      assert.equal(saved.status, 200);
      const savedBody = await saved.json();
      assert.equal(savedBody.nextNumberPreview, 'INV-0101');
      assert.equal((await getSettings()).startFrom, 100);

      // An invoice issued now takes the number the descriptor promised.
      const quest = await fetch(`${baseUrl}/api/quests`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ name: 'Numbering API Quest', defaultRate: '80' }),
      }).then((r) => r.json());
      await fetch(`${baseUrl}/api/quests/${quest.slug}/client`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ name: 'Acme Corp' }),
      });
      const task = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ questSlug: quest.slug, title: 'Work' }),
      }).then((r) => r.json());
      await fetch(`${baseUrl}/api/tasks/${task.id}/complete`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ hours: 1 }),
      });
      const draft = await fetch(`${baseUrl}/api/quests/${quest.slug}/invoices`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({}),
      }).then((r) => r.json());
      const issued = await fetch(`${baseUrl}/api/invoices/${draft.id}/issue`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ issueDate: '2026-06-15' }),
      }).then((r) => r.json());
      assert.equal(issued.number, 'INV-0101');

      const after = await getSettings();
      assert.equal(after.lastUsedSequence, 101);
      assert.equal(after.nextNumberPreview, 'INV-0102');

      // Bad input is a 400 that changes nothing.
      for (const bad of [{ mode: 'nonsense' }, { startFrom: 'abc' }, { prefix: 'x'.repeat(21) }]) {
        const res = await postSettings(bad);
        assert.equal(res.status, 400, JSON.stringify(bad));
      }
      assert.deepEqual(await getSettings(), after);

      // Random mode: nothing to preview, and the next issued number is a code.
      const random = await postSettings({ mode: 'random' }).then((r) => r.json());
      assert.equal(random.mode, 'random');
      assert.equal(random.nextNumberPreview, null);
    } finally {
      await stopTestServer(server, db);
    }
  })
);

test(
  'API: invoices by client — draft across quests, list with filters and order, detail, render, and issue',
  withBusinessConfig(async () => {
    const { server, db, baseUrl } = await startTestServer();
    try {
      const json = { 'Content-Type': 'application/json' };
      const post = (url, body) =>
        fetch(`${baseUrl}${url}`, { method: 'POST', headers: json, body: JSON.stringify(body ?? {}) });
      const getJson = (url) => fetch(`${baseUrl}${url}`).then((r) => r.json());

      assert.deepEqual(await getJson('/api/invoices'), [], 'an empty database lists nothing');

      // One client, two hourly quests (different rates), and an unrelated quest on another client.
      const acme = (await (await post('/api/clients', { name: 'Acme Corp' })).json());
      const other = (await (await post('/api/clients', { name: 'Other Co' })).json());
      const mkQuest = async (name, rate, client) => {
        const quest = await (await post('/api/quests', { name, defaultRate: rate })).json();
        await post(`/api/quests/${quest.slug}/client`, { clientId: client.id });
        return quest;
      };
      const alpha = await mkQuest('Alpha', '60', acme);
      const beta = await mkQuest('Beta', '100', acme);
      const zed = await mkQuest('Zed', '80', other);
      const logHours = async (quest, title, hours) => {
        const task = await (await post('/api/tasks', { questSlug: quest.slug, title })).json();
        await post(`/api/tasks/${task.id}/complete`, { hours });
      };
      await logHours(alpha, 'Build', 1);
      await logHours(beta, 'Design', 2);
      await logHours(zed, 'Z work', 1);

      // A quest's own invoice for Zed, issued first — to give the list something older to order against.
      const zedDraft = await (await post(`/api/quests/${zed.slug}/invoices`, {})).json();
      await post(`/api/invoices/${zedDraft.id}/issue`, { issueDate: '2026-01-05' });

      // The client invoice, itemized.
      const created = await post(`/api/clients/${acme.id}/invoices`, { itemizeTasks: true });
      assert.equal(created.status, 201);
      const draft = await created.json();
      assert.equal(draft.scope, 'client');
      assert.equal(draft.status, 'draft');
      assert.deepEqual(draft.skippedQuests, []);
      assert.equal(draft.subtotalCents, 6000 + 20000);

      // Refusals: unknown client, a non-boolean flag, and nothing left to bill.
      assert.equal((await post('/api/clients/99999/invoices', {})).status, 404);
      assert.equal((await post(`/api/clients/${acme.id}/invoices`, { itemizeTasks: 'yes' })).status, 400);
      assert.equal((await post(`/api/clients/${acme.id}/invoices`, {})).status, 400, 'everything is already on the draft');

      // Listing: drafts first, then newest issue date; every row says who and what.
      const all = await getJson('/api/invoices');
      assert.deepEqual(all.map((i) => i.id), [draft.id, zedDraft.id]);
      assert.deepEqual(all[0].quests.map((q) => q.name), ['Alpha', 'Beta']);
      assert.equal(all[0].clientName, 'Acme Corp');
      assert.equal(all[1].clientName, 'Other Co');

      const ids = async (qs) => (await getJson(`/api/invoices${qs}`)).map((i) => i.id);
      assert.deepEqual(await ids(`?questSlug=${beta.slug}`), [draft.id], 'a client invoice lists under each quest it covers');
      assert.deepEqual(await ids(`?questSlug=${zed.slug}`), [zedDraft.id]);
      assert.deepEqual(await ids(`?clientId=${acme.id}`), [draft.id]);
      assert.deepEqual(await ids(`?clientId=${other.id}&status=issued`), [zedDraft.id]);
      assert.deepEqual(await ids('?status=paid'), []);

      assert.equal((await fetch(`${baseUrl}/api/invoices?status=nonsense`)).status, 400);
      assert.equal((await fetch(`${baseUrl}/api/invoices?questSlug=no-such-quest`)).status, 404);
      assert.equal((await fetch(`${baseUrl}/api/invoices?clientId=abc`)).status, 400);
      assert.equal((await fetch(`${baseUrl}/api/invoices/abc`)).status, 400, 'a non-numeric id is still a plain 400');

      // Detail: lines (with their level), the quests, the client's name.
      const detail = await getJson(`/api/invoices/${draft.id}`);
      assert.equal(detail.clientName, 'Acme Corp');
      assert.deepEqual(detail.quests.map((q) => q.name), ['Alpha', 'Beta']);
      assert.deepEqual(
        detail.lines.map((l) => [l.description, l.level]),
        [['Alpha', 0], ['Build', 1], ['Beta', 0], ['Design', 1]]
      );

      // The draft renders, with every quest named; and it shows in each quest's own detail.
      const html = await fetch(`${baseUrl}/api/invoices/${draft.id}/render`).then((r) => r.text());
      assert.match(html, /Services Rendered for:<\/span> <strong>Alpha, Beta<\/strong>/);
      assert.match(html, /doc-line--sub/);
      const alphaDetail = await getJson(`/api/quests/${alpha.slug}`);
      assert.deepEqual(alphaDetail.invoices.map((i) => [i.id, i.scope]), [[draft.id, 'client']]);

      // Issuing it uses the numbering convention, and it stays listed under both quests.
      const issued = await (await post(`/api/invoices/${draft.id}/issue`, { issueDate: '2026-06-15' })).json();
      assert.equal(issued.number, '0002', "the second number issued — Zed's own invoice took 0001");
      assert.deepEqual((await getJson('/api/invoices')).map((i) => i.id), [draft.id, zedDraft.id], 'newest issue date first');
      assert.deepEqual((await getJson(`/api/quests/${beta.slug}`)).invoices.map((i) => i.id), [draft.id]);
    } finally {
      await stopTestServer(server, db);
    }
  })
);

test(
  'API: voiding an issued invoice releases its work, so a corrected invoice can be generated; a paid one cannot be voided',
  withBusinessConfig(async () => {
    const { server, db, baseUrl } = await startTestServer();
    try {
      const json = { 'Content-Type': 'application/json' };
      const post = (url, body) =>
        fetch(`${baseUrl}${url}`, { method: 'POST', headers: json, body: JSON.stringify(body ?? {}) });
      const getJson = (url) => fetch(`${baseUrl}${url}`).then((r) => r.json());

      const client = await (await post('/api/clients', { name: 'Acme Corp' })).json();
      const quest = await (await post('/api/quests', { name: 'Alpha', defaultRate: '50' })).json(); // the wrong rate
      await post(`/api/quests/${quest.slug}/client`, { clientId: client.id });
      const task = await (await post('/api/tasks', { questSlug: quest.slug, title: 'Build' })).json();
      await post(`/api/tasks/${task.id}/complete`, { hours: 2 });

      const draft = await (await post(`/api/quests/${quest.slug}/invoices`, {})).json();
      const issued = await (await post(`/api/invoices/${draft.id}/issue`, { issueDate: '2026-03-16' })).json();
      assert.equal(issued.subtotalCents, 10000);
      let detail = await getJson(`/api/quests/${quest.slug}`);
      assert.equal(detail.taskHistory.length, 1, 'issued: the task has graduated to history');

      // Nothing left to bill while it's issued...
      assert.equal((await post(`/api/quests/${quest.slug}/invoices`, {})).status, 400);

      const voided = await post(`/api/invoices/${issued.id}/void`);
      assert.equal(voided.status, 200);
      assert.equal((await voided.json()).status, 'void');

      // ...and after the void the work is back: active again, and the render says VOID.
      detail = await getJson(`/api/quests/${quest.slug}`);
      assert.equal(detail.taskHistory.length, 0);
      assert.equal(detail.tasks.length, 1);
      const html = await fetch(`${baseUrl}/api/invoices/${issued.id}/render`).then((r) => r.text());
      assert.match(html, /<div class="doc-void-banner">VOID/);
      assert.equal((await post(`/api/invoices/${issued.id}/void`)).status, 400, 'already void');

      // Fix the rate at its source, regenerate, issue: a new number, the right amount.
      await post(`/api/quests/${quest.slug}/billing`, { billingMode: 'hourly', rate: '40' });
      const redraft = await post(`/api/quests/${quest.slug}/invoices`, {});
      assert.equal(redraft.status, 201);
      const reissued = await (await post(`/api/invoices/${(await redraft.json()).id}/issue`, { issueDate: '2026-03-16' })).json();
      assert.equal(reissued.subtotalCents, 8000);
      assert.notEqual(reissued.number, issued.number);
      assert.deepEqual(
        (await getJson(`/api/quests/${quest.slug}`)).invoices.map((i) => [i.id, i.status]).sort(),
        [[issued.id, 'void'], [reissued.id, 'issued']].sort()
      );

      // Once paid, an invoice can't be voided — and it keeps its work.
      await post(`/api/invoices/${reissued.id}/mark-paid`, {});
      assert.equal((await post(`/api/invoices/${reissued.id}/void`)).status, 400);
      assert.equal((await post(`/api/quests/${quest.slug}/invoices`, {})).status, 400);
    } finally {
      await stopTestServer(server, db);
    }
  })
);

test(
  'API: Flat-fee invoicing — post a quest, bill the fee once, render it with no time/rate columns',
  withBusinessConfig(async () => {
    const { server, db, baseUrl } = await startTestServer();
    try {
      const quest = await fetch(`${baseUrl}/api/quests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Flat API Quest', billingMode: 'flat', flatFee: '5000.00' }),
      }).then((r) => r.json());
      assert.equal(quest.billingMode, 'flat');
      assert.equal(quest.flatFeeFormatted, '$5,000.00');

      await fetch(`${baseUrl}/api/quests/${quest.slug}/client`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Acme Corp', email: 'acme@test.com' }),
      });

      await fetch(`${baseUrl}/api/quests/${quest.slug}/expenses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'Hosting', amount: '10.00' }),
      });

      const task = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ questSlug: quest.slug, title: 'Everything, no time logged' }),
      }).then((r) => r.json());
      // A flat fee never itemizes time, so completing a task with none of
      // it logged must not trip the untimed-task refusal gate the way it
      // would for an hourly quest.
      await fetch(`${baseUrl}/api/tasks/${task.id}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      const draft = await fetch(`${baseUrl}/api/quests/${quest.slug}/invoices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }).then((r) => r.json());
      assert.equal(draft.status, 'draft');
      assert.equal(draft.billingMode, 'flat');
      assert.equal(draft.subtotalCents, 501000); // $5,000 fee + $10 expense

      const draftHtml = await fetch(`${baseUrl}/api/invoices/${draft.id}/render`).then((r) => r.text());
      assert.match(draftHtml, /DRAFT/);
      assert.match(draftHtml, /project fee/);
      assert.doesNotMatch(draftHtml, /\/hr/, 'a flat invoice must never render an hourly rate column');

      const issued = await fetch(`${baseUrl}/api/invoices/${draft.id}/issue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ issueDate: '2026-06-15' }),
      }).then((r) => r.json());
      assert.equal(issued.status, 'issued');

      // Frozen-snapshot render path (post-issue) must be equally null-safe.
      const issuedHtml = await fetch(`${baseUrl}/api/invoices/${draft.id}/render`).then((r) => r.text());
      assert.doesNotMatch(issuedHtml, /\/hr/);

      const secondDraftAttempt = await fetch(`${baseUrl}/api/quests/${quest.slug}/invoices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(secondDraftAttempt.status, 400); // fee already billed, no new expenses
    } finally {
      await stopTestServer(server, db);
    }
  })
);

test(
  'API: Uploading an invoice — required fields, download, no render/issue, delete works at any status',
  withBusinessConfig(async () => {
    const { server, db, baseUrl } = await startTestServer();
    try {
      const quest = await fetch(`${baseUrl}/api/quests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Upload Invoice API Quest' }),
      }).then((r) => r.json());
      await fetch(`${baseUrl}/api/quests/${quest.slug}/client`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Acme Corp' }),
      });

      const missingNumber = new FormData();
      missingNumber.set('issueDate', '2026-06-01');
      missingNumber.set('total', '150.00');
      missingNumber.set('file', new Blob(['%PDF fake'], { type: 'application/pdf' }), 'invoice.pdf');
      const missingNumberRes = await fetch(`${baseUrl}/api/quests/${quest.slug}/invoices/upload`, {
        method: 'POST',
        body: missingNumber,
      });
      assert.equal(missingNumberRes.status, 400);

      const form = new FormData();
      form.set('externalNumber', 'ACME-INV-42');
      form.set('issueDate', '2026-06-01');
      form.set('subtotal', '140.00');
      form.set('gst', '10.00');
      form.set('file', new Blob(['%PDF fake'], { type: 'application/pdf' }), 'invoice.pdf');
      const uploaded = await fetch(`${baseUrl}/api/quests/${quest.slug}/invoices/upload`, {
        method: 'POST',
        body: form,
      }).then((r) => r.json());
      assert.equal(uploaded.status, 'issued');
      assert.equal(uploaded.source, 'uploaded');
      assert.equal(uploaded.externalNumber, 'ACME-INV-42');
      assert.equal(uploaded.totalCents, 15000); // subtotal + gst, since total wasn't given explicitly

      const download = await fetch(`${baseUrl}/api/invoices/${uploaded.id}/download`);
      assert.equal(download.status, 200);
      assert.equal(download.headers.get('content-type'), 'application/pdf');
      assert.match(download.headers.get('content-disposition'), /attachment/);
      assert.equal(await download.text(), '%PDF fake');

      const renderRes = await fetch(`${baseUrl}/api/invoices/${uploaded.id}/render`);
      assert.equal(renderRes.status, 400); // nothing generated to render

      const issueRes = await fetch(`${baseUrl}/api/invoices/${uploaded.id}/issue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(issueRes.status, 400); // already issued, no generated number to allocate

      const paidRes = await fetch(`${baseUrl}/api/invoices/${uploaded.id}/mark-paid`, { method: 'POST' });
      assert.equal(paidRes.status, 200); // works unmodified — only checks status, not source

      // Deletable at any status, unlike a generated invoice — this one is
      // 'paid', not 'draft'.
      const deleteRes = await fetch(`${baseUrl}/api/invoices/${uploaded.id}`, { method: 'DELETE' });
      assert.equal(deleteRes.status, 200);

      const worksheet = await fetch(`${baseUrl}/api/tax/worksheet?year=2026`).then((r) => r.json());
      assert.equal(worksheet.invoices.length, 0); // deleted above, so gone from the register too
    } finally {
      await stopTestServer(server, db);
    }
  })
);

test(
  'API: Settings — reads "not configured yet" honestly, rejects bad input, then saves and reflects it back',
  withTempDataDir(async () => {
    const { server, db, baseUrl } = await startTestServer();
    try {
      const before = await fetch(`${baseUrl}/api/settings/business-config`).then((r) => r.json());
      assert.equal(before.exists, false);
      assert.equal(before.hasPlaceholders, false);

      const jurisdictions = await fetch(`${baseUrl}/api/settings/jurisdictions`).then((r) => r.json());
      assert.deepEqual(
        jurisdictions.find((j) => j.code === 'ca-bc'),
        { code: 'ca-bc', displayName: 'British Columbia, Canada' }
      );

      const taxCategories = await fetch(`${baseUrl}/api/settings/tax-categories`).then((r) => r.json());
      assert.equal(taxCategories.length, 20);
      assert.deepEqual(
        taxCategories.find((c) => c.key === 'office_expenses'),
        { key: 'office_expenses', label: 'Office expenses', lineNumber: '8810' }
      );

      const missingField = await fetch(`${baseUrl}/api/settings/business-config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobTitle: 'x', address: 'x', paymentInstructions: 'x' }), // no fullName
      });
      assert.equal(missingField.status, 400);

      const placeholderText = await fetch(`${baseUrl}/api/settings/business-config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: 'REPLACE BEFORE USE',
          jobTitle: 'x',
          address: 'x',
          paymentInstructions: 'x',
        }),
      });
      assert.equal(placeholderText.status, 400);

      const saved = await fetch(`${baseUrl}/api/settings/business-config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: 'Jane Doe',
          jobTitle: 'Independent Software Contractor',
          address: '123 Main St\nVictoria, BC V8V 0A1',
          paymentInstructions: 'Make all cheques payable to "Jane Doe".',
          paymentTermsDays: '30', // a web form sends strings
          jurisdiction: 'ca-bc',
        }),
      }).then((r) => r.json());
      assert.equal(saved.fullName, 'Jane Doe');
      assert.equal(saved.paymentTermsDays, 30);

      const after = await fetch(`${baseUrl}/api/settings/business-config`).then((r) => r.json());
      assert.equal(after.exists, true);
      assert.equal(after.hasPlaceholders, false);
      assert.equal(after.values.fullName, 'Jane Doe');
    } finally {
      await stopTestServer(server, db);
    }
  })
);

test(
  'API: set-time backfills a completed-but-untimed task, unblocking invoice generation',
  withBusinessConfig(async () => {
    const { server, db, baseUrl } = await startTestServer();
    try {
      const quest = await fetch(`${baseUrl}/api/quests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Backfill Quest', defaultRate: '80' }),
      }).then((r) => r.json());
      await fetch(`${baseUrl}/api/quests/${quest.slug}/client`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Acme Corp' }),
      });
      const task = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ questSlug: quest.slug, title: 'Do the work' }),
      }).then((r) => r.json());

      // Completing without time is fully valid — the exact reported dead
      // end starts here.
      await fetch(`${baseUrl}/api/tasks/${task.id}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      const blocked = await fetch(`${baseUrl}/api/quests/${quest.slug}/invoices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(blocked.status, 400);

      // Negative is the only thing set-time rejects — empty is valid (0).
      const negative = await fetch(`${baseUrl}/api/tasks/${task.id}/set-time`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hours: -1 }),
      });
      assert.equal(negative.status, 400);

      const setTo3h = await fetch(`${baseUrl}/api/tasks/${task.id}/set-time`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hours: 3 }),
      }).then((r) => r.json());
      assert.equal(setTo3h.status, 'done', 'setting time must not change completion status');

      // A second set-time call REPLACES 3h with 2h, not 3h+2h=5h — that's
      // the whole point of this being "set," not "add."
      const setTo2h = await fetch(`${baseUrl}/api/tasks/${task.id}/set-time`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hours: 2 }),
      }).then((r) => r.json());
      assert.equal(setTo2h.status, 'done');

      const draft = await fetch(`${baseUrl}/api/quests/${quest.slug}/invoices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(draft.status, 201);
      const draftBody = await draft.json();
      assert.equal(draftBody.subtotalCents, 16000, '2h @ $80 — the replaced value, not the accumulated 5h'); // 2h @ $80

      // A draft alone must not move the task to history — it's a freely
      // discardable preview, not proof anything's actually been billed
      // (see isTaskHistorical's unissuedMinutes check in tasks.js).
      const stillDraft = await (await fetch(`${baseUrl}/api/quests/${quest.slug}`)).json();
      assert.equal(stillDraft.tasks.length, 1, 'a draft invoice must not send the task to history yet');
      assert.equal(stillDraft.taskHistory.length, 0);

      // Issuing bills that 2h; the task is now done and fully billed, so it
      // should move to task history and out of the active list.
      await fetch(`${baseUrl}/api/invoices/${draftBody.id}/issue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ issueDate: '2026-06-01' }),
      });

      const detail = await (await fetch(`${baseUrl}/api/quests/${quest.slug}`)).json();
      assert.equal(detail.tasks.length, 0, 'fully billed task should have left the active list');
      assert.equal(detail.taskHistory.length, 1);
      assert.equal(detail.taskHistory[0].totalMinutesFormatted, '2h');

      // Setting more time on it afterward pulls it right back out of
      // history — never-invoiced time exists again, so it's not "fully
      // billed" anymore.
      await fetch(`${baseUrl}/api/tasks/${task.id}/set-time`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hours: 1 }),
      });
      const afterMore = await (await fetch(`${baseUrl}/api/quests/${quest.slug}`)).json();
      assert.equal(afterMore.tasks.length, 1);
      assert.equal(afterMore.taskHistory.length, 0);
    } finally {
      await stopTestServer(server, db);
    }
  })
);

test('API: deleting a task cascades to its subtasks and logged time, 404s on a missing id', async () => {
  const { server, db, baseUrl } = await startTestServer();
  try {
    const quest = await fetch(`${baseUrl}/api/quests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Delete Quest' }),
    }).then((r) => r.json());
    const parent = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questSlug: quest.slug, title: 'Parent' }),
    }).then((r) => r.json());
    const child = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questSlug: quest.slug, parentId: parent.id, title: 'Child' }),
    }).then((r) => r.json());
    await fetch(`${baseUrl}/api/tasks/${child.id}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hours: 1 }),
    });

    const del = await fetch(`${baseUrl}/api/tasks/${parent.id}`, { method: 'DELETE' });
    assert.equal(del.status, 200);

    const detail = await (await fetch(`${baseUrl}/api/quests/${quest.slug}`)).json();
    assert.equal(detail.tasks.length, 0, 'parent and child should both be gone');

    const missing = await fetch(`${baseUrl}/api/tasks/${parent.id}`, { method: 'DELETE' });
    assert.equal(missing.status, 404);
  } finally {
    await stopTestServer(server, db);
  }
});

test(
  'API: Contracts — flat and hourly drafts, render, finalize, immutability, delete-blocked-once-final',
  withBusinessConfig(async () => {
    const { server, db, baseUrl } = await startTestServer();
    try {
      const quest = await fetch(`${baseUrl}/api/quests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Contract API Quest' }),
      }).then((r) => r.json());
      await fetch(`${baseUrl}/api/quests/${quest.slug}/client`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Acme Corp', contactName: 'Bob Smith' }),
      });

      const badKind = await fetch(`${baseUrl}/api/quests/${quest.slug}/contracts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'hourly', scopeDescription: 'x' }), // missing rate/maxHours
      });
      assert.equal(badKind.status, 400);

      const flatDraft = await fetch(`${baseUrl}/api/quests/${quest.slug}/contracts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'flat',
          value: '5000.00',
          estimatedHours: '40',
          scopeDescription: 'Build a booking portal.',
          // The second description is adversarial on purpose — see the
          // draftHtml assertions below: it must render as plain text
          // inside its own numbered item, never as a heading or a nested
          // list item of its own.
          expenses: [
            { description: 'Domain renewal', amount: '15.00' },
            { description: '1. Evil — # also evil', amount: '20.00' },
          ],
        }),
      }).then((r) => r.json());
      assert.equal(flatDraft.status, 'draft');
      assert.equal(flatDraft.valueCents, 500000);

      const draftHtml = await fetch(`${baseUrl}/api/contracts/${flatDraft.id}/render`).then((r) => r.text());
      assert.match(draftHtml, /DRAFT/);
      assert.match(draftHtml, /approximately 40 hours/);
      // This client (created above with no address) must render cleanly —
      // "...Acme Corp, Attention: Bob Smith..." — not "...Acme Corp, of ,
      // Attention:..." with a visible empty clause.
      assert.match(draftHtml, /Acme Corp<\/strong>, Attention: Bob Smith/);
      assert.ok(!draftHtml.includes('{{'));
      // The general reimbursement/overhead wording is unconditional, so it
      // must appear alongside the itemized schedule too, not just replace
      // it — the hourlyDraft assertions below check the reverse (present
      // with zero expenses).
      assert.match(draftHtml, /including but not limited to/);
      assert.match(draftHtml, /own overhead or general cost of doing business/);
      assert.match(draftHtml, /for a total of \$35\.00/);
      // renderMarkdown strips *this* list's own "1. "/"2. " markers (an
      // <ol> numbers its own items) — so the adversarial description's
      // literal, user-typed "1. " below is unambiguously its own text, not
      // an artifact of the real list marker surviving into the item.
      assert.match(draftHtml, /<li>Domain renewal — \$15\.00<\/li>/);
      // The adversarial description survives as plain text in its own
      // <li> — the whole "1. Evil — # also evil" run stays inside one
      // list item, never parsed as its own nested list or heading.
      assert.match(draftHtml, /<li>1\. Evil — # also evil — \$20\.00<\/li>/);

      const finalized = await fetch(`${baseUrl}/api/contracts/${flatDraft.id}/finalize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ effectiveDate: '2026-06-01' }),
      }).then((r) => r.json());
      assert.equal(finalized.status, 'final');
      assert.equal(finalized.effectiveDate, '2026-06-01');

      // Immutability: rename the client after finalizing.
      const clientList = await (await fetch(`${baseUrl}/api/clients`)).json();
      await fetch(`${baseUrl}/api/clients/${clientList[0].id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'RENAMED — should not appear' }),
      });
      const finalHtml = await fetch(`${baseUrl}/api/contracts/${flatDraft.id}/render`).then((r) => r.text());
      assert.match(finalHtml, /Acme Corp/);
      assert.ok(!finalHtml.includes('RENAMED'));

      const deleteFinalRes = await fetch(`${baseUrl}/api/contracts/${flatDraft.id}`, { method: 'DELETE' });
      assert.equal(deleteFinalRes.status, 400); // only a draft can be deleted

      // A second, hourly contract on the same quest — independent of the first.
      const hourlyDraft = await fetch(`${baseUrl}/api/quests/${quest.slug}/contracts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'hourly', rate: '120.00', maxHours: '30', scopeDescription: 'Ongoing support.' }),
      }).then((r) => r.json());
      assert.equal(hourlyDraft.rateCents, 12000);
      assert.equal(hourlyDraft.maxHours, 30);

      const hourlyHtml = await fetch(`${baseUrl}/api/contracts/${hourlyDraft.id}/render`).then((r) => r.text());
      assert.match(hourlyHtml, /\$120\.00 per hour/);
      assert.match(hourlyHtml, /not bill more than 30/);
      // Section 3's general reimbursement/overhead wording is unconditional
      // — present on every contract, expenses or not — but the itemized
      // schedule specifically is still conditional, and must disappear
      // rather than render with an empty total or list.
      assert.match(hourlyHtml, /including but not limited to/);
      assert.match(hourlyHtml, /own overhead or general cost of doing business/);
      assert.ok(!hourlyHtml.includes('already known as of the date'));
      assert.ok(!hourlyHtml.includes('contractExpense'));

      const deleteDraftRes = await fetch(`${baseUrl}/api/contracts/${hourlyDraft.id}`, { method: 'DELETE' });
      assert.equal(deleteDraftRes.status, 200);

      const list = await (await fetch(`${baseUrl}/api/quests/${quest.slug}/contracts`)).json();
      assert.equal(list.length, 1); // the finalized flat contract is all that's left
    } finally {
      await stopTestServer(server, db);
    }
  })
);

test(
  'API: Uploading a contract — required fields, download, listed alongside generated ones, delete-blocked-on-quest',
  withBusinessConfig(async () => {
    const { server, db, baseUrl } = await startTestServer();
    try {
      const quest = await fetch(`${baseUrl}/api/quests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Upload Contract API Quest' }),
      }).then((r) => r.json());
      await fetch(`${baseUrl}/api/quests/${quest.slug}/client`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Acme Corp' }),
      });

      const missingTitle = new FormData();
      missingTitle.set('file', new Blob(['%PDF fake'], { type: 'application/pdf' }), 'agreement.pdf');
      const missingTitleRes = await fetch(`${baseUrl}/api/quests/${quest.slug}/contracts/upload`, {
        method: 'POST',
        body: missingTitle,
      });
      assert.equal(missingTitleRes.status, 400);

      const form = new FormData();
      form.set('title', 'Signed Services Agreement');
      form.set('effectiveDate', '2026-06-01');
      form.set('file', new Blob(['%PDF fake'], { type: 'application/pdf' }), 'agreement.pdf');
      const uploaded = await fetch(`${baseUrl}/api/quests/${quest.slug}/contracts/upload`, {
        method: 'POST',
        body: form,
      }).then((r) => r.json());
      assert.equal(uploaded.source, 'uploaded');
      assert.equal(uploaded.status, 'uploaded');
      assert.equal(uploaded.title, 'Signed Services Agreement');

      const download = await fetch(`${baseUrl}/api/contracts/uploaded/${uploaded.id}/download`);
      assert.equal(download.status, 200);
      assert.equal(download.headers.get('content-type'), 'application/pdf');
      assert.match(download.headers.get('content-disposition'), /attachment/);
      assert.equal(await download.text(), '%PDF fake');

      // Also a real generated draft on the same quest — listContracts()
      // must union both sources into one array.
      await fetch(`${baseUrl}/api/quests/${quest.slug}/contracts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'flat', value: '500.00', scopeDescription: 'Also build a thing.' }),
      });
      const list = await fetch(`${baseUrl}/api/quests/${quest.slug}/contracts`).then((r) => r.json());
      assert.equal(list.length, 2);
      assert.deepEqual(list.map((c) => c.source).sort(), ['generated', 'uploaded']);

      // The quest can't be deleted while the uploaded contract is still
      // there — same guard as a real contract, extended to this table.
      const deleteQuestRes = await fetch(`${baseUrl}/api/quests/${quest.slug}`, { method: 'DELETE' });
      assert.equal(deleteQuestRes.status, 400);

      const deleteRes = await fetch(`${baseUrl}/api/contracts/uploaded/${uploaded.id}`, { method: 'DELETE' });
      assert.equal(deleteRes.status, 200);
      const afterDelete = await fetch(`${baseUrl}/api/quests/${quest.slug}/contracts`).then((r) => r.json());
      assert.equal(afterDelete.length, 1);
    } finally {
      await stopTestServer(server, db);
    }
  })
);

test(
  'API: Tax worksheet — paid invoices count as revenue, expenses categorize, PATCH re-categorizes after invoicing',
  withBusinessConfig(async () => {
    const { server, db, baseUrl } = await startTestServer();
    try {
      const quest = await fetch(`${baseUrl}/api/quests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Tax API Quest', defaultRate: '100' }),
      }).then((r) => r.json());
      await fetch(`${baseUrl}/api/quests/${quest.slug}/client`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Acme Corp' }),
      });

      const task = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ questSlug: quest.slug, title: 'Work' }),
      }).then((r) => r.json());
      await fetch(`${baseUrl}/api/tasks/${task.id}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hours: 2 }),
      });

      const expense = await fetch(`${baseUrl}/api/quests/${quest.slug}/expenses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'Hosting', amount: '20.00', taxCategory: 'travel' }),
      }).then((r) => r.json());
      assert.equal(expense.taxCategory, 'travel');

      const draft = await fetch(`${baseUrl}/api/quests/${quest.slug}/invoices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }).then((r) => r.json());
      await fetch(`${baseUrl}/api/invoices/${draft.id}/issue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ issueDate: '2026-05-01' }),
      });
      await fetch(`${baseUrl}/api/invoices/${draft.id}/mark-paid`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paidDate: '2026-05-10' }),
      });

      // Re-categorizing an expense after it's been invoiced must still work
      // (it's the owner's own bookkeeping, unrelated to what was billed);
      // changing its amount at this point must not.
      const recategorized = await fetch(`${baseUrl}/api/expenses/${expense.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taxCategory: 'office_expenses' }),
      });
      assert.equal(recategorized.status, 200);
      const blockedEdit = await fetch(`${baseUrl}/api/expenses/${expense.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: '999.00' }),
      });
      assert.equal(blockedEdit.status, 400);

      const worksheet = await (await fetch(`${baseUrl}/api/tax/worksheet?year=2026`)).json();
      // The invoice's subtotal is 2h @ $100 (20000) PLUS the re-billed $20
      // expense (2000) — the expense reimbursement is real revenue too,
      // and shows up again as a deduction below, netting to zero for that
      // portion — exactly the correct treatment for a pass-through cost.
      assert.equal(worksheet.grossRevenueCents, 22000);
      assert.equal(worksheet.expenseCategories.find((c) => c.key === 'office_expenses').totalCents, 2000);
      assert.equal(worksheet.netIncomeCents, 20000);
      assert.equal(worksheet.invoices.length, 1);

      const renderRes = await fetch(`${baseUrl}/api/tax/worksheet/render?year=2026`);
      assert.equal(renderRes.status, 200);
      const html = await renderRes.text();
      assert.match(html, /not a filed tax return/);
      assert.match(html, /Office expenses/);

      const badYear = await fetch(`${baseUrl}/api/tax/worksheet?year=not-a-year`);
      assert.equal(badYear.status, 400);
    } finally {
      await stopTestServer(server, db);
    }
  })
);
