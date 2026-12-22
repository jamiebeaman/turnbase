<!--
  Turnbase — British Columbia independent contractor services agreement.

  This is a starting-point template, not legal advice. Per the project
  plan, this should get a one-time review by a BC lawyer before relying
  on it with a real client — the wording here is a reasonable plain-
  language draft, not something written or reviewed by a lawyer.

  Placeholders:
    {{scopeDescription}}, {{effectiveDate}} — from the contract itself, substituted
      into the parsed HTML — see markdown.js's fillPlaceholders for why that
      happens after parsing, not before.
    {{partiesParagraph}}, {{paymentTerms}}, {{estimatedHoursNote}}, {{expenseSchedule}} —
      computed markdown fragments, spliced into this file's *source* by
      src/render/contract.html.js before it's parsed. partiesParagraph still
      contains its own {{fullName}}/{{clientAddress}}/etc. tokens, which get
      filled on the same later, after-parsing pass as scopeDescription above —
      building it in JS rather than writing it out here is what lets the
      client's address clause disappear cleanly when there isn't one, instead
      of rendering "...of , Attention:...". estimatedHoursNote is the empty
      string, and disappears entirely, when no estimate was given.
      expenseSchedule works the same way when no expenses were itemized at
      draft time — but unlike estimatedHoursNote, it's the *only* conditional
      piece of Section 3 below: the general reimbursement/overhead-exclusion
      wording around it is static (always present), since the right to bill
      a Project-related expense at all shouldn't depend on whether one
      happened to be known yet when the contract was drafted.
      expenseSchedule's own numbered list still substitutes each expense's
      description on the after-parsing pass, same as scopeDescription — see
      buildExpenseScheduleMarkdown in contract.html.js for why a user-typed
      description can never be spliced in before parsing.
-->

# Independent Contractor Services Agreement

{{partiesParagraph}}

## 1. Scope of Work

The Contractor will provide the following services to the Client (the "Project"):

{{scopeDescription}}

{{estimatedHoursNote}}

## 2. Payment

{{paymentTerms}}

Invoices are due according to the payment terms stated on each invoice. Amounts not paid when due may result in the Contractor suspending work on the Project until payment is received.

## 3. Expenses

In addition to the fee or rate described in Section 2, the Client will reimburse the Contractor for reasonable, Project-related expenses actually incurred in connection with the Project — including but not limited to software licenses or subscription fees, domain registration or hosting costs, stock assets or licensed content, fees paid to other contractors or service providers engaged for the Project, and similar third-party costs reasonably necessary to complete the Project — whether identified at the time this Agreement is signed or arising later as the Project progresses.

Where practical, the Client may instead pay a vendor or service provider directly for a Project-related expense (for example, by providing payment information directly to the vendor), in which case no reimbursement is owed to the Contractor for that expense.

{{expenseSchedule}}

Except for an expense already covered by an itemized schedule above, the Contractor will itemize each reimbursable expense and bill the Client for it according to the Contractor's usual invoicing practice described in Section 2.

This Agreement does not require the Client to reimburse the Contractor for the Contractor's own overhead or general cost of doing business — including, without limitation, the Contractor's own equipment and software not specific to the Project, home or studio office costs, business insurance, and administrative time not otherwise billed under Section 2 — all of which remain the Contractor's own responsibility.

## 4. Change Requests

Any change to the scope of work described in Section 1 must be agreed to in writing by both parties before the Contractor begins the additional work. A change that increases the scope may result in an adjusted fee, rate, or hours cap, to be agreed in writing at the time of the change.

## 5. Intellectual Property

All work product created by the Contractor specifically for the Project — code, designs, and documentation delivered to the Client as part of the Project — is assigned to the Client only once the Contractor has received payment in full for that work. Until full payment is received, all such work product remains the property of the Contractor.

This Agreement does not transfer ownership of the Contractor's own pre-existing tools, libraries, or general-purpose code not created specifically for the Project. The Contractor may continue to use, re-use, and license such material to others.

## 6. Confidentiality

Each party agrees to keep confidential any non-public information disclosed by the other party in connection with the Project, and to use it only for the purposes of the Project. This obligation continues for two years after the Project ends, and does not apply to information that was already public, already known to the receiving party, or independently developed without reference to the disclosing party's information.

## 7. Independent Contractor Status

The Contractor is an independent contractor, and nothing in this Agreement creates an employment, partnership, or agency relationship between the parties. In particular, the Contractor:

1. controls the means, manner, and schedule by which the services are performed;
2. supplies their own tools, equipment, and place of work;
3. is free to provide services to other clients during the term of this Agreement;
4. is solely responsible for their own income tax and, where applicable, GST/HST in connection with amounts paid under this Agreement.

## 8. Limitation of Liability

The Contractor's total liability arising out of or related to this Agreement is limited to the total amount paid by the Client under this Agreement. Neither party is liable to the other for indirect, incidental, or consequential damages, even if advised of the possibility of such damages.

## 9. Termination

Either party may terminate this Agreement for any reason with 14 days' written notice to the other. On termination, the Client remains responsible for paying the Contractor for all work completed up to the date of termination, on the terms set out in Section 2.

## 10. Governing Law

This Agreement is governed by the laws of the Province of British Columbia and the federal laws of Canada applicable in it.

---

Agreed:

**{{fullName}}**, Contractor

Date: _______________

**{{clientContactName}}**, on behalf of **{{clientName}}**, Client

Date: _______________
