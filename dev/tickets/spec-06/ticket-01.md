# 01: Operate the shop through permissioned Manager views

**What to build:** Let Managers support Customers and operate the shop in Django Unfold through owning-module views and named domain actions, with a redacted record of privileged activity.

**Blocked by:** [Spec 01 ticket 06 — Recover Customer access through human Support](../spec-01/ticket-06.md); [Spec 02 ticket 01 — Publish and manage Research Service prices](../spec-02/ticket-01.md); [Spec 03 ticket 04 — Issue and review source-preserving refunds](../spec-03/ticket-04.md); [Spec 04 ticket 07 — Record Customer Cancellation through Support](../spec-04/ticket-07.md); [Spec 04 ticket 08 — Grant one Referral Reward on a Qualifying Purchase](../spec-04/ticket-08.md); [Spec 05 ticket 04 — Deliver the revised package privately](../spec-05/ticket-04.md).

**Status:** ready-for-agent

- [ ] Expose Customer, Order, Wallet, referral, payment, refund, package delivery, and Revision Request views, plus management of Research Service and Degree pricing, Standard/Rush settings, and Gift Codes. Show Order, payment, refund, and attempt status independently.
- [ ] Enforce delegated Customer access, prices, commerce, fulfilment, and audit permissions on both reads and actions. Apply the [Spec 01](../../specs/spec-01.md) fresh MFA requirements and reject stale action versions. Restrict Customer file access to the owning Order or Revision Request.
- [ ] Route changes through named domain actions. Unfold provides no raw edits to Wallet balances, settled payments, locked Quotes, or lifecycle state.
- [ ] Append audit entries for privileged actions, including access recovery, file access, changes to prices, settings and promotions, state decisions, refunds, and manual resolution of ambiguous work. Record actor, role, object, time, and a redacted reason or change; do not expose secrets, Customer intake, or raw Telegram charge or file references.
- [ ] Use TypeScript/Vitest through Manager interfaces to verify permission denial, stale versions, fresh MFA, successful named actions, audit redaction, and the separate statuses of a cancelled Order and its unresolved refund.
