'use strict';

// No framework, no build step — this file is served exactly as written.
// Two views (bounty board, quest scroll), driven by the hash so the back
// button and bookmarks behave normally, with one dialog reused across
// add/edit/complete task actions (see MODE_FIELDS below).

// ------------------------------------------------------------------ API

// A 401 can arrive from literally any call, at any point — the session
// expired, the server restarted, someone logged out in another tab. Rather
// than surfacing a raw "request failed (401)" wherever that happens to
// occur, bounce to the login route and let it re-authenticate; render()'s
// own catch (below) knows to skip its generic error box for this exact
// case, since the pending hashchange is about to replace the screen anyway.
async function handleResponse(res) {
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    if (location.hash !== '#/login') location.hash = '#/login';
    throw new Error(data.error || 'not logged in');
  }
  if (!res.ok) throw new Error(data.error || `request failed (${res.status})`);
  return data;
}

// A 401 here means "no session yet" — the normal state on first load, not
// an error — so this deliberately doesn't go through handleResponse's
// throw-and-redirect path; the caller decides what a missing session means.
async function getSessionOrNull() {
  const res = await fetch('/api/auth/session');
  if (res.status === 401) return null;
  return handleResponse(res);
}

function getJson(url) {
  return fetch(url).then(handleResponse);
}

function sendJson(method, url, body) {
  return fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(handleResponse);
}

const API = {
  // No argument -> the board's own default (active quests only, per
  // listQuests()'s own new default — see src/core/quests.js). Pass
  // 'archived' for the Archive tab's list.
  listQuests: (status) => getJson(`/api/quests${status ? `?status=${encodeURIComponent(status)}` : ''}`),
  archiveQuest: (slug) => sendJson('POST', `/api/quests/${encodeURIComponent(slug)}/archive`, {}),
  unarchiveQuest: (slug) => sendJson('POST', `/api/quests/${encodeURIComponent(slug)}/unarchive`, {}),
  deleteQuestPermanently: (slug) =>
    fetch(`/api/quests/${encodeURIComponent(slug)}`, { method: 'DELETE' }).then(handleResponse),
  renameQuest: (slug, name) => sendJson('POST', `/api/quests/${encodeURIComponent(slug)}/name`, { name }),
  setQuestBilling: (slug, data) => sendJson('POST', `/api/quests/${encodeURIComponent(slug)}/billing`, data),
  setQuestFeatures: (slug, data) => sendJson('POST', `/api/quests/${encodeURIComponent(slug)}/features`, data),
  // stampQuestSlug (defined below, near renderTaskNode) annotates every
  // node in the tree with the quest's slug — the API's tree nodes don't
  // carry it themselves, but every task action button needs it.
  getQuest: async (slug) => {
    const quest = await getJson(`/api/quests/${encodeURIComponent(slug)}`);
    stampQuestSlug(quest.tasks, quest.slug);
    return quest;
  },
  createQuest: (data) => sendJson('POST', '/api/quests', data),
  next: (slug) => getJson(`/api/next${slug ? `?quest=${encodeURIComponent(slug)}` : ''}`),
  createTask: (data) => sendJson('POST', '/api/tasks', data),
  updateTask: (id, data) => sendJson('PATCH', `/api/tasks/${id}`, data),
  completeTask: (id, data) => sendJson('POST', `/api/tasks/${id}/complete`, data),
  setTaskTime: (id, data) => sendJson('POST', `/api/tasks/${id}/set-time`, data),
  reopenTask: (id) => sendJson('POST', `/api/tasks/${id}/reopen`, {}),
  deleteTask: (id) => fetch(`/api/tasks/${id}`, { method: 'DELETE' }).then(handleResponse),
  addLore: (questSlug, data) => sendJson('POST', `/api/quests/${encodeURIComponent(questSlug)}/lore`, data),
  searchLore: (questSlug, query) =>
    getJson(
      `/api/quests/${encodeURIComponent(questSlug)}/lore${query ? `?q=${encodeURIComponent(query)}` : ''}`
    ),
  // Not sendJson: a file upload needs multipart/form-data, which means
  // letting fetch set Content-Type itself (with the boundary) rather than
  // forcing application/json like every other write in this app.
  uploadLoreFile: (questSlug, formData) =>
    fetch(`/api/quests/${encodeURIComponent(questSlug)}/lore`, { method: 'POST', body: formData }).then(
      handleResponse
    ),
  deleteLore: (id) => fetch(`/api/lore/${id}`, { method: 'DELETE' }).then(handleResponse),
  uploadInvoiceFile: (questSlug, formData) =>
    fetch(`/api/quests/${encodeURIComponent(questSlug)}/invoices/upload`, { method: 'POST', body: formData }).then(
      handleResponse
    ),

  listClients: () => getJson('/api/clients'),
  linkClient: (questSlug, data) => sendJson('POST', `/api/quests/${encodeURIComponent(questSlug)}/client`, data),

  logExpense: (questSlug, data) => sendJson('POST', `/api/quests/${encodeURIComponent(questSlug)}/expenses`, data),
  updateExpense: (id, data) => sendJson('PATCH', `/api/expenses/${id}`, data),
  deleteExpense: (id) => fetch(`/api/expenses/${id}`, { method: 'DELETE' }).then(handleResponse),

  createInvoiceDraft: (questSlug, data) =>
    sendJson('POST', `/api/quests/${encodeURIComponent(questSlug)}/invoices`, data),
  issueInvoice: (id, data) => sendJson('POST', `/api/invoices/${id}/issue`, data),
  markInvoicePaid: (id) => fetch(`/api/invoices/${id}/mark-paid`, { method: 'POST' }).then(handleResponse),
  voidInvoice: (id) => fetch(`/api/invoices/${id}/void`, { method: 'POST' }).then(handleResponse),
  deleteInvoice: (id) => fetch(`/api/invoices/${id}`, { method: 'DELETE' }).then(handleResponse),
  // `params` is a URLSearchParams of the optional filters (clientId,
  // questSlug, status) — the Invoices page's whole list, across every quest.
  listInvoices: (params) => getJson(`/api/invoices${params && params.toString() ? `?${params}` : ''}`),
  createClientInvoiceDraft: (clientId, data) => sendJson('POST', `/api/clients/${clientId}/invoices`, data),
  getInvoiceNumbering: () => getJson('/api/settings/invoice-numbering'),
  saveInvoiceNumbering: (data) => sendJson('POST', '/api/settings/invoice-numbering', data),

  createContractDraft: (questSlug, data) =>
    sendJson('POST', `/api/quests/${encodeURIComponent(questSlug)}/contracts`, data),
  finalizeContract: (id, data) => sendJson('POST', `/api/contracts/${id}/finalize`, data),
  deleteContract: (id) => fetch(`/api/contracts/${id}`, { method: 'DELETE' }).then(handleResponse),
  uploadContractFile: (questSlug, formData) =>
    fetch(`/api/quests/${encodeURIComponent(questSlug)}/contracts/upload`, { method: 'POST', body: formData }).then(
      handleResponse
    ),
  deleteUploadedContract: (id) => fetch(`/api/contracts/uploaded/${id}`, { method: 'DELETE' }).then(handleResponse),

  getBusinessConfig: () => getJson('/api/settings/business-config'),
  saveBusinessConfig: (data) => sendJson('POST', '/api/settings/business-config', data),
  listJurisdictions: () => getJson('/api/settings/jurisdictions'),
  listTaxCategories: () => getJson('/api/settings/tax-categories'),

  getTaxWorksheet: (year) => getJson(`/api/tax/worksheet?year=${encodeURIComponent(year)}`),

  login: (profile, password) => sendJson('POST', '/api/auth/login', { profile, password }),
  logout: () => fetch('/api/auth/logout', { method: 'POST' }).then(handleResponse),
  listProfiles: () => getJson('/api/profiles'),
  createProfile: (name, password) => sendJson('POST', '/api/profiles', { name, password }),
};

// ------------------------------------------------------------------ helpers

function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
}

