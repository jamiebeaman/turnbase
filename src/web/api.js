'use strict';

// Routes the small JSON API onto src/core/. This file is the only place
// that knows about HTTP — it translates request shapes into core calls and
// core results back into response bodies, but it enforces no domain rules
// of its own beyond that translation.

const quests = require('../core/quests');
const tasks = require('../core/tasks');
const lore = require('../core/lore');
const clients = require('../core/clients');
const expenses = require('../core/expenses');
const invoices = require('../core/invoices');
const contracts = require('../core/contracts');
const tax = require('../core/tax');
const config = require('../core/config');
const { renderInvoiceHtml } = require('../render/invoice.html');
const { renderContractHtml } = require('../render/contract.html');
const { renderWorksheetHtml } = require('../render/worksheet.html');
const { parseDollarsToCents } = require('../core/money');
const { ValidationError, NotFoundError } = require('../core/errors');

function resolveProjectId(db, body) {
  if (body.projectId != null) {
    const id = Number(body.projectId);
    if (!Number.isInteger(id)) throw new ValidationError('projectId must be an integer');
    const quest = quests.getQuestById(db, id);
    if (!quest) throw new NotFoundError(`no quest with id ${id}`);
    return quest.id;
  }
  const slug = body.questSlug || body.projectSlug;
  if (slug) {
    const quest = quests.getQuestBySlug(db, slug);
    if (!quest) throw new NotFoundError(`no quest with slug "${slug}"`);
    return quest.id;
  }
  throw new ValidationError('projectId or questSlug is required');
}

function parseId(raw, label = 'id') {
  const id = Number(raw);
  if (!Number.isInteger(id)) throw new ValidationError(`${label} must be an integer`);
  return id;
}

/**
 * Dispatches one API request. `query` is a URLSearchParams; `body` is the
 * already-parsed JSON body (or {} for non-mutating requests). Returns
 * { status, body }, or throws a TurnbaseError (see core/errors.js) that the
 * caller maps straight to an HTTP status.
 */
