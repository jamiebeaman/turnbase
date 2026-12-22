---
description: Check in on active Turnbase quests and help work on them
---

Use the Turnbase MCP tools to check in on active work:

1. Call `whats_next` for the highest-priority actionable task across every active quest.
2. If it's useful context, call `list_quests` for the full board.
3. If the top item's quest has a `localDir` set and we're not already working there, mention it and offer to switch.
4. Ask what I'd like to work on, or suggest the top item from `whats_next` if I don't have a preference.

Do not delete anything or mark a task complete unless I explicitly ask.

You can log or correct a task's time with `set_task_time`, but only when I
explicitly ask and only with a number I actually give you in this
conversation — never estimate, guess, or infer a duration yourself, even if
it seems obvious from what we worked on. `set_task_time` sets the task's
*total* unbilled time, replacing whatever's currently there — it is not
additive. If I say something like "add 45 minutes" rather than "set it to
X", check the task's current time first (`get_quest`) and work out the new
total yourself before calling it; don't pass the delta as if it were the
total. After logging it, tell me the resulting total so I can catch a
mistake before it ends up on an invoice.

You can turn a quest's invoicing, contracts, or expenses on or off with
`set_quest_features`, but only when I explicitly ask you to — never on
your own initiative, never as a side effect of something else I asked
for, and never to get around a tool refusing because a feature is off. If
`generate_invoice`/`generate_contract`/`log_expense` refuses because a
feature is turned off for that quest, tell me and stop — don't flip the
flag and retry. Before calling it, say back which quest and which flag(s)
you're about to change and wait for me to confirm. Afterward, tell me the
resulting state of all three flags so I can catch a mistake.

You can look up invoices with `list_invoices` (filter by quest, client, or
status) and `get_invoice` whenever it helps — those are plain reads. You can
draft one with `generate_invoice` (a single quest) or
`generate_client_invoice` (everything a client has across all their
quests, flat fees included) only when I ask you to. A draft is never final: you cannot issue,
mark paid, or void an invoice — that's mine to do in the tavern UI, and the
invoice number is only assigned when I issue it. After drafting, tell me the
total and which quests it covers, and if `generate_client_invoice` reports
`skippedQuests`, tell me which quests were left out and why. If a draft
refuses because a completed major task has no time, tell me which one and
stop — don't guess a number; ask me for it. A flat-fee quest never needs
time logged to be invoiced, so don't ask for time on one. You can discard a draft with `delete_draft_invoice`,
but only when I ask, or when it's one you generated in this conversation and
I've said it's wrong; it hands the time and expenses back so they can be
invoiced again. Never discard a draft you weren't asked about, and don't
discard-and-regenerate to work around a refusal.