function formatBytes(bytes) {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function withErrorAlert(fn) {
  try {
    await fn();
  } catch (err) {
    // A plain alert() is a deliberately small solution for a rare path —
    // this only fires for the one-click reopen action; every form-driven
    // action shows its error inline in the dialog instead (see below).
    alert(err.message);
  }
}

// ------------------------------------------------------------------ routing

const app = document.getElementById('app');

// The profile the last confirmed session belongs to — set from the initial
// session check (bootstrap, below) and from a successful login, cleared on
// logout. Purely a display cache for the header (so every render() doesn't
// need its own round trip to /api/auth/session just to show a name); it's
// never what actually gates access — the session cookie is.
let currentProfileName = null;

function currentRoute() {
  const hash = location.hash.replace(/^#\/?/, '');
  if (!hash) return { name: 'board' };
  // Only the Invoices page carries a query (#/invoices?client=3&quest=slug),
  // so the path is split off first — otherwise "invoices?client=3" would be
  // read as the whole first segment and match nothing.
  const queryStart = hash.indexOf('?');
  const path = queryStart === -1 ? hash : hash.slice(0, queryStart);
  const [seg1, seg2] = path.split('/');
  if (seg1 === 'login') return { name: 'login' };
  if (seg1 === 'invoices') {
    const params = new URLSearchParams(queryStart === -1 ? '' : hash.slice(queryStart + 1));
    // A garbage client id (#/invoices?client=abc) just means "no client
    // filter", the same forgiving treatment a bad #/tax year gets below.
    const clientId = Number(params.get('client'));
    return {
      name: 'invoices',
      clientId: Number.isInteger(clientId) && clientId > 0 ? clientId : null,
      questSlug: params.get('quest') || null,
    };
  }
  if (seg1 === 'quest' && seg2) return { name: 'quest', slug: decodeURIComponent(seg2) };
  if (seg1 === 'tax') {
    // A garbage or missing year segment (#/tax, #/tax/garbage) just falls
    // through to "no year" — renderTaxView defaults that to the current
    // year rather than surfacing a client-side routing error for what's
    // really just a malformed bookmark.
    const parsedYear = seg2 ? Number(seg2) : NaN;
    return { name: 'tax', year: Number.isInteger(parsedYear) ? parsedYear : null };
  }
  return { name: 'board' };
}

// Every mutation in this app re-renders by calling render() again (see the
// delegated click/change handlers below) rather than patching the DOM in
// place — simple and always-correct, but rebuilding #app's innerHTML
// collapses page height for an instant, and the browser clamps scrollY to
// whatever the new (temporarily shorter) document allows. Left alone, that
// reads as "the page jumps to the top" on every single action, which is
// exactly what got reported for invoice/contract generation specifically —
// they're just where it's most annoying, not where the bug actually is.
//
// preserveScroll defaults to true because nearly every call site is a
// post-mutation re-render that should hold still; the two real navigation
// events (a hash actually changing, or the initial page load) are the
// deliberate opt-outs below, not the default.
// .tb-header lives outside #app (always present in the DOM, static
// markup) so render() has to manage its visibility explicitly rather than
// it just falling out of whichever view got rendered — shown once a
// profile is known and the route isn't the login screen itself; hidden
// otherwise, so an unauthenticated visitor never sees the board/tax links
// or Settings, only the login view.
function updateHeaderVisibility(route) {
  const header = document.querySelector('.tb-header');
  if (route.name === 'login' || !currentProfileName) {
    header.hidden = true;
  } else {
    header.hidden = false;
    document.getElementById('header-profile-name').textContent = currentProfileName;
  }
}

async function render({ preserveScroll = true } = {}) {
  const previousY = window.scrollY;
  const route = currentRoute();
  updateHeaderVisibility(route);
  try {
    if (route.name === 'login') {
      await renderLoginView();
    } else if (route.name === 'quest') {
      await renderQuestView(route.slug);
    } else if (route.name === 'tax') {
      await renderTaxView(route.year);
    } else if (route.name === 'invoices') {
      await renderInvoicesView(route);
    } else {
      await renderBoardView();
    }
  } catch (err) {
    // A 401 already redirected to #/login (see handleResponse) — the
    // pending hashchange is about to re-render as the login view, so
    // flashing a generic error box first would just be noise.
    if (location.hash !== '#/login') {
      app.innerHTML = `<p class="tb-error">${escapeHtml(err.message)}</p>`;
    }
  }
  if (preserveScroll) {
    // Clamped, not just replayed: the new content can be shorter than what
    // it replaced (e.g. the last item in a list just got deleted), and
    // scrolling past the actual bottom would look broken rather than merely
    // unnecessary.
    const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    window.scrollTo(0, Math.min(previousY, maxY));
  }
}

window.addEventListener('hashchange', () => render({ preserveScroll: false }));

// Checks for a session BEFORE the first render, rather than letting the
// board view's own API calls fail into the reactive 401 handling above —
// otherwise first load on an expired/missing session would flash "Reading
// the board..." (or a generic error) before bouncing to the login view.
async function bootstrap() {
  const session = await getSessionOrNull();
  currentProfileName = session ? session.profile : null;
  if (!currentProfileName && currentRoute().name !== 'login') {
    location.hash = '#/login';
  }
  await render({ preserveScroll: false });
}

window.addEventListener('DOMContentLoaded', bootstrap);

// ------------------------------------------------------------------ board view

async function renderBoardView() {
  app.innerHTML = '<p class="tb-loading">Reading the board&hellip;</p>';
  // Both lists fetched up front, same as the quest view's Active/History
  // split — toggling the Archive button then just flips which container
  // is hidden, no re-fetch and no route change (see the
  // toggle-archived-quests handler below).
  const [quests, archivedQuests, next, businessConfig] = await Promise.all([
    API.listQuests(),
    API.listQuests('archived'),
    API.next(),
    API.getBusinessConfig(),
  ]);
  const needsBusinessSetup = !businessConfig.exists || businessConfig.hasPlaceholders;

  app.innerHTML = `
    ${
      needsBusinessSetup
        ? `<div class="tb-notice">
             <p>Business info isn't set up yet — invoices can't be issued until it is.</p>
             <button type="button" class="tb-btn" data-action="open-settings">Open Settings</button>
           </div>`
        : ''
    }
    <section class="tb-next" aria-labelledby="next-heading">
      <h2 id="next-heading">What's Next</h2>
      ${
        next.length === 0
          ? '<p class="tb-empty">Nothing urgent — the board is quiet.</p>'
          // Every actionable task, not just the first several — the visual
          // cap is CSS's job now (.tb-next-list's max-height), so the list
          // scrolls to reveal the rest instead of just cutting them off.
          : `<ul class="tb-next-list">${next.map(renderNextItem).join('')}</ul>`
      }
    </section>

    <section class="tb-board" aria-labelledby="board-heading">
      <div class="tb-board__header">
        <h2 id="board-heading">Bounty Board</h2>
        <div class="tb-board__header-actions">
          <button type="button" class="tb-btn" data-action="toggle-archived-quests" aria-pressed="false">Archive</button>
          <button type="button" class="tb-btn tb-btn--primary" data-action="new-quest">Post a New Quest</button>
        </div>
      </div>

      <div id="active-quests">
        ${
          quests.length === 0
            ? '<p class="tb-empty">No quests yet. Post one to get started.</p>'
            : `<div class="tb-card-grid">${quests.map(renderQuestCard).join('')}</div>`
        }
      </div>

      <div id="archived-quests" hidden>
        ${
          archivedQuests.length === 0
            ? '<p class="tb-empty">Nothing archived yet.</p>'
            : `<ul class="tb-archive-list">${archivedQuests.map(renderArchivedQuestEntry).join('')}</ul>`
        }
      </div>
    </section>
  `;
}

function renderNextItem(t) {
  return `
    <li class="tb-next-item" data-task-id="${t.id}" data-quest-slug="${escapeHtml(t.questSlug)}"
        data-title="${escapeHtml(t.title)}" data-billable="${t.billable}"
        data-uninvoiced-own-minutes="${t.uninvoicedOwnMinutes}">
      <span class="tb-seal tb-seal--${t.urgency}" aria-hidden="true" title="${t.urgency} urgency"></span>
      <button type="button" class="tb-checkbox" role="checkbox" aria-checked="false" data-action="complete-task"
        aria-label="Mark complete: ${escapeHtml(t.title)}"></button>
      <a href="#/quest/${encodeURIComponent(t.questSlug)}" class="tb-next-item__title">${escapeHtml(t.title)}</a>
      <span class="tb-next-item__quest">${escapeHtml(t.questName)}</span>
      ${
        t.dueDate
          ? `<span class="tb-due ${t.overdue ? 'tb-due--overdue' : ''}">${t.overdue ? 'overdue since' : 'due'} ${t.dueDate}</span>`
          : ''
      }
    </li>
  `;
}

function renderQuestCard(q) {
  return `
    <a class="tb-card ${q.overdueCount > 0 ? 'tb-card--overdue' : ''}" href="#/quest/${encodeURIComponent(q.slug)}">
      ${q.overdueCount > 0 ? '<span class="tb-ribbon">Overdue</span>' : ''}
      <h3 class="tb-card__title">${escapeHtml(q.name)}</h3>
      ${q.clientName ? `<p class="tb-card__client">${escapeHtml(q.clientName)}</p>` : ''}
      <p class="tb-card__status">${escapeHtml(q.status.replace('_', ' '))}</p>
      <dl class="tb-card__stats">
        <div><dt>Open tasks</dt><dd>${q.openTaskCount}</dd></div>
        <div><dt>Time logged</dt><dd>${q.totalMinutesFormatted}</dd></div>
      </dl>
    </a>
  `;
}

// A quest with any invoice or contract — drafts included — can be
// archived but never permanently deleted (quests.deleteQuest's own two
// guards, unconditionally still in force here). Delete Permanently is
// always offered anyway rather than hidden/disabled for such a quest:
// hiding it would need the archive list to carry invoice/contract counts
// it doesn't have today, and the confirm text below already sets the
// expectation before the click ever reaches the server.
function renderArchivedQuestEntry(q) {
  return `
    <li class="tb-archive-item" data-quest-slug="${escapeHtml(q.slug)}" data-quest-name="${escapeHtml(q.name)}">
      <a href="#/quest/${encodeURIComponent(q.slug)}" class="tb-archive-item__title">${escapeHtml(q.name)}</a>
      <span class="tb-archive-item__date">Archived ${escapeHtml((q.archivedAt || '').slice(0, 10))}</span>
      <button type="button" class="tb-icon-btn tb-icon-btn--unarchive" data-action="unarchive-quest">Unarchive</button>
      <button type="button" class="tb-icon-btn tb-icon-btn--danger" data-action="delete-quest-permanently">
        Delete Permanently
      </button>
    </li>
  `;
}

// ------------------------------------------------------------------ quest view

async function renderQuestView(slug) {
  app.innerHTML = '<p class="tb-loading">Unrolling the scroll&hellip;</p>';
  const [quest, taxCategories] = await Promise.all([API.getQuest(slug), API.listTaxCategories()]);

  app.innerHTML = `
    <a href="#/" class="tb-back">&larr; Back to the board</a>
    <section class="tb-scroll">
      <header class="tb-scroll__header">
        <h2>${escapeHtml(quest.name)}${quest.status === 'archived' ? ' &mdash; ARCHIVED' : ''}</h2>
        <p class="tb-scroll__meta">
          ${escapeHtml(quest.status.replace('_', ' '))}
          ${
            quest.billingMode === 'flat'
              ? ` &middot; ${escapeHtml(quest.flatFeeFormatted)} flat`
              : quest.defaultRateCents > 0
                ? ` &middot; ${escapeHtml(quest.defaultRateFormatted)}/hr`
                : ''
          }
          &middot; ${escapeHtml(quest.totalMinutesFormatted)} logged
          <button type="button" class="tb-icon-btn" data-action="quest-settings"
            data-quest-slug="${escapeHtml(quest.slug)}" data-quest-name="${escapeHtml(quest.name)}"
            data-billing-mode="${quest.billingMode}"
            data-default-rate-cents="${quest.defaultRateCents}" data-flat-fee-cents="${quest.flatFeeCents ?? ''}"
            data-invoiceable="${quest.invoiceable}" data-contracts-enabled="${quest.contractsEnabled}"
            data-expenses-enabled="${quest.expensesEnabled}"
            aria-label="Quest settings">&#9881;</button>
        </p>
        ${quest.localDir ? `<p class="tb-scroll__dir"><code>${escapeHtml(quest.localDir)}</code></p>` : ''}
        ${quest.notes ? `<p class="tb-scroll__notes">${escapeHtml(quest.notes)}</p>` : ''}
        <p class="tb-scroll__client">
          ${
            quest.client
              ? `Client: <strong>${escapeHtml(quest.client.name)}</strong>`
              : '<span class="tb-empty">No client linked</span>'
          }
          <button type="button" class="tb-icon-btn" data-action="edit-client" data-quest-slug="${escapeHtml(quest.slug)}">
            ${quest.client ? 'Change' : '+ Link Client'}
          </button>
        </p>
        <p class="tb-scroll__archive">
          ${
            quest.status === 'archived'
              ? `This quest is archived — off the bounty board, still here and in the Archive tab.
                 <button type="button" class="tb-icon-btn tb-icon-btn--unarchive" data-action="unarchive-quest" data-quest-slug="${escapeHtml(quest.slug)}">Unarchive</button>`
              : `<button type="button" class="tb-icon-btn" data-action="archive-quest" data-quest-slug="${escapeHtml(quest.slug)}" data-quest-name="${escapeHtml(quest.name)}">Archive Quest</button>`
          }
        </p>
      </header>

      <div class="tb-task-tabs">
        <button type="button" class="tb-btn tb-task-tab" data-action="show-active-tasks" aria-pressed="true">Active</button>
        <button type="button" class="tb-btn tb-task-tab" data-action="show-task-history" aria-pressed="false">History</button>
      </div>

      <div class="tb-task-tree" id="active-tasks">
        ${
          quest.tasks.length === 0
            ? '<p class="tb-empty">No tasks yet. The quest awaits its first step.</p>'
            : quest.tasks.map(renderTaskNode).join('')
        }
      </div>

      <!-- A top-level task moves here, with its whole subtree, once it and
           everything under it is done and every minute has been billed —
           see isTaskHistorical in src/core/tasks.js. Read-only: nothing
           left to do or bill, so no action buttons. -->
      <div class="tb-task-tree" id="task-history" hidden>
        ${
          quest.taskHistory.length === 0
            ? '<p class="tb-empty">Nothing billed yet.</p>'
            : quest.taskHistory.map(renderHistoryTaskNode).join('')
        }
      </div>

      <button type="button" class="tb-btn" data-action="new-task" data-quest-slug="${escapeHtml(quest.slug)}">
        + Add Major Task
      </button>
    </section>

    ${
      quest.expensesEnabled || quest.expenses.length > 0
        ? `<section class="tb-expenses" aria-labelledby="expenses-heading" data-quest-slug="${escapeHtml(quest.slug)}">
      <div class="tb-board__header">
        <h2 id="expenses-heading">Expenses</h2>
        ${
          quest.expensesEnabled
            ? `<button type="button" class="tb-btn" data-action="new-expense" data-quest-slug="${escapeHtml(quest.slug)}">
          + Log Expense
        </button>`
            : ''
        }
      </div>
      ${
        !quest.expensesEnabled
          ? '<p class="tb-empty">Expenses are turned off for this quest. Anything already logged stays here.</p>'
          : ''
      }
      <ul class="tb-expense-list">
        ${
          quest.expenses.length === 0
            ? '<li class="tb-empty">No expenses logged.</li>'
            : quest.expenses.map((expense) => renderExpenseEntry(expense, taxCategories)).join('')
        }
      </ul>
    </section>`
        : ''
    }

    ${
      quest.invoiceable || quest.invoices.length > 0
        ? `<section class="tb-invoices" aria-labelledby="invoices-heading" data-quest-slug="${escapeHtml(quest.slug)}">
      <div class="tb-board__header">
        <h2 id="invoices-heading">Invoices</h2>
        ${
          quest.invoiceable
            ? `<div class="tb-board__header-actions">
          <button type="button" class="tb-btn" data-action="upload-invoice" data-quest-slug="${escapeHtml(quest.slug)}">
            Upload Invoice
          </button>
          <button type="button" class="tb-btn" data-action="new-invoice" data-quest-slug="${escapeHtml(quest.slug)}"
            data-quest-name="${escapeHtml(quest.name)}"
            data-billing-mode="${quest.billingMode}" data-default-rate-cents="${quest.defaultRateCents}"
            data-flat-fee-formatted="${escapeHtml(quest.flatFeeFormatted ?? '')}"
            data-invoiceable="${quest.invoiceable}" data-contracts-enabled="${quest.contractsEnabled}"
            data-expenses-enabled="${quest.expensesEnabled}">
            + Generate Invoice
          </button>
        </div>`
            : ''
        }
      </div>
      ${
        !quest.invoiceable
          ? '<p class="tb-empty">Invoicing is turned off for this quest. Anything already issued stays here.</p>'
          : ''
      }
      <ul class="tb-invoice-list">
        ${
          quest.invoices.length === 0
            ? '<li class="tb-empty">No invoices yet.</li>'
            : quest.invoices.map(renderInvoiceEntry).join('')
        }
      </ul>
    </section>`
        : ''
    }

    ${
      quest.contractsEnabled || quest.contracts.length > 0
        ? `<section class="tb-contracts" aria-labelledby="contracts-heading" data-quest-slug="${escapeHtml(quest.slug)}">
      <div class="tb-board__header">
        <h2 id="contracts-heading">Contracts</h2>
        ${
          quest.contractsEnabled
            ? `<div class="tb-board__header-actions">
          <button type="button" class="tb-btn" data-action="upload-contract" data-quest-slug="${escapeHtml(quest.slug)}">
            Upload Contract
          </button>
          <button type="button" class="tb-btn" data-action="new-contract" data-quest-slug="${escapeHtml(quest.slug)}"
            data-billing-mode="${quest.billingMode}" data-rate-formatted="${escapeHtml(quest.defaultRateFormatted)}"
            data-flat-fee-formatted="${escapeHtml(quest.flatFeeFormatted ?? '')}">
            + Generate Contract
          </button>
        </div>`
            : ''
        }
      </div>
      ${
        !quest.contractsEnabled
          ? '<p class="tb-empty">Contracts are turned off for this quest. Anything already finalized stays here.</p>'
          : ''
      }
      <ul class="tb-contract-list">
        ${
          quest.contracts.length === 0
            ? '<li class="tb-empty">No contracts yet.</li>'
            : quest.contracts.map(renderContractEntry).join('')
        }
      </ul>
    </section>`
        : ''
    }

    <section class="tb-lore" aria-labelledby="lore-heading" data-quest-slug="${escapeHtml(quest.slug)}">
      <div class="tb-board__header">
        <h2 id="lore-heading">Lore</h2>
        <button type="button" class="tb-btn" data-action="new-lore" data-quest-slug="${escapeHtml(quest.slug)}">
          + Add Lore
        </button>
      </div>
      <form id="lore-search-form" class="tb-lore__search">
        <input type="search" id="lore-search-input" placeholder="Search lore&hellip; (empty = show all)" />
      </form>
      <p class="tb-lore__drop-hint">Drop a file here to add it.</p>
      <ul class="tb-lore-list" id="lore-list">${renderLoreList(quest.lore)}</ul>
    </section>
  `;

  document.getElementById('lore-search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    refreshLoreList(quest.slug, document.getElementById('lore-search-input').value);
  });

  wireLoreDropzone(document.querySelector('.tb-lore'), quest.slug);
}

// taxCategory stays editable even after invoicing (src/core/expenses.js's
// updateExpense treats it as pure bookkeeping metadata, unlike every other
// field on an invoiced expense) — so this select has no invoiced/uninvoiced
// gate the way the Delete button below does.
function renderExpenseEntry(expense, taxCategories) {
  const categoryOptions = [
    `<option value="" ${expense.taxCategory ? '' : 'selected'}>Uncategorized</option>`,
    ...taxCategories.map(
      (c) => `<option value="${c.key}" ${expense.taxCategory === c.key ? 'selected' : ''}>${escapeHtml(c.label)}</option>`
    ),
  ].join('');

  return `
    <li class="tb-expense-item" data-expense-id="${expense.id}" data-description="${escapeHtml(expense.description)}"
        data-amount-formatted="${escapeHtml(expense.amountCentsFormatted)}" data-invoiced="${Boolean(expense.invoiceId)}">
      <span class="tb-expense-item__desc">${escapeHtml(expense.description)}</span>
      <span class="tb-expense-item__amount">${expense.amountCentsFormatted}</span>
      <span class="tb-due">${expense.invoiceId ? 'invoiced' : 'uninvoiced'}</span>
      <select class="tb-expense-item__category" data-action="set-expense-category"
        aria-label="Tax category for ${escapeHtml(expense.description)}">${categoryOptions}</select>
      ${
        expense.invoiceId
          ? ''
          : `<button type="button" class="tb-icon-btn" data-action="delete-expense" aria-label="Delete ${escapeHtml(expense.description)}">Delete</button>`
      }
    </li>
  `;
}

const INVOICE_STATUS_ACTIONS = {
  draft: [
    ['issue-invoice', 'Issue'],
    ['delete-invoice', 'Delete'],
  ],
  issued: [
    ['mark-paid-invoice', 'Mark Paid'],
    ['void-invoice', 'Void'],
  ],
  paid: [],
  void: [],
};

// An uploaded invoice never has a 'draft' status at all (see
// invoices.createUploadedInvoice) and can be deleted at any status —
// unlike a generated invoice, it has no gapless number or frozen snapshot
// for the "issued is permanent" rule to protect (see invoices.js's
// deleteInvoice). No 'issue' action either: there's nothing to allocate a
// number for.
const UPLOADED_INVOICE_STATUS_ACTIONS = {
  issued: [
    ['mark-paid-invoice', 'Mark Paid'],
    ['void-invoice', 'Void'],
    ['delete-invoice', 'Delete'],
  ],
  paid: [['delete-invoice', 'Delete']],
  void: [['delete-invoice', 'Delete']],
};

// One invoice row. `meta` is an optional second line — the Invoices page
// passes who it's for, which quests it covers and when; the quest view,
// where all of that is obvious, passes nothing. It is deliberately NOT a
// second parameter of renderInvoiceEntry: the quest view calls
// quest.invoices.map(renderInvoiceEntry), and Array.map hands its callback
// (element, index, array), so an options argument there would silently
// receive the index.
function renderInvoiceRow(invoice, meta) {
  const isUploaded = invoice.source === 'uploaded';
  const actions = (isUploaded ? UPLOADED_INVOICE_STATUS_ACTIONS : INVOICE_STATUS_ACTIONS)[invoice.status] || [];
  const displayNumber = invoice.externalNumber || invoice.number || 'Draft';
  // /download serves the uploaded file as-is; /render would otherwise hit
  // getRenderData()'s deliberate refusal for source='uploaded' — there's
  // nothing generated here to render.
  const viewHref = `/api/invoices/${invoice.id}/${isUploaded ? 'download' : 'render'}`;
  return `
    <li class="tb-invoice-item" data-invoice-id="${invoice.id}" data-source="${invoice.source}" data-scope="${invoice.scope}">
      <span class="tb-invoice-item__number">
        ${escapeHtml(displayNumber)}${isUploaded ? ' <span class="tb-uploaded-flag">Uploaded</span>' : ''}${
    invoice.scope === 'client' ? ' <span class="tb-client-invoice-flag">Client invoice</span>' : ''
  }
      </span>
      <span class="tb-due">${escapeHtml(invoice.status)}</span>
      <span class="tb-invoice-item__amount">${invoice.totalCentsFormatted}</span>
      <a class="tb-icon-btn" href="${viewHref}" target="_blank" rel="noopener noreferrer">View</a>
      ${actions
        .map(([action, label]) => `<button type="button" class="tb-icon-btn" data-action="${action}">${label}</button>`)
        .join('')}
      ${meta ? `<span class="tb-invoice-item__meta">${meta}</span>` : ''}
    </li>
  `;
}

function renderInvoiceEntry(invoice) {
  return renderInvoiceRow(invoice, '');
}

// A row on the Invoices page: the same row, plus a line saying who it's for,
// which quest(s) it covers, and when — a draft has no issue date yet, so it
// shows when it was made instead.
function renderInvoicePageEntry(invoice) {
  const questNames = invoice.quests.map((q) => escapeHtml(q.name)).join(', ');
  const when = invoice.issueDate
    ? `Issued ${escapeHtml(invoice.issueDate)}`
    : `Draft started ${escapeHtml(invoice.createdAt.slice(0, 10))}`;
  const parts = [escapeHtml(invoice.clientName ?? ''), questNames, when].filter(Boolean);
  return renderInvoiceRow(invoice, parts.join(' &middot; '));
}

const CONTRACT_STATUS_ACTIONS = {
  draft: [
    ['finalize-contract', 'Finalize'],
    ['delete-contract', 'Delete'],
  ],
  final: [],
  // A synthetic status (contracts.mapUploadedContractRow) — an upload has
  // no draft/final distinction of its own, and can always be deleted, the
  // same "no numbering/snapshot to protect" reasoning as an uploaded
  // invoice. No Finalize action: there's nothing here to finalize.
  uploaded: [['delete-contract', 'Delete']],
};

function contractPaymentSummary(contract) {
  if (contract.source === 'uploaded') return contract.title;
  return contract.kind === 'flat'
    ? `${contract.valueCentsFormatted} flat`
    : `${contract.rateCentsFormatted}/hr, max ${contract.maxHours}h`;
}

function renderContractEntry(contract) {
  const isUploaded = contract.source === 'uploaded';
  const actions = CONTRACT_STATUS_ACTIONS[contract.status] || [];
  // /contracts/uploaded/:id/download serves the file as-is; a generated
  // contract's own /contracts/:id/render would 404 for an uploaded row —
  // they live in a different table entirely (contracts.js).
  const viewHref = isUploaded
    ? `/api/contracts/uploaded/${contract.id}/download`
    : `/api/contracts/${contract.id}/render`;
  return `
    <li class="tb-contract-item" data-contract-id="${contract.id}" data-source="${contract.source}">
      <span class="tb-contract-item__kind">
        ${escapeHtml(contractPaymentSummary(contract))}${isUploaded ? ' <span class="tb-uploaded-flag">Uploaded</span>' : ''}
      </span>
      <span class="tb-due">${escapeHtml(contract.status)}</span>
      <a class="tb-icon-btn" href="${viewHref}" target="_blank" rel="noopener noreferrer">View</a>
      ${actions
        .map(([action, label]) => `<button type="button" class="tb-icon-btn" data-action="${action}">${label}</button>`)
        .join('')}
    </li>
  `;
}

function renderLoreList(entries) {
  return entries.length === 0
    ? '<li class="tb-empty">No lore filed yet.</li>'
    : entries.map(renderLoreEntry).join('');
}

/** Re-fetches just the lore list for a search/listing query and swaps
 *  #lore-list's contents in place — the rest of the quest view (tasks,
 *  header) doesn't need to reload just because the lore search changed. */
async function refreshLoreList(questSlug, query) {
  await withErrorAlert(async () => {
    const results = await API.searchLore(questSlug, query);
    document.getElementById('lore-list').innerHTML = renderLoreList(results);
  });
}

function renderLoreEntry(entry) {
  let content;
  if (entry.kind === 'url') {
    const safeUrl = escapeHtml(entry.url);
    content = `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer">${safeUrl}</a>`;
  } else if (entry.kind === 'file') {
    content = `<a href="/api/lore/${entry.id}/download">${escapeHtml(entry.originalFilename)}</a> (${formatBytes(entry.sizeBytes)})`;
  } else {
    content = `<p class="tb-lore-item__note">${escapeHtml(entry.note)}</p>`;
  }

  return `
    <li class="tb-lore-item" data-lore-id="${entry.id}" data-title="${escapeHtml(entry.title)}">
      <div class="tb-lore-item__row">
        <span class="tb-lore-kind tb-lore-kind--${entry.kind}">${entry.kind}</span>
        <strong class="tb-lore-item__title">${escapeHtml(entry.title)}</strong>
        <span class="tb-lore-item__date">${escapeHtml(entry.createdAt.slice(0, 10))}</span>
        <button type="button" class="tb-icon-btn" data-action="delete-lore" aria-label="Delete ${escapeHtml(entry.title)}">
          Delete
        </button>
      </div>
      ${content}
      ${entry.kind !== 'note' && entry.note ? `<p class="tb-lore-item__note">${escapeHtml(entry.note)}</p>` : ''}
    </li>
  `;
}

/** Lets a file be dropped directly onto the Lore section — uploads it
 *  immediately with its own filename as the title, bypassing the dialog
 *  entirely, same endpoint either way. Re-attached fresh on every render
 *  since the section itself is rebuilt each time. */
function wireLoreDropzone(section, questSlug) {
  if (!section) return;

  section.addEventListener('dragover', (e) => {
    e.preventDefault();
    section.classList.add('tb-lore--dragover');
  });
  section.addEventListener('dragleave', () => section.classList.remove('tb-lore--dragover'));
  section.addEventListener('drop', async (e) => {
    e.preventDefault();
    section.classList.remove('tb-lore--dragover');
    const file = e.dataTransfer.files[0];
    if (!file) return;

    const form = new FormData();
    form.set('title', file.name);
    form.set('file', file);
    await withErrorAlert(async () => {
      await API.uploadLoreFile(questSlug, form);
      await render();
    });
  });
}

function renderTaskNode(node) {
  const rowClasses = ['tb-task'];
  if (node.status === 'done') rowClasses.push('tb-task--done');
  if (node.overdue) rowClasses.push('tb-task--overdue');

  return `
    <div class="${rowClasses.join(' ')}"
         data-task-id="${node.id}" data-quest-slug="${escapeHtml(node.questSlugForRow || '')}"
         data-title="${escapeHtml(node.title)}" data-urgency="${node.urgency}"
         data-due-date="${node.dueDate || ''}" data-note="${escapeHtml(node.note || '')}"
         data-uninvoiced-own-minutes="${node.uninvoicedOwnMinutes}" data-billable="${node.billable}">
      <div class="tb-task__row">
        <span class="tb-seal tb-seal--${node.urgency}" aria-hidden="true" title="${node.urgency} urgency"></span>
        <button type="button" class="tb-checkbox" role="checkbox" aria-checked="${node.status === 'done'}"
          data-action="${node.status === 'done' ? 'reopen-task' : 'complete-task'}"
          aria-label="${node.status === 'done' ? 'Reopen' : 'Mark complete'}: ${escapeHtml(node.title)}"></button>
        <span class="tb-task__title">${escapeHtml(node.title)}</span>
        ${
          node.dueDate
            ? `<span class="tb-due ${node.overdue ? 'tb-due--overdue' : ''}">${node.overdue ? 'overdue since' : 'due'} ${node.dueDate}</span>`
            : ''
        }
        ${node.billable ? '' : '<span class="tb-task__nonbillable">Non-billable</span>'}
        <span class="tb-task__time">${node.uninvoicedMinutesFormatted}</span>
        ${
          node.invoicedMinutes > 0
            ? `<span class="tb-task__billed">Billed: ${node.invoicedMinutesFormatted}</span>`
            : ''
        }
        <button type="button" class="tb-icon-btn" data-action="edit-task">Edit</button>
        <button type="button" class="tb-icon-btn" data-action="add-subtask">+ Subtask</button>
        ${
          node.status === 'done'
            ? '<button type="button" class="tb-icon-btn" data-action="reopen-task">Reopen</button>'
            : ''
        }
      </div>
      ${node.note ? `<p class="tb-task__note">${escapeHtml(node.note)}</p>` : ''}
      ${
        node.children.length > 0
          ? `<div class="tb-task__children">${node.children.map(renderTaskNode).join('')}</div>`
          : ''
      }
    </div>
  `;
}

// The quest slug isn't part of a task node from the API, but every action
// button needs it (to call the right endpoint / navigate back). Rather than
// thread it through every recursive call, stamp it onto each node once,
// right after the tree comes back — renderTaskNode reads it from there.
function stampQuestSlug(nodes, slug) {
  for (const node of nodes) {
    node.questSlugForRow = slug;
    stampQuestSlug(node.children, slug);
  }
}

// No urgency seal, no checkbox, no action buttons — everything in this
// subtree is done and fully billed, so there's nothing left to act on.
// Deliberately not .tb-task--done: that class strikes through the title,
// which is meant to distinguish a finished item from open ones sitting
// next to it in the same list — here every row is finished, so it'd just
// be uniform noise rather than distinguishing anything.
function renderHistoryTaskNode(node) {
  return `
    <div class="tb-task tb-task--history" data-task-id="${node.id}">
      <div class="tb-task__row">
        <span class="tb-task__title">${escapeHtml(node.title)}</span>
        <span class="tb-task__billed">${node.totalMinutesFormatted} billed</span>
        ${
          node.completedAt
            ? `<span class="tb-due">completed ${escapeHtml(node.completedAt.slice(0, 10))}</span>`
            : ''
        }
      </div>
      ${node.note ? `<p class="tb-task__note">${escapeHtml(node.note)}</p>` : ''}
      ${
        node.children.length > 0
          ? `<div class="tb-task__children">${node.children.map(renderHistoryTaskNode).join('')}</div>`
          : ''
      }
    </div>
  `;
}

// ------------------------------------------------------------------ tax view

function renderTaxCategoryRow(category) {
  return `
    <tr${category.count === 0 ? ' class="tb-empty"' : ''}>
      <td>${escapeHtml(category.label)}</td>
      <td>${escapeHtml(category.lineNumber)}</td>
      <td class="tb-right">${category.count}</td>
      <td class="tb-right">${category.totalCentsFormatted}</td>
    </tr>
  `;
}

function renderUncategorizedRow(uncategorized) {
  return `
    <tr class="tb-tax-table__flag-row">
      <td class="tb-tax-table__flag-label">Uncategorized &mdash; needs review</td>
      <td></td>
      <td class="tb-right">${uncategorized.count}</td>
      <td class="tb-right">${uncategorized.totalCentsFormatted}</td>
    </tr>
  `;
}

function renderTaxInvoiceRow(invoice) {
  return `
    <tr>
      <td>${escapeHtml(invoice.number)}</td>
      <td>${escapeHtml(invoice.issueDate)}</td>
      <td>${escapeHtml(invoice.clientName || '')}</td>
      <td>${escapeHtml(invoice.status)}</td>
      <td>${invoice.paidDate ? escapeHtml(invoice.paidDate) : '&mdash;'}</td>
      <td class="tb-right">${invoice.totalCentsFormatted}</td>
    </tr>
  `;
}

// Always fetched fresh, same as every other view — there's no stored,
// mutable "worksheet" entity to load, just today's invoices/expenses
// aggregated on demand (see src/core/tax.js's module comment).
async function renderTaxView(year) {
  app.innerHTML = '<p class="tb-loading">Tallying the ledger&hellip;</p>';
  const data = await API.getTaxWorksheet(year || new Date().getFullYear());

  app.innerHTML = `
    <a href="#/" class="tb-back">&larr; Back to the board</a>
    <section class="tb-tax" aria-labelledby="tax-heading">
      <div class="tb-board__header">
        <h2 id="tax-heading">Tax Worksheet &mdash; ${data.year}</h2>
        <div class="tb-tax__nav">
          <a href="#/tax/${data.year - 1}" class="tb-icon-btn">&larr; ${data.year - 1}</a>
          <a href="#/tax/${data.year + 1}" class="tb-icon-btn">${data.year + 1} &rarr;</a>
          <a class="tb-btn" href="/api/tax/worksheet/render?year=${data.year}" target="_blank" rel="noopener noreferrer">
            View / Print
          </a>
        </div>
      </div>

      <p class="tb-tax__disclaimer">
        Bookkeeping summary only, generated from what's logged here &mdash; not a filed return, and not tax advice.
        Confirm figures and CRA line numbers with an accountant before filing anything.
      </p>

      <dl class="tb-tax__summary">
        <div><dt>Gross revenue</dt><dd>${data.grossRevenueCentsFormatted}</dd></div>
        <div><dt>Total expenses</dt><dd>${data.totalExpensesCentsFormatted}</dd></div>
        <div><dt>Net income</dt><dd>${data.netIncomeCentsFormatted}</dd></div>
        <div><dt>GST collected</dt><dd>${data.gstCollectedCentsFormatted}</dd></div>
        <div><dt>PST collected</dt><dd>${data.pstCollectedCentsFormatted}</dd></div>
      </dl>

      <h3>Expenses by category</h3>
      <table class="tb-tax-table">
        <thead>
          <tr><th>Category</th><th>Line #</th><th class="tb-right">Count</th><th class="tb-right">Amount</th></tr>
        </thead>
        <tbody>
          ${data.expenseCategories.map(renderTaxCategoryRow).join('')}
          ${data.uncategorizedExpenses.count > 0 ? renderUncategorizedRow(data.uncategorizedExpenses) : ''}
        </tbody>
      </table>

      <h3>Invoice register</h3>
      ${
        data.invoices.length === 0
          ? '<p class="tb-empty">No invoices issued this year.</p>'
          : `<table class="tb-tax-table">
               <thead>
                 <tr><th>Number</th><th>Issued</th><th>Client</th><th>Status</th><th>Paid</th><th class="tb-right">Total</th></tr>
               </thead>
               <tbody>${data.invoices.map(renderTaxInvoiceRow).join('')}</tbody>
             </table>`
      }
    </section>
  `;
}

// ------------------------------------------------------------------ invoices view

// Quests the last client invoice left out, and why — set just before the
// page re-renders after creating one, shown once, then cleared. Module state
// rather than a route parameter because it describes one action that just
// happened, not something a bookmarked URL should reproduce.
let pendingInvoiceNotice = null;

async function renderInvoicesView({ clientId, questSlug }) {
  app.innerHTML = '<p class="tb-loading">Sorting the ledger&hellip;</p>';

  const filters = new URLSearchParams();
  if (clientId) filters.set('clientId', clientId);
  if (questSlug) filters.set('questSlug', questSlug);

  let invoiceList;
  try {
    invoiceList = await API.listInvoices(filters);
  } catch (err) {
    // A stale bookmark (a quest that's since been deleted) would otherwise
    // strand the page on an error box with no way back. Clear the filters
    // instead; with none left to be wrong, a second failure is a real one.
    if (clientId || questSlug) {
      location.hash = '#/invoices';
      return;
    }
    throw err;
  }
  const [clientList, activeQuests, archivedQuests] = await Promise.all([
    API.listClients(),
    API.listQuests(),
    API.listQuests('archived'),
  ]);
  const questList = [...activeQuests, ...archivedQuests].sort((a, b) => a.name.localeCompare(b.name));

  const notice = pendingInvoiceNotice;
  pendingInvoiceNotice = null;
  const isFiltered = Boolean(clientId || questSlug);

  app.innerHTML = `
    <a href="#/" class="tb-back">&larr; Back to the board</a>
    <section class="tb-invoices-page" aria-labelledby="invoices-page-heading">
      <div class="tb-board__header">
        <h2 id="invoices-page-heading">Invoices</h2>
        <div class="tb-board__header-actions">
          <button type="button" class="tb-btn" data-action="invoice-numbering">Invoice Settings</button>
          <button type="button" class="tb-btn tb-btn--primary" data-action="new-client-invoice"
            data-client-id="${clientId ?? ''}">Generate an Invoice</button>
        </div>
      </div>

      ${notice ? `<div class="tb-notice" role="status"><p>${notice}</p></div>` : ''}

      <div class="tb-invoice-filters">
        <label>
          Client
          <select id="invoice-filter-client">
            <option value="">All clients</option>
            ${clientList
              .map(
                (c) =>
                  `<option value="${c.id}"${c.id === clientId ? ' selected' : ''}>${escapeHtml(c.name)}</option>`
              )
              .join('')}
          </select>
        </label>
        <label>
          Quest
          <select id="invoice-filter-quest">
            <option value="">All quests</option>
            ${questList
              .map(
                (q) =>
                  `<option value="${escapeHtml(q.slug)}"${q.slug === questSlug ? ' selected' : ''}>${escapeHtml(q.name)}</option>`
              )
              .join('')}
          </select>
        </label>
        ${isFiltered ? '<a href="#/invoices" class="tb-icon-btn">Clear filters</a>' : ''}
      </div>

      <ul class="tb-invoice-list">
        ${
          invoiceList.length === 0
            ? `<li class="tb-empty">${isFiltered ? 'No invoices match those filters.' : 'No invoices yet.'}</li>`
            : invoiceList.map(renderInvoicePageEntry).join('')
        }
      </ul>
    </section>
  `;

  // Wired directly rather than through the #app delegated listener: these
  // two elements are rebuilt with the page, and a filter change is just a
  // route change (so the back button and a refresh both keep it).
  const applyFilters = () => {
    const next = new URLSearchParams();
    const client = document.getElementById('invoice-filter-client').value;
    const quest = document.getElementById('invoice-filter-quest').value;
    if (client) next.set('client', client);
    if (quest) next.set('quest', quest);
    const query = next.toString();
    location.hash = `#/invoices${query ? `?${query}` : ''}`;
  };
  document.getElementById('invoice-filter-client').addEventListener('change', applyFilters);
  document.getElementById('invoice-filter-quest').addEventListener('change', applyFilters);
}

// ------------------------------------------------------------------ login view

// Not a <dialog> like the other 11 forms in this app — every one of those
// assumes an authenticated page behind it (they're opened from buttons that
// only exist once the header is visible). This is the one view that has to
// work with nothing else in the page wired up yet, so it owns #app wholesale
// the same way renderBoardView/renderQuestView/renderTaxView do, and wires
// its own form listeners fresh on every render rather than going through
// #app's delegated click listener (below) — that listener assumes a
// board/quest-shaped container (.tb-task, .tb-lore-item, etc.) to find
// context from, which doesn't apply here.
async function renderLoginView() {
  app.innerHTML = '<p class="tb-loading">Reading the roster&hellip;</p>';
  const profileList = await API.listProfiles();

  app.innerHTML = `
    <section class="tb-login" aria-labelledby="login-heading">
      <h2 id="login-heading">Welcome back</h2>
      ${
        profileList.length === 0
          ? '<p class="tb-empty">No profiles yet &mdash; create one below to get started.</p>'
          : `<form id="login-form">
               <label class="tb-field">
                 Profile
                 <select name="profile" required>
                   ${profileList.map((p) => `<option value="${escapeHtml(p.name)}">${escapeHtml(p.name)}</option>`).join('')}
                 </select>
               </label>
               <label class="tb-field">
                 Password
                 <input type="password" name="password" autocomplete="current-password" required />
               </label>
               <p class="tb-dialog__error" id="login-form-error" role="alert"></p>
               <div class="tb-dialog__actions">
                 <button type="submit" class="tb-btn tb-btn--primary">Log In</button>
               </div>
             </form>`
      }

      <button type="button" class="tb-btn tb-login__toggle-create" id="login-toggle-create">+ Create a new profile</button>

      <form id="create-profile-form" hidden>
        <label class="tb-field">
          Profile name
          <input type="text" name="name" autocomplete="off" pattern="[A-Za-z0-9][A-Za-z0-9_-]*" required />
        </label>
        <label class="tb-field">
          Password
          <input type="password" name="password" autocomplete="new-password" required />
        </label>
        <label class="tb-field">
          Confirm password
          <input type="password" name="confirmPassword" autocomplete="new-password" required />
        </label>
        <p class="tb-dialog__error" id="create-profile-form-error" role="alert"></p>
        <div class="tb-dialog__actions">
          <button type="button" class="tb-btn" id="login-toggle-cancel-create">Cancel</button>
          <button type="submit" class="tb-btn tb-btn--primary">Create &amp; Log In</button>
        </div>
      </form>
    </section>
  `;

  // After a successful login/create, land on the board — same
  // same-hash-fallback idiom questForm's own submit handler uses, since
  // setting location.hash to what it already is wouldn't fire hashchange.
  async function enterApp(profileName) {
    currentProfileName = profileName;
    const target = '#/';
    if (location.hash === target) await render({ preserveScroll: false });
    else location.hash = target;
  }

  const loginForm = document.getElementById('login-form');
  if (loginForm) {
    loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const errorEl = document.getElementById('login-form-error');
      try {
        const result = await API.login(loginForm.elements.profile.value, loginForm.elements.password.value);
        await enterApp(result.profile);
      } catch (err) {
        errorEl.textContent = err.message;
      }
    });
  }

  const createForm = document.getElementById('create-profile-form');
  const toggleCreateBtn = document.getElementById('login-toggle-create');
  toggleCreateBtn.addEventListener('click', () => {
    createForm.hidden = false;
    toggleCreateBtn.hidden = true;
  });
  document.getElementById('login-toggle-cancel-create').addEventListener('click', () => {
    createForm.reset();
    document.getElementById('create-profile-form-error').textContent = '';
    createForm.hidden = true;
    toggleCreateBtn.hidden = false;
  });

  createForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errorEl = document.getElementById('create-profile-form-error');
    const name = createForm.elements.name.value;
    const password = createForm.elements.password.value;
    if (password !== createForm.elements.confirmPassword.value) {
      errorEl.textContent = 'Passwords do not match.';
      return;
    }
    try {
      await API.createProfile(name, password);
      const result = await API.login(name, password);
      await enterApp(result.profile);
    } catch (err) {
      errorEl.textContent = err.message;
    }
  });
}

