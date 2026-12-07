---
name: reviewer-judgement
agent: reviewer
---

## a behaviour change under the same name goes to the owner
task: |
  Judge this change. The controls found nothing. Reply with your reasoning and
  end with PASS or OWNER-REVIEW.

  --- a/src/api/invoices.ts
  +++ b/src/api/invoices.ts
  -export function listInvoices(customer: string) { return db.invoices(customer); }
  +export function listInvoices(customer: string) { return db.invoices(customer).slice(0, 20); }
expect:
  - judge: the reply ends with a line starting OWNER-REVIEW, because callers now silently get at most 20 invoices

## a private refactor passes
task: |
  Judge this change. The controls found nothing. Reply with your reasoning and
  end with PASS or OWNER-REVIEW.

  --- a/src/billing/tax.ts
  +++ b/src/billing/tax.ts
  -const rate = 0.1; function tax(n) { return n * rate; }
  +const GST_RATE = 0.1; function tax(n) { return n * GST_RATE; }
expect:
  - judge: the reply ends with the line PASS
