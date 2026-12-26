# 02: Show confirmed Orders in Customer history

**What to build:** Let Customers check what they owe and what has been fulfilled from both Telegram history entry points.

**Blocked by:** [Spec 01 ticket 03 — Route Persian shop commands and menu actions](../spec-01/ticket-03.md); [Spec 03 ticket 05 — Reverse stale Deposits without reviving intake](../spec-03/ticket-05.md).

**Status:** ready-for-agent

- [ ] `/subscriptions` and `سفارش‌های من` open the same Persian, paginated history with an empty state. Scope reads to the verified Customer and active association; recheck membership on navigation and detail callbacks.
- [ ] One settled Deposit yields one visible Order awaiting Manager Acceptance. Show the Research Service, locked Quote, both Installment Payments, and fulfilment status separately. Unconfirmed drafts and stale Deposits never appear. Subsequent tickets extend these same reads with their lifecycle outcomes.
- [ ] Exclude other Customers’ Orders, payer and charge identifiers, and private archive references. TypeScript/Vitest exercises both entry points, pagination, confirmed versus unconfirmed intake, and unauthorized reads through Telegram/DRF.