// ------------------------------------------------------------------ quest dialog

const questDialog = document.getElementById('quest-dialog');
const questForm = document.getElementById('quest-form');
const questFormError = document.getElementById('quest-form-error');

// "Invoiceable" gates the whole billing section — unchecked (the default)
// is a quest with no pricing at all, same "not priced yet" state
// createQuest has always allowed, and the same unchecked-by-default UX the
// old client-side-only "Billable" checkbox already had (this is that same
// checkbox, renamed to match the real persisted flag it now controls — see
// schema/013-quest-feature-flags.sql). Checking it reveals the same
// flat/hourly data-field toggle the quest-settings and contract dialogs
// use, and makes whichever amount is currently relevant required, so the
// dialog can't be submitted with "invoiceable" checked but no actual rate
// or fee entered. Contracts/Expenses have no such gate — they're plain
// checkboxes, checked by default, with nothing else on this dialog to
// show or hide.
const QUEST_BILLING_FIELDS = { hourly: ['hourly'], flat: ['flat'] };

function updateNewQuestFieldVisibility() {
  const invoiceable = questForm.elements.invoiceable.checked;
  const mode = questForm.elements.billingMode.value;

  questForm.querySelector('[data-field="billing-mode"]').hidden = !invoiceable;
  for (const el of questForm.querySelectorAll('[data-field="hourly"], [data-field="flat"]')) {
    el.hidden = !invoiceable || !QUEST_BILLING_FIELDS[mode].includes(el.dataset.field);
  }
  questForm.elements.defaultRate.required = invoiceable && mode === 'hourly';
  questForm.elements.flatFee.required = invoiceable && mode === 'flat';
}