function handleApi(db, { method, pathname, query, body, files = [] }) {
  const segments = pathname.split('/').filter(Boolean); // ['api', ...]
  if (segments[0] !== 'api') throw new NotFoundError('not found');

  if (segments.length === 2 && segments[1] === 'health' && method === 'GET') {
    return { status: 200, body: { status: 'ok' } };
  }

  if (segments[1] === 'settings') {
    // Lenient by design, unlike invoices.js's own use of loadBusinessConfig:
    // "nothing configured yet" and "still has placeholder text" are normal
    // states for the Settings screen to show, not errors to surface as a
    // failed request — that's the whole reason this screen exists.
    if (segments.length === 3 && segments[2] === 'business-config' && method === 'GET') {
      return { status: 200, body: config.readBusinessConfigDraft() };
    }

    if (segments.length === 3 && segments[2] === 'business-config' && method === 'POST') {
      return { status: 200, body: config.saveBusinessConfig(body) };
    }

    // The invoice-number convention is a per-profile database setting, not
    // part of the business config file (see schema/014), so it has its own
    // route. Shown on the Invoices page, not the main Settings dialog.
    if (segments.length === 3 && segments[2] === 'invoice-numbering' && method === 'GET') {
      return { status: 200, body: invoices.getNumberingSettings(db) };
    }

    if (segments.length === 3 && segments[2] === 'invoice-numbering' && method === 'POST') {
      return {
        status: 200,
        body: invoices.saveNumberingSettings(db, {
          mode: body.mode,
          startFrom: body.startFrom,
          prefix: body.prefix,
        }),
      };
    }

    if (segments.length === 3 && segments[2] === 'jurisdictions' && method === 'GET') {
      return { status: 200, body: config.listJurisdictions() };
    }

    if (segments.length === 3 && segments[2] === 'tax-categories' && method === 'GET') {
      return { status: 200, body: expenses.listTaxCategories() };
    }
  }

  if (segments[1] === 'quests') {
    if (segments.length === 2 && method === 'GET') {
      const list = quests.listQuests(db, { status: query.get('status') || undefined });
      return { status: 200, body: list.map((q) => quests.getQuestSummary(db, q)) };
    }

    if (segments.length === 2 && method === 'POST') {
      const defaultRateCents =
        body.defaultRate != null && body.defaultRate !== '' ? parseDollarsToCents(body.defaultRate) : 0;
      const flatFeeCents =
        body.flatFee != null && body.flatFee !== '' ? parseDollarsToCents(body.flatFee) : null;
      const quest = quests.createQuest(db, {
        name: body.name,
        defaultRateCents,
        billingMode: body.billingMode || 'hourly',
        flatFeeCents,
        // Passed through as-is, NOT via the `|| null` idiom the two lines
        // below use — `false || null` is `null`, which would silently
        // coerce an explicit `invoiceable: false` into createQuest()'s
        // `= true` default, the opposite of what was actually sent. `||
        // null` is only safe for fields where the empty/falsy string and
        // "not provided" mean the same thing; a boolean's whole point is
        // that `false` is a real, meaningful value.
        invoiceable: body.invoiceable,
        contractsEnabled: body.contractsEnabled,
        expensesEnabled: body.expensesEnabled,
        localDir: body.localDir || null,
        notes: body.notes || null,
      });
      return { status: 201, body: quests.getQuestSummary(db, quest) };
    }

    if (segments.length === 3 && method === 'GET') {
      const quest = quests.getQuestBySlug(db, segments[2]);
      if (!quest) throw new NotFoundError(`no quest with slug "${segments[2]}"`);
      const tree = tasks.getTaskTree(db, quest.id);
      // Split at the root: a top-level task graduates to history only once
      // it and everything under it is done and fully billed, moving the
      // whole subtree together rather than picking it apart node by node.
      const activeRoots = tree.filter((node) => !tasks.isTaskHistorical(node));
      const historyRoots = tree.filter((node) => tasks.isTaskHistorical(node));
      return {
        status: 200,
        body: {
          ...quests.getQuestSummary(db, quest),
          tasks: activeRoots.map(tasks.serializeTaskNode),
          taskHistory: historyRoots.map(tasks.serializeTaskNode),
          lore: lore.listLore(db, quest.id),
          expenses: expenses.listExpenses(db, quest.id),
          invoices: invoices.listInvoices(db, { projectId: quest.id }),
          contracts: contracts.listContracts(db, { projectId: quest.id }),
          client: quest.clientId ? clients.getClientById(db, quest.clientId) : null,
        },
      };
    }

    if (segments.length === 3 && method === 'DELETE') {
      const quest = quests.getQuestBySlug(db, segments[2]);
      if (!quest) throw new NotFoundError(`no quest with slug "${segments[2]}"`);
      quests.deleteQuest(db, quest.id);
      return { status: 200, body: { deleted: true } };
    }

    if (segments.length === 4 && segments[3] === 'archive' && method === 'POST') {
      const quest = quests.getQuestBySlug(db, segments[2]);
      if (!quest) throw new NotFoundError(`no quest with slug "${segments[2]}"`);
      const archived = quests.archiveQuest(db, quest.id);
      return { status: 200, body: quests.getQuestSummary(db, archived) };
    }

    if (segments.length === 4 && segments[3] === 'unarchive' && method === 'POST') {
      const quest = quests.getQuestBySlug(db, segments[2]);
      if (!quest) throw new NotFoundError(`no quest with slug "${segments[2]}"`);
      const unarchived = quests.unarchiveQuest(db, quest.id);
      return { status: 200, body: quests.getQuestSummary(db, unarchived) };
    }

    // Renames the quest (display name only — the slug in this URL stays the
    // quest's address; see quests.renameQuest).
    if (segments.length === 4 && segments[3] === 'name' && method === 'POST') {
      const quest = quests.getQuestBySlug(db, segments[2]);
      if (!quest) throw new NotFoundError(`no quest with slug "${segments[2]}"`);
      const renamed = quests.renameQuest(db, quest.id, body.name);
      return { status: 200, body: quests.getQuestSummary(db, renamed) };
    }

    if (segments.length === 4 && segments[3] === 'billing' && method === 'POST') {
      const quest = quests.getQuestBySlug(db, segments[2]);
      if (!quest) throw new NotFoundError(`no quest with slug "${segments[2]}"`);
      const updated = quests.setQuestBilling(db, quest.id, {
        billingMode: body.billingMode,
        defaultRateCents: body.rate != null && body.rate !== '' ? parseDollarsToCents(body.rate) : undefined,
        flatFeeCents: body.flatFee != null && body.flatFee !== '' ? parseDollarsToCents(body.flatFee) : undefined,
      });
      return { status: 200, body: quests.getQuestSummary(db, updated) };
    }

    if (segments.length === 4 && segments[3] === 'features' && method === 'POST') {
      const quest = quests.getQuestBySlug(db, segments[2]);
      if (!quest) throw new NotFoundError(`no quest with slug "${segments[2]}"`);
      const updated = quests.setQuestFeatures(db, quest.id, {
        invoiceable: body.invoiceable,
        contractsEnabled: body.contractsEnabled,
        expensesEnabled: body.expensesEnabled,
      });
      return { status: 200, body: quests.getQuestSummary(db, updated) };
    }

    if (segments.length === 4 && segments[3] === 'lore') {
      const quest = quests.getQuestBySlug(db, segments[2]);
      if (!quest) throw new NotFoundError(`no quest with slug "${segments[2]}"`);

      if (method === 'GET') {
        return { status: 200, body: lore.searchLore(db, { projectId: quest.id, query: query.get('q') }) };
      }

      if (method === 'POST') {
        // A file was attached (multipart) vs. a plain note/url (JSON) —
        // see the guard in server.js for why both content types reach
        // here at all. One file per lore entry for now; nothing needs more.
        const entry =
          files.length > 0
            ? lore.addLore(db, quest, {
                kind: 'file',
                title: body.title || files[0].filename,
                note: body.note || null,
                file: { data: files[0].data, originalFilename: files[0].filename, mimeType: files[0].mimeType },
              })
            : lore.addLore(db, quest, {
                kind: body.kind,
                title: body.title,
                note: body.note || null,
                url: body.url || null,
              });
        return { status: 201, body: entry };
      }
    }

    if (segments.length === 4 && segments[3] === 'client' && method === 'POST') {
      const quest = quests.getQuestBySlug(db, segments[2]);
      if (!quest) throw new NotFoundError(`no quest with slug "${segments[2]}"`);

      // Either link an existing client (clientId) or create one on the fly
      // and link that — one call either way, no separate "create a client"
      // step required before a quest can have one.
      const client =
        body.clientId != null
          ? clients.getClientById(db, parseId(body.clientId, 'clientId'))
          : clients.createClient(db, {
              name: body.name,
              contactName: body.contactName || null,
              email: body.email || null,
              address: body.address || null,
            });
      if (!client) throw new NotFoundError(`no client with id ${body.clientId}`);

      const updated = quests.linkQuestClient(db, quest.id, client.id);
      return { status: 200, body: quests.getQuestSummary(db, updated) };
    }

    if (segments.length === 4 && segments[3] === 'expenses') {
      const quest = quests.getQuestBySlug(db, segments[2]);
      if (!quest) throw new NotFoundError(`no quest with slug "${segments[2]}"`);

      if (method === 'GET') {
        const uninvoicedOnly = query.get('uninvoicedOnly') === '1';
        return { status: 200, body: expenses.listExpenses(db, quest.id, { uninvoicedOnly }) };
      }

      if (method === 'POST') {
        const amountCents = parseDollarsToCents(body.amount);
        const expense = expenses.logExpense(db, quest.id, {
          description: body.description,
          amountCents,
          incurredOn: body.incurredOn || null,
          billable: body.billable ?? true,
          taxable: body.taxable ?? true,
          taxCategory: body.taxCategory || null,
        });
        return { status: 201, body: expense };
      }
    }

    if (segments.length === 4 && segments[3] === 'invoices') {
      const quest = quests.getQuestBySlug(db, segments[2]);
      if (!quest) throw new NotFoundError(`no quest with slug "${segments[2]}"`);

      if (method === 'GET') {
        return { status: 200, body: invoices.listInvoices(db, { projectId: quest.id }) };
      }

      if (method === 'POST') {
        const draft = invoices.createDraftInvoice(db, quest, {
          chargeGst: body.chargeGst,
          chargePst: body.chargePst,
        });
        return { status: 201, body: draft };
      }
    }

    if (segments.length === 5 && segments[3] === 'invoices' && segments[4] === 'upload' && method === 'POST') {
      const quest = quests.getQuestBySlug(db, segments[2]);
      if (!quest) throw new NotFoundError(`no quest with slug "${segments[2]}"`);
      if (files.length === 0) throw new ValidationError('an uploaded invoice needs a file');

      const uploaded = invoices.createUploadedInvoice(db, quest, {
        file: { data: files[0].data, originalFilename: files[0].filename, mimeType: files[0].mimeType },
        externalNumber: body.externalNumber,
        issueDate: body.issueDate,
        subtotalCents: body.subtotal != null && body.subtotal !== '' ? parseDollarsToCents(body.subtotal) : undefined,
        gstCents: body.gst != null && body.gst !== '' ? parseDollarsToCents(body.gst) : undefined,
        pstCents: body.pst != null && body.pst !== '' ? parseDollarsToCents(body.pst) : undefined,
        totalCents: body.total != null && body.total !== '' ? parseDollarsToCents(body.total) : undefined,
      });
      return { status: 201, body: uploaded };
    }

    if (segments.length === 4 && segments[3] === 'contracts') {
      const quest = quests.getQuestBySlug(db, segments[2]);
      if (!quest) throw new NotFoundError(`no quest with slug "${segments[2]}"`);

      if (method === 'GET') {
        return { status: 200, body: contracts.listContracts(db, { projectId: quest.id }) };
      }

      if (method === 'POST') {
        const draft = contracts.createDraftContract(db, quest, {
          kind: body.kind,
          valueCents: body.value != null && body.value !== '' ? parseDollarsToCents(body.value) : undefined,
          rateCents: body.rate != null && body.rate !== '' ? parseDollarsToCents(body.rate) : undefined,
          maxHours: body.maxHours != null && body.maxHours !== '' ? parseId(body.maxHours, 'maxHours') : undefined,
          estimatedHours:
            body.estimatedHours != null && body.estimatedHours !== ''
              ? parseId(body.estimatedHours, 'estimatedHours')
              : undefined,
          scopeDescription: body.scopeDescription,
          expenses: Array.isArray(body.expenses)
            ? body.expenses.map((expense) => ({
                description: expense.description,
                amountCents: parseDollarsToCents(expense.amount),
              }))
            : undefined,
        });
        return { status: 201, body: draft };
      }
    }

    if (segments.length === 5 && segments[3] === 'contracts' && segments[4] === 'upload' && method === 'POST') {
      const quest = quests.getQuestBySlug(db, segments[2]);
      if (!quest) throw new NotFoundError(`no quest with slug "${segments[2]}"`);
      if (files.length === 0) throw new ValidationError('an uploaded contract needs a file');

      const uploaded = contracts.createUploadedContract(db, quest, {
        file: { data: files[0].data, originalFilename: files[0].filename, mimeType: files[0].mimeType },
        title: body.title,
        effectiveDate: body.effectiveDate || undefined,
      });
      return { status: 201, body: uploaded };
    }
  }

  if (segments[1] === 'clients') {
    if (segments.length === 2 && method === 'GET') {
      return { status: 200, body: clients.listClients(db) };
    }

    if (segments.length === 2 && method === 'POST') {
      const client = clients.createClient(db, {
        name: body.name,
        contactName: body.contactName || null,
        email: body.email || null,
        address: body.address || null,
      });
      return { status: 201, body: client };
    }

    if (segments.length === 3 && method === 'PATCH') {
      const client = clients.updateClient(db, parseId(segments[2], 'client id'), body);
      return { status: 200, body: client };
    }

    // An invoice BY CLIENT: every invoiceable quest linked to this client on
    // one draft (see invoices.createDraftClientInvoice). The body
    // is { itemizeTasks, chargeGst, chargePst }, all optional; the response
    // is the draft plus `skippedQuests` — the quests it left out, and why.
    if (segments.length === 4 && segments[3] === 'invoices' && method === 'POST') {
      const clientId = parseId(segments[2], 'client id');
      const client = clients.getClientById(db, clientId);
      if (!client) throw new NotFoundError(`no client with id ${clientId}`);
      const draft = invoices.createDraftClientInvoice(db, client, {
        itemizeTasks: body.itemizeTasks,
        chargeGst: body.chargeGst,
        chargePst: body.chargePst,
      });
      return { status: 201, body: draft };
    }
  }

  if (segments[1] === 'expenses') {
    if (segments.length === 3 && method === 'PATCH') {
      const patch = { ...body };
      if (patch.amount !== undefined) {
        patch.amountCents = parseDollarsToCents(patch.amount);
        delete patch.amount;
      }
      const expense = expenses.updateExpense(db, parseId(segments[2], 'expense id'), patch);
      return { status: 200, body: expense };
    }

    if (segments.length === 3 && method === 'DELETE') {
      expenses.deleteExpense(db, parseId(segments[2], 'expense id'));
      return { status: 200, body: { deleted: true } };
    }
  }

  if (segments[1] === 'invoices') {
    const invoiceId = segments[2] ? parseId(segments[2], 'invoice id') : null;

    // Every invoice across every quest, for the Invoices page: drafts first,
    // then newest issue date (see invoices.listInvoices). Each row already
    // carries its client's name and the quests it covers. Filters, all
    // optional: ?questSlug= (an invoice by client matches each quest it
    // covers), ?clientId=, ?status=.
    if (segments.length === 2 && method === 'GET') {
      const filters = {};
      const questSlug = query.get('questSlug');
      if (questSlug) {
        const quest = quests.getQuestBySlug(db, questSlug);
        if (!quest) throw new NotFoundError(`no quest with slug "${questSlug}"`);
        filters.projectId = quest.id;
      }
      const clientId = query.get('clientId');
      if (clientId) filters.clientId = parseId(clientId, 'clientId');
      const status = query.get('status');
      if (status) {
        if (!invoices.VALID_STATUSES.includes(status)) {
          throw new ValidationError(`status must be one of ${invoices.VALID_STATUSES.join(', ')}`);
        }
        filters.status = status;
      }
      return { status: 200, body: invoices.listInvoices(db, filters) };
    }

    if (segments.length === 3 && method === 'GET') {
      const invoice = invoices.getInvoiceDetail(db, invoiceId);
      if (!invoice) throw new NotFoundError(`no invoice with id ${invoiceId}`);
      return { status: 200, body: invoice };
    }

    if (segments.length === 4 && segments[3] === 'render' && method === 'GET') {
      const html = renderInvoiceHtml(invoices.getRenderData(db, invoiceId));
      return { status: 200, html };
    }

    if (segments.length === 4 && segments[3] === 'download' && method === 'GET') {
      const invoice = invoices.getInvoice(db, invoiceId);
      if (!invoice) throw new NotFoundError(`no invoice with id ${invoiceId}`);
      const absolutePath = invoices.resolveUploadedInvoiceFilePath(invoice);
      if (!absolutePath) throw new ValidationError('this invoice has no uploaded file to download');
      return {
        status: 200,
        file: { absolutePath, mimeType: invoice.fileMimeType, filename: invoice.originalFilename },
      };
    }

    if (segments.length === 4 && segments[3] === 'issue' && method === 'POST') {
      const issued = invoices.issueInvoice(db, invoiceId, { issueDate: body.issueDate, dueDate: body.dueDate });
      return { status: 200, body: issued };
    }

    if (segments.length === 4 && segments[3] === 'mark-paid' && method === 'POST') {
      const paid = invoices.markPaid(db, invoiceId, { paidDate: body.paidDate });
      return { status: 200, body: paid };
    }

    if (segments.length === 4 && segments[3] === 'void' && method === 'POST') {
      const voided = invoices.voidInvoice(db, invoiceId);
      return { status: 200, body: voided };
    }

    if (segments.length === 3 && method === 'DELETE') {
      invoices.deleteInvoice(db, invoiceId);
      return { status: 200, body: { deleted: true } };
    }
  }

  if (segments[1] === 'contracts' && segments[2] === 'uploaded') {
    // A separate branch, not folded into the generic contractId parsing
    // below: uploaded contracts live under their own path prefix
    // specifically so this never collides with a real contract's numeric
    // id (the two live in separate tables — schema/012-uploaded-
    // contracts.sql — with independent, overlapping id sequences).
    const uploadedId = segments[3] ? parseId(segments[3], 'uploaded contract id') : null;

    if (segments.length === 5 && segments[4] === 'download' && method === 'GET') {
      const contract = contracts.getUploadedContract(db, uploadedId);
      if (!contract) throw new NotFoundError(`no uploaded contract with id ${uploadedId}`);
      const absolutePath = contracts.resolveUploadedContractFilePath(contract);
      if (!absolutePath) throw new ValidationError('this contract has no uploaded file to download');
      return {
        status: 200,
        file: { absolutePath, mimeType: contract.fileMimeType, filename: contract.originalFilename },
      };
    }

    if (segments.length === 4 && method === 'DELETE') {
      contracts.deleteUploadedContract(db, uploadedId);
      return { status: 200, body: { deleted: true } };
    }
  } else if (segments[1] === 'contracts') {
    const contractId = segments[2] ? parseId(segments[2], 'contract id') : null;

    if (segments.length === 3 && method === 'GET') {
      const contract = contracts.getContract(db, contractId);
      if (!contract) throw new NotFoundError(`no contract with id ${contractId}`);
      return { status: 200, body: contract };
    }

    if (segments.length === 4 && segments[3] === 'render' && method === 'GET') {
      const html = renderContractHtml(contracts.getRenderData(db, contractId));
      return { status: 200, html };
    }

    if (segments.length === 4 && segments[3] === 'finalize' && method === 'POST') {
      const finalized = contracts.finalizeContract(db, contractId, { effectiveDate: body.effectiveDate });
      return { status: 200, body: finalized };
    }

    if (segments.length === 3 && method === 'DELETE') {
      contracts.deleteContract(db, contractId);
      return { status: 200, body: { deleted: true } };
    }
  }

  if (segments[1] === 'tax') {
    const yearParam = query.get('year');
    const year = yearParam ? parseId(yearParam, 'year') : undefined;

    if (segments.length === 3 && segments[2] === 'worksheet' && method === 'GET') {
      return { status: 200, body: tax.getWorksheetData(db, { year }) };
    }

    if (segments.length === 4 && segments[2] === 'worksheet' && segments[3] === 'render' && method === 'GET') {
      const html = renderWorksheetHtml(tax.getWorksheetData(db, { year }));
      return { status: 200, html };
    }
  }

  if (segments[1] === 'lore') {
    if (segments.length === 3 && method === 'DELETE') {
      lore.deleteLore(db, parseId(segments[2], 'lore id'));
      return { status: 200, body: { deleted: true } };
    }

    if (segments.length === 4 && segments[3] === 'download' && method === 'GET') {
      const entry = lore.getLore(db, parseId(segments[2], 'lore id'));
      if (!entry) throw new NotFoundError(`no lore with id ${segments[2]}`);
      const absolutePath = lore.resolveLoreFilePath(entry);
      if (!absolutePath) throw new ValidationError('this lore entry has no file to download');
      return {
        status: 200,
        file: { absolutePath, mimeType: entry.mimeType, filename: entry.originalFilename },
      };
    }
  }

  if (segments[1] === 'tasks') {
    if (segments.length === 2 && method === 'POST') {
      const projectId = resolveProjectId(db, body);
      const task = tasks.createTask(db, {
        projectId,
        parentId: body.parentId != null ? parseId(body.parentId) : null,
        title: body.title,
        urgency: body.urgency || 'normal',
        dueDate: body.dueDate || null,
        billable: body.billable ?? true,
      });
      return { status: 201, body: task };
    }

    if (segments.length === 3 && method === 'PATCH') {
      const task = tasks.updateTask(db, parseId(segments[2]), body);
      return { status: 200, body: task };
    }

    if (segments.length === 3 && method === 'DELETE') {
      tasks.deleteTask(db, parseId(segments[2]));
      return { status: 200, body: { deleted: true } };
    }

    if (segments.length === 4 && segments[3] === 'complete' && method === 'POST') {
      const task = tasks.completeTask(db, parseId(segments[2]), {
        hours: body.hours,
        minutes: body.minutes,
        note: body.note || null,
      });
      return { status: 200, body: task };
    }

    if (segments.length === 4 && segments[3] === 'reopen' && method === 'POST') {
      const task = tasks.reopenTask(db, parseId(segments[2]));
      return { status: 200, body: task };
    }

    if (segments.length === 4 && segments[3] === 'set-time' && method === 'POST') {
      const task = tasks.setUnbilledTime(db, parseId(segments[2]), {
        hours: body.hours,
        minutes: body.minutes,
        note: body.note || null,
      });
      return { status: 200, body: task };
    }
  }

  if (segments.length === 2 && segments[1] === 'next' && method === 'GET') {
    const slug = query.get('quest');
    let projectId;
    if (slug) {
      const quest = quests.getQuestBySlug(db, slug);
      if (!quest) throw new NotFoundError(`no quest with slug "${slug}"`);
      projectId = quest.id;
    }
    return { status: 200, body: tasks.listActionableTasks(db, { projectId }) };
  }

  throw new NotFoundError('not found');
}

module.exports = { handleApi };