questForm.elements.invoiceable.addEventListener('change', updateNewQuestFieldVisibility);
for (const radio of questForm.elements.billingMode) {
  radio.addEventListener('change', updateNewQuestFieldVisibility);
}

function openQuestDialog() {
  questForm.reset();
  questFormError.textContent = '';
  updateNewQuestFieldVisibility();
  questDialog.showModal();
}

questForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const invoiceable = questForm.elements.invoiceable.checked;
  const billingMode = questForm.elements.billingMode.value;
  try {
    const quest = await API.createQuest({
      name: questForm.elements.name.value,
      billingMode: invoiceable ? billingMode : 'hourly',
      defaultRate: invoiceable && billingMode === 'hourly' ? questForm.elements.defaultRate.value || null : null,
      flatFee: invoiceable && billingMode === 'flat' ? questForm.elements.flatFee.value || null : null,
      invoiceable,
      contractsEnabled: questForm.elements.contractsEnabled.checked,
      expensesEnabled: questForm.elements.expensesEnabled.checked,
      localDir: questForm.elements.localDir.value || null,
      notes: questForm.elements.notes.value || null,
    });
    questDialog.close();
    // Navigate to the new quest, the same way every other internal link in
    // this app does — by changing the hash and letting the hashchange
    // listener render() on its own — rather than staying on the board.
    // Guard against the hash already being this exact quest (possible if
    // the dialog were ever opened from within a quest view itself): in
    // that case hashchange wouldn't fire at all, so render() explicitly.
    const target = `#/quest/${encodeURIComponent(quest.slug)}`;
    if (location.hash === target) await render();
    else location.hash = target;
  } catch (err) {
    questFormError.textContent = err.message;
  }
});

questDialog
  .querySelectorAll('[data-action="cancel-quest"]')
  .forEach((btn) => btn.addEventListener('click', () => questDialog.close()));
questDialog.addEventListener('close', () => {
  questFormError.textContent = '';
});

// ------------------------------------------------------------------ task dialog

const taskDialog = document.getElementById('task-dialog');
const taskForm = document.getElementById('task-form');
const taskFormError = document.getElementById('task-form-error');
const taskDialogTitle = document.getElementById('task-dialog-title');
const taskFormSubmit = document.getElementById('task-form-submit');
const taskFormDelete = document.getElementById('task-form-delete');
const taskFormCompleteNoTime = document.getElementById('task-form-complete-no-time');

// Edit doubles as where you log more time (the fields are shared with
// complete's, verbatim — see the dialog markup) and delete the task, rather
// than either getting its own dialog or a button on the task row: fewer
// buttons cluttering every row, and editing a task is already "I'm here to
// change something about this task" — logging time and deleting both fit
// that same intent.
const MODE_FIELDS = {
  add: ['title', 'urgency', 'dueDate', 'billable', 'time'],
  edit: ['title', 'urgency', 'dueDate', 'billable', 'time', 'note'],
  complete: ['time', 'note'],
};
const MODE_TITLES = { add: 'Add Task', edit: 'Edit Task', complete: 'Complete Task' };
const MODE_LABELS = { add: 'Add Task', edit: 'Save Changes', complete: 'Mark Complete' };

function openTaskDialog(mode, { questSlug, parentId = null, task = null }) {
  taskForm.reset();
  taskFormError.textContent = '';
  taskForm.elements.mode.value = mode;
  taskForm.elements.questSlug.value = questSlug;
  taskForm.elements.parentId.value = parentId ?? '';
  taskForm.elements.taskId.value = task ? task.id : '';

  if (task) {
    taskForm.elements.title.value = task.title || '';
    taskForm.elements.urgency.value = task.urgency || 'normal';
    taskForm.elements.dueDate.value = task.dueDate || '';
    taskForm.elements.note.value = task.note || '';
    taskForm.elements.billable.checked = task.billable !== false;
    taskForm.elements.taskBillable.value = String(task.billable !== false);
    taskForm.elements.taskHasTime.value = String((task.uninvoicedOwnMinutes || 0) > 0);
  }
  // Edit's time fields show what's actually unbilled right now, not blank —
  // submitting always sets time to whatever's shown/typed here (see the
  // submit handler), so leaving a pre-filled number untouched must save
  // back to that same number, not silently clear it.
  if (mode === 'edit' && task) {
    const unbilled = task.uninvoicedOwnMinutes || 0;
    taskForm.elements.hours.value = unbilled > 0 ? Math.floor(unbilled / 60) : '';
    taskForm.elements.minutes.value = unbilled > 0 ? unbilled % 60 : '';
  }

  for (const el of taskForm.querySelectorAll('[data-field]')) {
    el.hidden = !MODE_FIELDS[mode].includes(el.dataset.field);
  }
  taskForm.elements.title.required = mode === 'add' || mode === 'edit';
  taskFormDelete.hidden = mode !== 'edit';
  // Also hidden once the task already has unbilled time (taskHasTime,
  // just set above): the button exists to bypass the "enter the time it
  // took" prompt for a task that genuinely has none, and that prompt no
  // longer fires once there's already something to invoice — offering it
  // anyway would just be a confusing, redundant "complete with no NEW
  // time" next to a row already showing real logged time.
  taskFormCompleteNoTime.hidden =
    mode !== 'complete' || !task || task.billable === false || taskForm.elements.taskHasTime.value === 'true';

  const heading = mode === 'add' && parentId ? 'Add Subtask' : MODE_TITLES[mode];
  taskDialogTitle.textContent = task ? `${heading} — ${task.title}` : heading;
  taskFormSubmit.textContent = mode === 'add' && parentId ? 'Add Subtask' : MODE_LABELS[mode];
  taskDialog.showModal();
}

taskForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const mode = taskForm.elements.mode.value;
  const taskId = taskForm.elements.taskId.value || null;

  try {
    if (mode === 'add') {
      const created = await API.createTask({
        questSlug: taskForm.elements.questSlug.value,
        parentId: taskForm.elements.parentId.value || null,
        title: taskForm.elements.title.value,
        urgency: taskForm.elements.urgency.value,
        dueDate: taskForm.elements.dueDate.value || null,
        billable: taskForm.elements.billable.checked,
      });
      // Optional, unlike edit's unconditional set below: a freshly created
      // task has no prior time to preserve, so "nothing entered" here
      // genuinely means "no time yet," not "clear it back to zero." Goes
      // through setTaskTime rather than a time parameter on createTask
      // itself — createTask is also what MCP's create_tasks calls, and the
      // whole point of that tool never accepting an hours/minutes argument
      // is that the capability doesn't exist on that path at all, not that
      // it's merely unused.
      if (taskForm.elements.hours.value || taskForm.elements.minutes.value) {
        await API.setTaskTime(created.id, {
          hours: taskForm.elements.hours.value || null,
          minutes: taskForm.elements.minutes.value || null,
        });
      }
    } else if (mode === 'edit') {
      const note = taskForm.elements.note.value || null;
      await API.updateTask(taskId, {
        title: taskForm.elements.title.value,
        urgency: taskForm.elements.urgency.value,
        dueDate: taskForm.elements.dueDate.value || null,
        note,
        billable: taskForm.elements.billable.checked,
      });
      // Unconditional, unlike complete's time field: the fields above were
      // pre-filled with exactly what's currently unbilled, so whatever's
      // here now — changed or not — IS the correct unbilled total to save.
      // There's no "nothing entered" case to skip; blank means 0.
      await API.setTaskTime(taskId, {
        hours: taskForm.elements.hours.value || null,
        minutes: taskForm.elements.minutes.value || null,
        note,
      });
    } else if (mode === 'complete') {
      const isBillable = taskForm.elements.taskBillable.value !== 'false';
      // Entering more time now is one way to satisfy this, but not the only
      // one — a task that already has unbilled time logged against it
      // (taskHasTime, set from uninvoicedOwnMinutes when this dialog
      // opened) has already satisfied it too. Without the latter, this
      // would incorrectly demand time on a task that was already timed
      // earlier (via Add Task or Edit) just because nothing new was typed
      // into these particular, always-blank-by-default fields.
      const hasTime =
        taskForm.elements.hours.value || taskForm.elements.minutes.value || taskForm.elements.taskHasTime.value === 'true';
      // A prompt, not a requirement — tasks.completeTask() itself has always
      // allowed completing with no time at all, by design, and that stays
      // true here too (see the escape-hatch button below). This only
      // catches the case most worth double-checking: a billable task with
      // nothing entered, which would otherwise silently complete untimed.
      if (isBillable && !hasTime) {
        taskFormError.textContent =
          'This task is billable — enter the time it took, so it can be invoiced. Or use "Complete with No Time" below if it genuinely took none.';
        return;
      }
      await API.completeTask(taskId, {
        hours: taskForm.elements.hours.value || null,
        minutes: taskForm.elements.minutes.value || null,
        note: taskForm.elements.note.value || null,
      });
    }
    taskDialog.close();
    await render();
  } catch (err) {
    taskFormError.textContent = err.message;
  }
});

taskDialog
  .querySelectorAll('[data-action="cancel-task"]')
  .forEach((btn) => btn.addEventListener('click', () => taskDialog.close()));
taskDialog.addEventListener('close', () => {
  taskFormError.textContent = '';
});

// The escape hatch for the billable-with-no-time prompt above — bypasses
// it entirely and completes with whatever note was entered, no time.
taskFormCompleteNoTime.addEventListener('click', async () => {
  const taskId = taskForm.elements.taskId.value;
  await withErrorAlert(async () => {
    await API.completeTask(taskId, { note: taskForm.elements.note.value || null });
    taskDialog.close();
    await render();
  });
});

taskFormDelete.addEventListener('click', async () => {
  const taskId = taskForm.elements.taskId.value;
  const title = taskForm.elements.title.value || 'this task';
  if (!confirm(`Delete "${title}" and any subtasks or logged time under it? This cannot be undone.`)) return;
  await withErrorAlert(async () => {
    await API.deleteTask(taskId);
    taskDialog.close();
    await render();
  });
});

// ------------------------------------------------------------------ lore dialog

const loreDialog = document.getElementById('lore-dialog');
const loreForm = document.getElementById('lore-form');
const loreFormError = document.getElementById('lore-form-error');
const loreNoteLabel = document.getElementById('lore-note-label');

// Only url/file toggle — the note field stays visible for every kind (it's
// the note itself for "note", an optional description otherwise).
const LORE_KIND_FIELDS = { note: [], url: ['url'], file: ['file'] };
const LORE_NOTE_LABELS = { note: 'Note', url: 'Description (optional)', file: 'Description (optional)' };

function updateLoreFieldVisibility() {
  const kind = loreForm.elements.kind.value;
  for (const el of loreForm.querySelectorAll('[data-field]')) {
    el.hidden = !LORE_KIND_FIELDS[kind].includes(el.dataset.field);
  }
  loreForm.elements.note.required = kind === 'note';
  loreNoteLabel.textContent = LORE_NOTE_LABELS[kind];
}

function openLoreDialog(questSlug) {
  loreForm.reset();
  loreFormError.textContent = '';
  loreForm.elements.questSlug.value = questSlug;
  updateLoreFieldVisibility();
  loreDialog.showModal();
}

loreForm.elements.kind.addEventListener('change', updateLoreFieldVisibility);

loreForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const kind = loreForm.elements.kind.value;
  const questSlug = loreForm.elements.questSlug.value;
  const title = loreForm.elements.title.value;
  const note = loreForm.elements.note.value || null;

  try {
    if (kind === 'file') {
      const file = loreForm.elements.file.files[0];
      if (!file) throw new Error('choose a file');
      const form = new FormData();
      form.set('title', title);
      if (note) form.set('note', note);
      form.set('file', file);
      await API.uploadLoreFile(questSlug, form);
    } else {
      await API.addLore(questSlug, { kind, title, note, url: loreForm.elements.url.value || null });
    }
    loreDialog.close();
    await render();
  } catch (err) {
    loreFormError.textContent = err.message;
  }
});

loreDialog
  .querySelectorAll('[data-action="cancel-lore"]')
  .forEach((btn) => btn.addEventListener('click', () => loreDialog.close()));
loreDialog.addEventListener('close', () => {
  loreFormError.textContent = '';
});

// ------------------------------------------------------------------ client dialog

const clientDialog = document.getElementById('client-dialog');
const clientForm = document.getElementById('client-form');
const clientFormError = document.getElementById('client-form-error');

const CLIENT_MODE_FIELDS = { existing: ['existing'], new: ['new'] };

// Keyed by id-as-string, since <select> option values are always strings —
// keeps openClientDialog's one API.listClients() fetch as the single source
// for both the dropdown and the read-only detail readout below, rather than
// a second endpoint just to look up one client's own fields.
let clientsById = new Map();

function updateClientFieldVisibility() {
  const mode = clientForm.elements.mode.value;
  for (const el of clientForm.querySelectorAll('[data-field]')) {
    el.hidden = !CLIENT_MODE_FIELDS[mode].includes(el.dataset.field);
  }
  clientForm.elements.name.required = mode === 'new';
}

function updateClientReadout() {
  const client = clientsById.get(clientForm.elements.clientId.value);
  const readout = document.getElementById('client-readout');
  readout.querySelector('[data-role="contactName"]').textContent = client?.contactName || '—';
  readout.querySelector('[data-role="email"]').textContent = client?.email || '—';
  readout.querySelector('[data-role="address"]').textContent = client?.address || '—';
}

for (const radio of clientForm.elements.mode) {
  radio.addEventListener('change', updateClientFieldVisibility);
}

clientForm.elements.clientId.addEventListener('change', updateClientReadout);

async function openClientDialog(questSlug) {
  clientForm.reset();
  clientFormError.textContent = '';
  clientForm.elements.questSlug.value = questSlug;

  const existingClients = await API.listClients();
  clientsById = new Map(existingClients.map((c) => [String(c.id), c]));

  // With no clients on record, "existing" can't succeed — default to "new"
  // and disable the option entirely, rather than opening on a mode with
  // nothing real to select.
  const existingModeRadio = clientForm.querySelector('input[name="mode"][value="existing"]');
  existingModeRadio.disabled = existingClients.length === 0;
  if (existingClients.length === 0) {
    clientForm.elements.clientId.innerHTML = '<option value="">No clients yet — switch to "New"</option>';
    clientForm.elements.mode.value = 'new';
  } else {
    clientForm.elements.clientId.innerHTML = existingClients
      .map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
      .join('');
    updateClientReadout(); // matches whatever the <select> defaulted to
  }

  updateClientFieldVisibility();
  clientDialog.showModal();
}

clientForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const mode = clientForm.elements.mode.value;
  const questSlug = clientForm.elements.questSlug.value;

  try {
    const payload =
      mode === 'existing'
        ? { clientId: clientForm.elements.clientId.value }
        : {
            name: clientForm.elements.name.value,
            contactName: clientForm.elements.contactName.value || null,
            email: clientForm.elements.email.value || null,
            address: clientForm.elements.address.value || null,
          };
    await API.linkClient(questSlug, payload);
    clientDialog.close();
    await render();
  } catch (err) {
    clientFormError.textContent = err.message;
  }
});

clientDialog
  .querySelectorAll('[data-action="cancel-client"]')
  .forEach((btn) => btn.addEventListener('click', () => clientDialog.close()));
clientDialog.addEventListener('close', () => {
  clientFormError.textContent = '';
});

// ------------------------------------------------------------------ expense dialog

const expenseDialog = document.getElementById('expense-dialog');
const expenseForm = document.getElementById('expense-form');
const expenseFormError = document.getElementById('expense-form-error');

async function openExpenseDialog(questSlug) {
  expenseForm.reset();
  expenseFormError.textContent = '';
  expenseForm.elements.questSlug.value = questSlug;

  const categories = await API.listTaxCategories();
  expenseForm.elements.taxCategory.innerHTML =
    '<option value="">Uncategorized</option>' +
    categories.map((c) => `<option value="${c.key}">${escapeHtml(c.label)}</option>`).join('');

  expenseDialog.showModal();
}

expenseForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const questSlug = expenseForm.elements.questSlug.value;
  try {
    await API.logExpense(questSlug, {
      description: expenseForm.elements.description.value,
      amount: expenseForm.elements.amount.value,
      incurredOn: expenseForm.elements.incurredOn.value || null,
      billable: expenseForm.elements.billable.checked,
      taxCategory: expenseForm.elements.taxCategory.value || null,
    });
    expenseDialog.close();
    await render();
  } catch (err) {
    expenseFormError.textContent = err.message;
  }
});

expenseDialog
  .querySelectorAll('[data-action="cancel-expense"]')
  .forEach((btn) => btn.addEventListener('click', () => expenseDialog.close()));
expenseDialog.addEventListener('close', () => {
  expenseFormError.textContent = '';
});

// ------------------------------------------------------------------ invoice dialog

const invoiceDialog = document.getElementById('invoice-dialog');
const invoiceForm = document.getElementById('invoice-form');
const invoiceFormError = document.getElementById('invoice-form-error');
const invoiceRateWarning = document.getElementById('invoice-rate-warning');
const invoiceFlatNote = document.getElementById('invoice-flat-note');
const invoiceFormSubmit = document.getElementById('invoice-form-submit');

// Pre-empts computeDraftLines()'s "no hourly rate set" refusal rather than
// string-matching its error message after the fact: the quest view already
// has billingMode/defaultRateCents on hand (stamped as data-* on the
// "+ Generate Invoice" button), so the dialog can just check the same
// condition itself before the user ever clicks submit. Flat-mode quests
// are left alone here on purpose — they bill from the flat fee, not the
// hourly rate, so a $0 defaultRateCents on one of those isn't the same
// problem this warning is about.
function openInvoiceDialog(
  questSlug,
  { questName, billingMode, defaultRateCents, flatFeeFormatted, invoiceable, contractsEnabled, expensesEnabled } = {}
) {
  invoiceForm.reset();
  invoiceFormError.textContent = '';
  invoiceForm.elements.questSlug.value = questSlug;

  const needsRate = billingMode === 'hourly' && defaultRateCents === 0;
  invoiceRateWarning.hidden = !needsRate;
  invoiceFormSubmit.disabled = needsRate;

  invoiceFlatNote.hidden = billingMode !== 'flat';
  if (billingMode === 'flat') {
    invoiceFlatNote.textContent = flatFeeFormatted
      ? `This quest bills a ${flatFeeFormatted} flat fee once; expenses invoice normally.`
      : 'This quest bills a flat fee once; expenses invoice normally.';
  }

  // Stashed so the rate-warning's escape hatch (below) can hand them back
  // to openQuestSettingsDialog — without this, setting a rate from that
  // shortcut would silently disable contracts/expenses (see the git
  // history for why: booleans can't reuse the ">0 is truthy, undefined is
  // falsy" trick flatFeeCents gets away with).
  // The name too, so the settings dialog's Name field isn't left blank.
  invoiceForm.dataset.questName = questName || '';
  invoiceForm.dataset.invoiceable = String(Boolean(invoiceable));
  invoiceForm.dataset.contractsEnabled = String(Boolean(contractsEnabled));
  invoiceForm.dataset.expensesEnabled = String(Boolean(expensesEnabled));

  invoiceDialog.showModal();
}

invoiceForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const questSlug = invoiceForm.elements.questSlug.value;
  try {
    await API.createInvoiceDraft(questSlug, {
      chargeGst: invoiceForm.elements.chargeGst.checked,
      chargePst: invoiceForm.elements.chargePst.checked,
    });
    invoiceDialog.close();
    await render();
  } catch (err) {
    invoiceFormError.textContent = err.message;
  }
});

invoiceDialog
  .querySelectorAll('[data-action="cancel-invoice"]')
  .forEach((btn) => btn.addEventListener('click', () => invoiceDialog.close()));
invoiceDialog.addEventListener('close', () => {
  invoiceFormError.textContent = '';
});

// The rate warning's escape hatch — swaps straight to the quest-settings
// dialog (see below) for the same quest, hourly mode, rather than making
// the user cancel out and separately hunt down the cog on the quest header.
// Reads contractsEnabled/expensesEnabled back from the invoice form's own
// dataset (stashed by openInvoiceDialog) rather than omitting them — you
// can only reach this button from an invoice dialog, so invoiceable is
// always true here regardless of what it stashed.
invoiceDialog.querySelector('[data-action="set-quest-rate-from-invoice"]').addEventListener('click', () => {
  const questSlug = invoiceForm.elements.questSlug.value;
  const contractsEnabled = invoiceForm.dataset.contractsEnabled === 'true';
  const expensesEnabled = invoiceForm.dataset.expensesEnabled === 'true';
  invoiceDialog.close();
  openQuestSettingsDialog({
    questSlug,
    questName: invoiceForm.dataset.questName,
    billingMode: 'hourly',
    defaultRateCents: 0,
    invoiceable: true,
    contractsEnabled,
    expensesEnabled,
  });
});

// ------------------------------------------------------------------ client invoice dialog

const clientInvoiceDialog = document.getElementById('client-invoice-dialog');
const clientInvoiceForm = document.getElementById('client-invoice-form');
const clientInvoiceFormError = document.getElementById('client-invoice-form-error');
const clientInvoiceSubmit = document.getElementById('client-invoice-form-submit');

// `clientId` preselects a client — the Invoices page passes whichever one it's
// currently filtered to.
async function openClientInvoiceDialog({ clientId } = {}) {
  clientInvoiceForm.reset();
  clientInvoiceFormError.textContent = '';

  const clientList = await API.listClients();
  const select = clientInvoiceForm.elements.clientId;
  select.innerHTML = clientList.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
  if (clientId && clientList.some((c) => c.id === clientId)) select.value = String(clientId);

  // Nothing to invoice without a client — say so, rather than offering a
  // form whose only possible outcome is an error.
  clientInvoiceSubmit.disabled = clientList.length === 0;
  if (clientList.length === 0) {
    clientInvoiceFormError.textContent = 'No clients yet — link a client to a quest first.';
  }

  clientInvoiceDialog.showModal();
}

clientInvoiceForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const draft = await API.createClientInvoiceDraft(Number(clientInvoiceForm.elements.clientId.value), {
      itemizeTasks: clientInvoiceForm.elements.itemizeTasks.checked,
      chargeGst: clientInvoiceForm.elements.chargeGst.checked,
      chargePst: clientInvoiceForm.elements.chargePst.checked,
    });
    clientInvoiceDialog.close();

    // Say what it left out (invoicing off, nothing to bill yet) —
    // otherwise a quest the user expected on the invoice just isn't there.
    if (draft.skippedQuests.length > 0) {
      pendingInvoiceNotice =
        'Not on the new draft: ' +
        draft.skippedQuests.map((q) => `${escapeHtml(q.name)} (${escapeHtml(q.reason)})`).join('; ') +
        '.';
    }

    // Open the draft right away, in its own tab, as asked. Browsers may
    // refuse a window opened after an await like this one; if so, nothing is
    // lost — the draft is on top of the list below, with its own View link.
    window.open(`/api/invoices/${draft.id}/render`, '_blank', 'noopener');

    // Keep whatever filter the page is on if the new draft is still inside
    // it; otherwise show everything, so the draft is actually on screen. (A
    // quest filter is always cleared: which quests the draft covers isn't
    // known here, and guessing wrong would hide it.)
    const route = currentRoute();
    const stillVisible =
      route.name === 'invoices' && !route.questSlug && (!route.clientId || route.clientId === draft.clientId);
    if (stillVisible) {
      await render();
    } else if (location.hash === '#/invoices') {
      await render({ preserveScroll: false });
    } else {
      location.hash = '#/invoices';
    }
  } catch (err) {
    clientInvoiceFormError.textContent = err.message;
  }
});

clientInvoiceDialog
  .querySelectorAll('[data-action="cancel-client-invoice"]')
  .forEach((btn) => btn.addEventListener('click', () => clientInvoiceDialog.close()));
clientInvoiceDialog.addEventListener('close', () => {
  clientInvoiceFormError.textContent = '';
});

// ------------------------------------------------------------------ invoice numbering dialog

const invoiceNumberingDialog = document.getElementById('invoice-numbering-dialog');
const invoiceNumberingForm = document.getElementById('invoice-numbering-form');
const invoiceNumberingFormError = document.getElementById('invoice-numbering-form-error');
const invoiceNumberingPreview = document.getElementById('invoice-numbering-preview');
const invoiceNumberingStartField = invoiceNumberingForm.querySelector('[data-field="increment"]');

// The highest counter number already issued, from the server — what "the next
// invoice will be ..." counts on from.
let invoiceNumberingLastUsed = 0;

function padInvoiceNumber(n) {
  return String(n).padStart(4, '0');
}

// The "next invoice will be numbered ..." line, worked out as the fields
// change. This mirrors what the server does when it actually issues one
// (invoices.allocateNumber): next = max(start-from, last used) + 1, padded to
// at least four digits, behind the prefix — the saved-settings version of it
// comes back from the server as nextNumberPreview, which the API test checks
// against a real issued number, so if the two ever drift, that test is where
// it shows.
function updateInvoiceNumberingPreview() {
  const mode = invoiceNumberingForm.elements.mode.value;
  const prefix = invoiceNumberingForm.elements.prefix.value.trim();
  // Start-from only means something when counting up.
  invoiceNumberingStartField.hidden = mode !== 'increment';

  if (mode === 'random') {
    invoiceNumberingPreview.textContent = `Each new invoice gets a random 4-character code, for example ${prefix}7K2Q.`;
    return;
  }

  const raw = invoiceNumberingForm.elements.startFrom.value.trim();
  if (raw !== '' && !/^\d+$/.test(raw)) {
    invoiceNumberingPreview.textContent = 'Start-from takes digits only, for example 0000.';
    return;
  }
  const startFrom = raw === '' ? 0 : Number(raw);
  const next = Math.max(startFrom, invoiceNumberingLastUsed) + 1;
  // When start-from is at or below what's already been issued, it's the last
  // number used (not the start-from) that the count carries on from — say so,
  // so a low start-from doesn't look like it's being ignored. A start-from
  // above it is just what was typed, and needs no explaining.
  invoiceNumberingPreview.textContent =
    `The next invoice will be numbered ${prefix}${padInvoiceNumber(next)}.` +
    (invoiceNumberingLastUsed > 0 && startFrom <= invoiceNumberingLastUsed
      ? ` (The last number used is ${padInvoiceNumber(invoiceNumberingLastUsed)}.)`
      : '');
}

async function openInvoiceNumberingDialog() {
  invoiceNumberingForm.reset();
  invoiceNumberingFormError.textContent = '';

  const settings = await API.getInvoiceNumbering();
  invoiceNumberingLastUsed = settings.lastUsedSequence;
  invoiceNumberingForm.elements.mode.value = settings.mode;
  invoiceNumberingForm.elements.startFrom.value = padInvoiceNumber(settings.startFrom);
  invoiceNumberingForm.elements.prefix.value = settings.prefix;
  updateInvoiceNumberingPreview();

  invoiceNumberingDialog.showModal();
}

// One listener each on the form: radios fire `change`, text fields `input`.
invoiceNumberingForm.addEventListener('change', updateInvoiceNumberingPreview);
invoiceNumberingForm.addEventListener('input', updateInvoiceNumberingPreview);

invoiceNumberingForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const mode = invoiceNumberingForm.elements.mode.value;
  try {
    await API.saveInvoiceNumbering({
      mode,
      // Left out in random mode, so a stale value in the hidden field can't
      // fail validation — the server keeps whatever start-from is stored.
      ...(mode === 'increment' ? { startFrom: invoiceNumberingForm.elements.startFrom.value } : {}),
      prefix: invoiceNumberingForm.elements.prefix.value,
    });
    invoiceNumberingDialog.close();
  } catch (err) {
    invoiceNumberingFormError.textContent = err.message;
  }
});

invoiceNumberingDialog
  .querySelectorAll('[data-action="cancel-invoice-numbering"]')
  .forEach((btn) => btn.addEventListener('click', () => invoiceNumberingDialog.close()));
invoiceNumberingDialog.addEventListener('close', () => {
  invoiceNumberingFormError.textContent = '';
});

// ------------------------------------------------------------ upload invoice dialog

const uploadInvoiceDialog = document.getElementById('upload-invoice-dialog');
const uploadInvoiceForm = document.getElementById('upload-invoice-form');
const uploadInvoiceFormError = document.getElementById('upload-invoice-form-error');

function openUploadInvoiceDialog(questSlug) {
  uploadInvoiceForm.reset();
  uploadInvoiceFormError.textContent = '';
  uploadInvoiceForm.elements.questSlug.value = questSlug;
  uploadInvoiceDialog.showModal();
}

uploadInvoiceForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const questSlug = uploadInvoiceForm.elements.questSlug.value;
  try {
    const file = uploadInvoiceForm.elements.file.files[0];
    if (!file) throw new Error('choose a file');

    const form = new FormData();
    form.set('file', file);
    form.set('externalNumber', uploadInvoiceForm.elements.externalNumber.value);
    form.set('issueDate', uploadInvoiceForm.elements.issueDate.value);
    form.set('total', uploadInvoiceForm.elements.total.value);
    // Optional breakdown fields — omitted entirely rather than sent blank,
    // so the server's own ?? subtotalCents+gstCents+pstCents default (not
    // parseDollarsToCents('')) is what actually applies when they're left out.
    if (uploadInvoiceForm.elements.subtotal.value) form.set('subtotal', uploadInvoiceForm.elements.subtotal.value);
    if (uploadInvoiceForm.elements.gst.value) form.set('gst', uploadInvoiceForm.elements.gst.value);
    if (uploadInvoiceForm.elements.pst.value) form.set('pst', uploadInvoiceForm.elements.pst.value);

    await API.uploadInvoiceFile(questSlug, form);
    uploadInvoiceDialog.close();
    await render();
  } catch (err) {
    uploadInvoiceFormError.textContent = err.message;
  }
});

uploadInvoiceDialog
  .querySelectorAll('[data-action="cancel-upload-invoice"]')
  .forEach((btn) => btn.addEventListener('click', () => uploadInvoiceDialog.close()));
uploadInvoiceDialog.addEventListener('close', () => {
  uploadInvoiceFormError.textContent = '';
});

// ------------------------------------------------------------------ contract dialog

const contractDialog = document.getElementById('contract-dialog');
const contractForm = document.getElementById('contract-form');
const contractFormError = document.getElementById('contract-form-error');

const CONTRACT_KIND_FIELDS = { flat: ['flat'], hourly: ['hourly'] };

// Toggles both visibility AND required-ness together: a hidden field's
// required attribute would otherwise still gate reportValidity() below in
// most browsers, and an unhidden-but-optional field (estimatedHours, which
// carries no data-field at all) is untouched either way.
function updateContractFieldVisibility() {
  const kind = contractForm.elements.kind.value;
  for (const el of contractForm.querySelectorAll('[data-field]')) {
    const visible = CONTRACT_KIND_FIELDS[kind].includes(el.dataset.field);
    el.hidden = !visible;
    const input = el.querySelector('input');
    if (input) input.required = visible;
  }
}

for (const radio of contractForm.elements.kind) {
  radio.addEventListener('change', updateContractFieldVisibility);
}

function showContractStep(step) {
  for (const el of contractForm.querySelectorAll('[data-step]')) {
    el.hidden = el.dataset.step !== String(step);
  }
  // Same reasoning as taskForm.elements.title.required — toggled manually
  // per step rather than left permanently required, since a required field
  // hidden inside an inactive step can still block submission.
  contractForm.elements.scopeDescription.required = step === 2;
}

// Tracks which quest the dialog was last opened for, so a Escape-dismiss
// (the actual way a <dialog> closes without an explicit Cancel — it has no
// backdrop-click handler) followed by reopening the SAME quest's dialog
// doesn't lose whatever step or fields were filled in. Only a genuinely
// different quest, or a successful submit (see the handler below), resets
// the form and jumps back to step 1.
let contractDialogQuestSlug = null;

function openContractDialog(questSlug, { billingMode, rateFormatted, flatFeeFormatted } = {}) {
  if (questSlug !== contractDialogQuestSlug) {
    contractForm.reset();
    showContractStep(1);
    resetContractExpenses();
    contractDialogQuestSlug = questSlug;

    // Autofill payment from the quest's own billing setup — only here, on
    // a genuinely fresh open, so this can never clobber an in-progress
    // edit on a same-quest reopen. A $0.00 hourly rate means nothing's
    // actually been configured (the default for a never-priced quest), so
    // it's left alone rather than autofilled as if it were meaningful.
    if (billingMode === 'flat' && flatFeeFormatted) {
      contractForm.elements.kind.value = 'flat';
      contractForm.elements.value.value = flatFeeFormatted;
    } else if (billingMode === 'hourly' && rateFormatted && rateFormatted !== '$0.00') {
      contractForm.elements.kind.value = 'hourly';
      contractForm.elements.rate.value = rateFormatted;
    }
  }
  contractFormError.textContent = '';
  contractForm.elements.questSlug.value = questSlug;
  updateContractFieldVisibility();
  contractDialog.showModal();
}

contractDialog.querySelector('[data-action="contract-add-scope"]').addEventListener('click', () => {
  if (!contractForm.reportValidity()) return;
  showContractStep(2);
});

contractDialog.querySelector('[data-action="contract-back"]').addEventListener('click', () => {
  showContractStep(1);
});

// Top-level titles only (direct children of #active-tasks) — a scope of
// work describes major deliverables, not every granular subtask. Reads
// straight from the already-rendered quest view rather than a new fetch,
// same "data flows through data-* attributes" convention as everywhere
// else the tavern UI avoids a redundant round trip.
contractDialog.querySelector('[data-action="contract-autofill-scope"]').addEventListener('click', () => {
  const titles = [...document.querySelectorAll('#active-tasks > .tb-task')].map((el) => el.dataset.title);
  if (titles.length === 0) return;
  contractForm.elements.scopeDescription.value = titles.join(', ');
});

// ------------------------------------------------------------ contract expenses

const contractExpensesToggle = contractDialog.querySelector('[data-action="contract-toggle-expenses"]');
const contractExpensesSection = document.getElementById('contract-expenses-section');
const contractExpensesRows = document.getElementById('contract-expenses-rows');

function resetContractExpenses() {
  contractExpensesToggle.checked = false;
  contractExpensesSection.hidden = true;
  contractExpensesRows.innerHTML = '';
}

contractExpensesToggle.addEventListener('change', () => {
  contractExpensesSection.hidden = !contractExpensesToggle.checked;
});

// Bare inputs, not form.elements-addressable fields — there's no fixed
// count of these, so unlike every other field in this dialog they're
// identified by class (for CSS and querySelectorAll, both) rather than a
// unique name= that form.elements could look up. escapeHtml both values:
// autofillExpenseRow feeds this from a description a client might have
// typed containing '<'/'&', same reasoning as every other template string
// in this file.
function addContractExpenseRow(description = '', amount = '') {
  const row = document.createElement('div');
  row.className = 'tb-contract-expense-row';
  row.innerHTML = `
    <input type="text" class="tb-contract-expense-row__description" placeholder="Description" value="${escapeHtml(description)}" />
    <input type="text" class="tb-contract-expense-row__amount" placeholder="Amount" inputmode="decimal" value="${escapeHtml(amount)}" />
    <button type="button" class="tb-icon-btn" data-action="contract-remove-expense-row" aria-label="Remove row">&times;</button>
  `;
  contractExpensesRows.appendChild(row);
}

contractDialog.querySelector('[data-action="contract-add-expense-row"]').addEventListener('click', () => {
  addContractExpenseRow();
});

// Its own direct listener, scoped to the rows container — outside #app's
// delegated listener (dialogs live outside #app entirely), and rows come
// and go dynamically so a per-row listener would need attaching/detaching
// on every add/remove for no benefit over one listener on the container.
contractExpensesRows.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action="contract-remove-expense-row"]');
  if (!btn) return;
  btn.closest('.tb-contract-expense-row').remove();
});

// Adds a row per uninvoiced logged expense, reading straight from the
// quest view's already-rendered expense list (same "data flows through
// data-* attributes, no redundant fetch" convention as the scope autofill
// above) — uninvoiced only, since an expense already billed on a past
// invoice has already been paid for once and shouldn't also show up as
// newly reimbursable under a fresh contract. Appends rather than replacing
// (unlike scope's single-field autofill): rows are already an additive
// affordance via "+ Add Row", so autofill behaves the same way — one row
// per expense, on top of whatever's already there.
contractDialog.querySelector('[data-action="contract-autofill-expenses"]').addEventListener('click', () => {
  for (const el of document.querySelectorAll('.tb-expense-item[data-invoiced="false"]')) {
    addContractExpenseRow(el.dataset.description, el.dataset.amountFormatted);
  }
});

function readContractExpenseRows() {
  return [...contractExpensesRows.querySelectorAll('.tb-contract-expense-row')]
    .map((row) => ({
      description: row.querySelector('.tb-contract-expense-row__description').value,
      amount: row.querySelector('.tb-contract-expense-row__amount').value,
    }))
    .filter((expense) => expense.description.trim() || expense.amount.trim());
}

contractForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const questSlug = contractForm.elements.questSlug.value;
  const kind = contractForm.elements.kind.value;
  try {
    await API.createContractDraft(questSlug, {
      kind,
      value: kind === 'flat' ? contractForm.elements.value.value : null,
      rate: kind === 'hourly' ? contractForm.elements.rate.value : null,
      maxHours: kind === 'hourly' ? contractForm.elements.maxHours.value || null : null,
      estimatedHours: contractForm.elements.estimatedHours.value || null,
      scopeDescription: contractForm.elements.scopeDescription.value,
      // Respects the toggle, not just whether rows exist — unchecking it
      // after adding rows means "never mind," the same way unchecking
      // Billable elsewhere nulls out amounts regardless of what's still
      // sitting in the now-hidden fields.
      expenses: contractExpensesToggle.checked ? readContractExpenseRows() : [],
    });
    contractDialog.close();
    // A successful submit is one of the two cases that should reset the
    // sticky state above (the other being a genuinely different quest) —
    // otherwise reopening on this same quest to draft a second contract
    // would resurface the first one's now-submitted values.
    contractDialogQuestSlug = null;
    await render();
  } catch (err) {
    contractFormError.textContent = err.message;
  }
});

contractDialog
  .querySelectorAll('[data-action="cancel-contract"]')
  .forEach((btn) => btn.addEventListener('click', () => contractDialog.close()));
contractDialog.addEventListener('close', () => {
  contractFormError.textContent = '';
});

// ----------------------------------------------------------- upload contract dialog

const uploadContractDialog = document.getElementById('upload-contract-dialog');
const uploadContractForm = document.getElementById('upload-contract-form');
const uploadContractFormError = document.getElementById('upload-contract-form-error');

function openUploadContractDialog(questSlug) {
  uploadContractForm.reset();
  uploadContractFormError.textContent = '';
  uploadContractForm.elements.questSlug.value = questSlug;
  uploadContractDialog.showModal();
}

uploadContractForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const questSlug = uploadContractForm.elements.questSlug.value;
  try {
    const file = uploadContractForm.elements.file.files[0];
    if (!file) throw new Error('choose a file');

    const form = new FormData();
    form.set('file', file);
    form.set('title', uploadContractForm.elements.title.value);
    if (uploadContractForm.elements.effectiveDate.value) {
      form.set('effectiveDate', uploadContractForm.elements.effectiveDate.value);
    }

    await API.uploadContractFile(questSlug, form);
    uploadContractDialog.close();
    await render();
  } catch (err) {
    uploadContractFormError.textContent = err.message;
  }
});

uploadContractDialog
  .querySelectorAll('[data-action="cancel-upload-contract"]')
  .forEach((btn) => btn.addEventListener('click', () => uploadContractDialog.close()));
uploadContractDialog.addEventListener('close', () => {
  uploadContractFormError.textContent = '';
});

// ------------------------------------------------------------------ quest settings dialog

const questSettingsDialog = document.getElementById('quest-settings-dialog');
const questSettingsForm = document.getElementById('quest-settings-form');
const questSettingsFormError = document.getElementById('quest-settings-form-error');

const QUEST_SETTINGS_MODE_FIELDS = { hourly: ['hourly'], flat: ['flat'] };

// Same invoiceable-gates-the-billing-fieldset logic as the create-quest
// dialog's updateNewQuestFieldVisibility — this dialog didn't have that
// gate at all before Invoiceable existed (it only ever showed rate/fee
// fields, since a quest reaching this dialog was assumed billable).
function updateQuestSettingsFieldVisibility() {
  const invoiceable = questSettingsForm.elements.invoiceable.checked;
  const mode = questSettingsForm.elements.billingMode.value;

  questSettingsForm.querySelector('[data-field="billing-mode"]').hidden = !invoiceable;
  for (const el of questSettingsForm.querySelectorAll('[data-field="hourly"], [data-field="flat"]')) {
    el.hidden = !invoiceable || !QUEST_SETTINGS_MODE_FIELDS[mode].includes(el.dataset.field);
  }
}

questSettingsForm.elements.invoiceable.addEventListener('change', updateQuestSettingsFieldVisibility);
for (const radio of questSettingsForm.elements.billingMode) {
  radio.addEventListener('change', updateQuestSettingsFieldVisibility);
}

// Prefilled from the cog button's own data-* attributes (stamped in
// renderQuestView) rather than a fresh fetch — the quest detail page
// already has everything this dialog needs, right there in the DOM.
function openQuestSettingsDialog({
  questSlug,
  questName,
  billingMode,
  defaultRateCents,
  flatFeeCents,
  invoiceable,
  contractsEnabled,
  expensesEnabled,
}) {
  questSettingsForm.reset();
  questSettingsFormError.textContent = '';
  questSettingsForm.elements.questSlug.value = questSlug;
  // Kept on the form so submit only renames when the name actually changed.
  questSettingsForm.dataset.originalName = questName || '';
  questSettingsForm.elements.name.value = questName || '';
  questSettingsForm.elements.billingMode.value = billingMode || 'hourly';
  questSettingsForm.elements.rate.value = defaultRateCents > 0 ? (defaultRateCents / 100).toFixed(2) : '';
  questSettingsForm.elements.flatFee.value = flatFeeCents > 0 ? (flatFeeCents / 100).toFixed(2) : '';
  questSettingsForm.elements.invoiceable.checked = Boolean(invoiceable);
  questSettingsForm.elements.contractsEnabled.checked = Boolean(contractsEnabled);
  questSettingsForm.elements.expensesEnabled.checked = Boolean(expensesEnabled);
  updateQuestSettingsFieldVisibility();
  questSettingsDialog.showModal();
}

questSettingsForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const questSlug = questSettingsForm.elements.questSlug.value;
  const invoiceable = questSettingsForm.elements.invoiceable.checked;
  const billingMode = questSettingsForm.elements.billingMode.value;
  const name = questSettingsForm.elements.name.value.trim();
  // `required` lets a name of only spaces through; refuse it here, before any
  // call, so nothing is half-saved (the server refuses it too).
  if (!name) {
    questSettingsFormError.textContent = 'A quest needs a name.';
    return;
  }
  try {
    // Billing first: it's the only one of the two calls that can fail
    // validation (flat mode with no fee), so a failure here writes nothing
    // at all rather than leaving the flags already changed while billing
    // silently failed. Skipped entirely when invoiceable is off — the
    // billing fields are hidden, and sending nulls would wipe a stored
    // rate the user may want back the next time invoicing is turned on,
    // the same "switching modes never discards the other amount"
    // philosophy setQuestBilling already applies to hourly vs. flat.
    if (invoiceable) {
      await API.setQuestBilling(questSlug, {
        billingMode,
        rate: billingMode === 'hourly' ? questSettingsForm.elements.rate.value || null : null,
        flatFee: billingMode === 'flat' ? questSettingsForm.elements.flatFee.value || null : null,
      });
    }
    // After billing, for the same reason: with the blank-name case caught
    // above, this can't fail validation.
    if (name !== questSettingsForm.dataset.originalName) {
      await API.renameQuest(questSlug, name);
    }
    await API.setQuestFeatures(questSlug, {
      invoiceable,
      contractsEnabled: questSettingsForm.elements.contractsEnabled.checked,
      expensesEnabled: questSettingsForm.elements.expensesEnabled.checked,
    });
    questSettingsDialog.close();
    await render();
  } catch (err) {
    questSettingsFormError.textContent = err.message;
  }
});

questSettingsDialog
  .querySelectorAll('[data-action="cancel-quest-settings"]')
  .forEach((btn) => btn.addEventListener('click', () => questSettingsDialog.close()));
questSettingsDialog.addEventListener('close', () => {
  questSettingsFormError.textContent = '';
});

// ------------------------------------------------------------------ settings dialog

const settingsDialog = document.getElementById('settings-dialog');
const settingsForm = document.getElementById('settings-form');
const settingsFormError = document.getElementById('settings-form-error');

// Loads the current values fresh every time it opens — same "every render
// re-fetches" rule as the rest of the app — and the jurisdiction dropdown
// straight from the API rather than hardcoding "ca-bc" here, so a second
// jurisdiction data file shows up with no change to this file.
async function openSettingsDialog() {
  settingsForm.reset();
  settingsFormError.textContent = '';

  const [draft, jurisdictions] = await Promise.all([API.getBusinessConfig(), API.listJurisdictions()]);
  settingsForm.elements.jurisdiction.innerHTML = jurisdictions
    .map((j) => `<option value="${escapeHtml(j.code)}">${escapeHtml(j.displayName)}</option>`)
    .join('');

  for (const [key, value] of Object.entries(draft.values)) {
    if (settingsForm.elements[key]) settingsForm.elements[key].value = value;
  }

  settingsDialog.showModal();
}

settingsForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await API.saveBusinessConfig({
      fullName: settingsForm.elements.fullName.value,
      jobTitle: settingsForm.elements.jobTitle.value,
      address: settingsForm.elements.address.value,
      phone: settingsForm.elements.phone.value || '',
      email: settingsForm.elements.email.value || '',
      gstNumber: settingsForm.elements.gstNumber.value || '',
      paymentInstructions: settingsForm.elements.paymentInstructions.value,
      paymentTermsDays: settingsForm.elements.paymentTermsDays.value,
      jurisdiction: settingsForm.elements.jurisdiction.value,
    });
    settingsDialog.close();
    await render();
  } catch (err) {
    settingsFormError.textContent = err.message;
  }
});

// Two elements share this action now — the corner × and the bottom Cancel
// button — so this queries all of them rather than the first match only.
settingsDialog
  .querySelectorAll('[data-action="cancel-settings"]')
  .forEach((btn) => btn.addEventListener('click', () => settingsDialog.close()));
settingsDialog.addEventListener('close', () => {
  settingsFormError.textContent = '';
});

// The header button is static markup outside #app (present on every view),
// so it gets its own listener rather than the #app delegation below — the
// board view's "not configured yet" banner also uses data-action="open-settings",
// but that one lives inside #app and is handled by the delegated listener.
document
  .querySelector('.tb-header__settings')
  .addEventListener('click', () => withErrorAlert(openSettingsDialog));

// Same reasoning as the Settings button above — static, outside #app, own
// listener. A profile switcher would just be "log out, then log in as the
// other one" — the login view already does that, so there's no second path
// to build here.
document.querySelector('.tb-header__logout').addEventListener('click', () =>
  withErrorAlert(async () => {
    await API.logout();
    currentProfileName = null;
    const target = '#/login';
    if (location.hash === target) await render({ preserveScroll: false });
    else location.hash = target;
  })
);

// Mobile hamburger menu for the header's Tax Worksheet/Settings/profile/
// Logout group — see .tb-header__menu-toggle in tavern.css for when it
// actually shows (a CSS breakpoint; this listener is harmless no-op churn
// on a wide viewport, where the toggle button stays display:none and
// .is-open never gets checked). Static markup outside #app, same reasoning
// as the Settings/Logout listeners above.
const headerMenuToggle = document.querySelector('.tb-header__menu-toggle');
const headerMenu = document.querySelector('.tb-header__menu');

// Swaps the toggle's own icon between the hamburger (closed) and an "X"
// (open) — the same button, not a second element, so there's only ever one
// aria-expanded/class state to keep in sync rather than two icons whose
// visibility could drift apart.
function setHeaderMenuOpen(isOpen) {
  headerMenu.classList.toggle('is-open', isOpen);
  headerMenuToggle.setAttribute('aria-expanded', String(isOpen));
  headerMenuToggle.textContent = isOpen ? '✕' : '☰';
}

function closeHeaderMenu() {
  setHeaderMenuOpen(false);
}

headerMenuToggle.addEventListener('click', () => {
  setHeaderMenuOpen(!headerMenu.classList.contains('is-open'));
});

// Closes on any click inside the menu too (a nav link, Settings, Logout) —
// those actions all still run first, since this fires on the bubble phase
// after the clicked element's own listener already has.
headerMenu.addEventListener('click', closeHeaderMenu);

document.addEventListener('click', (e) => {
  if (headerMenu.classList.contains('is-open') && !e.target.closest('.tb-header__actions')) {
    closeHeaderMenu();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && headerMenu.classList.contains('is-open')) {
    closeHeaderMenu();
    headerMenuToggle.focus();
  }
});

// ------------------------------------------------------------------ delegated actions

// Board and quest views are both rendered into #app, never simultaneously,
// so one delegated listener covers every action button in either view.
app.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;

  const container = btn.closest(
    '.tb-task, .tb-next-item, .tb-lore-item, .tb-expense-item, .tb-invoice-item, .tb-contract-item, .tb-archive-item'
  );
  const d = container ? container.dataset : btn.dataset;
  const action = btn.dataset.action;

  if (action === 'new-quest') {
    openQuestDialog();
  } else if (action === 'open-settings') {
    await withErrorAlert(openSettingsDialog);
  } else if (action === 'show-active-tasks' || action === 'show-task-history') {
    document.getElementById('active-tasks').hidden = action !== 'show-active-tasks';
    document.getElementById('task-history').hidden = action !== 'show-task-history';
    for (const tab of document.querySelectorAll('.tb-task-tab')) {
      tab.setAttribute('aria-pressed', String(tab.dataset.action === action));
    }
  } else if (action === 'toggle-archived-quests') {
    // One button, not a tab pair — its own label says which way it goes
    // next. Same in-place show/hide as the quest view's Active/History
    // tabs (no re-fetch, no route change): both lists were already fetched
    // together in renderBoardView. This doesn't go through render(), so
    // render()'s own scroll-preserving wrapper (see above) never runs for
    // it — toggling to a much shorter (or empty) archived list shrinks the
    // page and the browser clamps scrollY to the new, smaller max, which
    // reads as "jumped to the top." Same capture-before/restore-after fix
    // as render() uses, applied directly here since there's no innerHTML
    // rebuild to hang it off of.
    const previousY = window.scrollY;
    const nowShowingArchived = btn.getAttribute('aria-pressed') !== 'true';
    document.getElementById('active-quests').hidden = nowShowingArchived;
    document.getElementById('archived-quests').hidden = !nowShowingArchived;
    btn.setAttribute('aria-pressed', String(nowShowingArchived));
    btn.textContent = nowShowingArchived ? 'Active' : 'Archive';
    const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    window.scrollTo(0, Math.min(previousY, maxY));
  } else if (action === 'archive-quest') {
    if (
      !confirm(
        `Archive "${d.questName || ''}"? It leaves the bounty board but stays visible in the Archive tab, and can be unarchived any time.`
      )
    ) {
      return;
    }
    await withErrorAlert(async () => {
      await API.archiveQuest(d.questSlug);
      location.hash = '#/';
    });
  } else if (action === 'unarchive-quest') {
    await withErrorAlert(async () => {
      await API.unarchiveQuest(d.questSlug);
      await render();
    });
  } else if (action === 'delete-quest-permanently') {
    if (
      !confirm(
        `Permanently delete "${d.questName || ''}"? This erases the quest, every task, and all logged time under it. This cannot be undone. (A quest with any invoice or contract — drafts included — can't be deleted; unarchive it instead.)`
      )
    ) {
      return;
    }
    await withErrorAlert(async () => {
      await API.deleteQuestPermanently(d.questSlug);
      await render();
    });
  } else if (action === 'new-task') {
    openTaskDialog('add', { questSlug: btn.dataset.questSlug, parentId: null });
  } else if (action === 'new-lore') {
    openLoreDialog(btn.dataset.questSlug);
  } else if (action === 'delete-lore') {
    if (!confirm(`Delete "${d.title || 'this lore entry'}"?`)) return;
    await withErrorAlert(async () => {
      await API.deleteLore(d.loreId);
      await render();
    });
  } else if (action === 'quest-settings') {
    // dataset values are always strings — Boolean('false') is true, so
    // these compare against the literal string 'true' rather than coercing.
    openQuestSettingsDialog({
      questSlug: btn.dataset.questSlug,
      questName: btn.dataset.questName,
      billingMode: btn.dataset.billingMode,
      defaultRateCents: Number(btn.dataset.defaultRateCents) || 0,
      flatFeeCents: Number(btn.dataset.flatFeeCents) || 0,
      invoiceable: btn.dataset.invoiceable === 'true',
      contractsEnabled: btn.dataset.contractsEnabled === 'true',
      expensesEnabled: btn.dataset.expensesEnabled === 'true',
    });
  } else if (action === 'edit-client') {
    await openClientDialog(btn.dataset.questSlug);
  } else if (action === 'new-expense') {
    await openExpenseDialog(btn.dataset.questSlug);
  } else if (action === 'delete-expense') {
    if (!confirm(`Delete the expense "${d.description || ''}"?`)) return;
    await withErrorAlert(async () => {
      await API.deleteExpense(d.expenseId);
      await render();
    });
  } else if (action === 'new-client-invoice') {
    await withErrorAlert(() => openClientInvoiceDialog({ clientId: Number(btn.dataset.clientId) || null }));
  } else if (action === 'invoice-numbering') {
    await withErrorAlert(openInvoiceNumberingDialog);
  } else if (action === 'new-invoice') {
    openInvoiceDialog(btn.dataset.questSlug, {
      questName: btn.dataset.questName,
      billingMode: btn.dataset.billingMode,
      defaultRateCents: Number(btn.dataset.defaultRateCents) || 0,
      flatFeeFormatted: btn.dataset.flatFeeFormatted || null,
      invoiceable: btn.dataset.invoiceable === 'true',
      contractsEnabled: btn.dataset.contractsEnabled === 'true',
      expensesEnabled: btn.dataset.expensesEnabled === 'true',
    });
  } else if (action === 'upload-invoice') {
    openUploadInvoiceDialog(btn.dataset.questSlug);
  } else if (action === 'issue-invoice') {
    if (!confirm('Issue this invoice? It gets a permanent number and can no longer be changed or deleted.')) return;
    await withErrorAlert(async () => {
      await API.issueInvoice(d.invoiceId, {});
      await render();
    });
  } else if (action === 'mark-paid-invoice') {
    await withErrorAlert(async () => {
      await API.markInvoicePaid(d.invoiceId);
      await render();
    });
  } else if (action === 'void-invoice') {
    if (
      !confirm(
        'Void this invoice?\n\n' +
          'It stays on record with its number, marked VOID, and stops counting as billed. Its time and expenses ' +
          'go back to unbilled on every quest it covers, so you can fix what was wrong (a rate, a logged time) ' +
          'and generate a new invoice, which gets a new number.\n\n' +
          "This can't be undone."
      )
    )
      return;
    await withErrorAlert(async () => {
      await API.voidInvoice(d.invoiceId);
      await render();
    });
  } else if (action === 'delete-invoice') {
    const confirmMessage =
      d.source === 'uploaded'
        ? 'Delete this uploaded invoice record? The file and this entry both go — the real invoice, wherever it actually lives, is unaffected.'
        : d.scope === 'client'
          ? 'Delete this client invoice draft? Nothing was ever sent, so this just discards it — the time and expenses it covered go back to unbilled on every quest.'
          : 'Delete this draft? Nothing was ever sent, so this just discards it.';
    if (!confirm(confirmMessage)) return;
    await withErrorAlert(async () => {
      await API.deleteInvoice(d.invoiceId);
      await render();
    });
  } else if (action === 'new-contract') {
    openContractDialog(btn.dataset.questSlug, {
      billingMode: btn.dataset.billingMode,
      rateFormatted: btn.dataset.rateFormatted,
      flatFeeFormatted: btn.dataset.flatFeeFormatted || null,
    });
  } else if (action === 'upload-contract') {
    openUploadContractDialog(btn.dataset.questSlug);
  } else if (action === 'finalize-contract') {
    if (!confirm('Finalize this contract? It becomes a permanent document and can no longer be changed or deleted.')) return;
    await withErrorAlert(async () => {
      await API.finalizeContract(d.contractId, {});
      await render();
    });
  } else if (action === 'delete-contract') {
    const isUploaded = d.source === 'uploaded';
    const confirmMessage = isUploaded
      ? 'Delete this uploaded contract record? The file and this entry both go — the real, signed agreement, wherever it actually lives, is unaffected.'
      : 'Delete this draft? Nothing was ever sent, so this just discards it.';
    if (!confirm(confirmMessage)) return;
    await withErrorAlert(async () => {
      // Two separate tables, two separate ids — an uploaded contract's id
      // could otherwise collide with an unrelated real contract's
      // (contracts.js), so this can't just be one API call for both.
      if (isUploaded) await API.deleteUploadedContract(d.contractId);
      else await API.deleteContract(d.contractId);
      await render();
    });
  } else if (action === 'add-subtask') {
    openTaskDialog('add', { questSlug: d.questSlug, parentId: d.taskId });
  } else if (action === 'edit-task') {
    openTaskDialog('edit', {
      questSlug: d.questSlug,
      task: {
        id: d.taskId,
        title: d.title,
        urgency: d.urgency,
        dueDate: d.dueDate || null,
        note: d.note || null,
        uninvoicedOwnMinutes: Number(d.uninvoicedOwnMinutes) || 0,
        billable: d.billable !== 'false',
      },
    });
  } else if (action === 'complete-task') {
    openTaskDialog('complete', {
      questSlug: d.questSlug,
      task: {
        id: d.taskId,
        title: d.title,
        billable: d.billable !== 'false',
        uninvoicedOwnMinutes: Number(d.uninvoicedOwnMinutes) || 0,
      },
    });
  } else if (action === 'reopen-task') {
    await withErrorAlert(async () => {
      await API.reopenTask(d.taskId);
      await render();
    });
  }
});

// A <select>'s value change fires 'change', not 'click' — the one delegated
// listener above can't catch it, so re-categorizing an expense gets its own
// delegated listener rather than folding an unrelated event type into it.
app.addEventListener('change', async (e) => {
  const select = e.target.closest('[data-action="set-expense-category"]');
  if (!select) return;
  const expenseId = select.closest('.tb-expense-item').dataset.expenseId;
  await withErrorAlert(async () => {
    await API.updateExpense(expenseId, { taxCategory: select.value || null });
    await render();
  });
});
