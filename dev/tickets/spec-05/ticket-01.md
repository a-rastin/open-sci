# 01: Request and confirm Free and Paid Revisions

**What to build:** Let a Customer submit text from a delivered Order in the Persian bot, see whether the Revision Request is free or paid, and settle a reviewed Paid Revision. Let an authorized Manager review and confirm the request in Unfold.

**Blocked by:** [Spec 04 ticket 05 — Release the selected Deliverable and record receipt](../spec-04/ticket-05.md); [Spec 03 ticket 03 — Top up Wallet Credit and use it at checkout](../spec-03/ticket-03.md).

**Status:** ready-for-agent

- [ ] Accept a text Revision Request only from the owning Customer after a successful first delivery. Record the server submission time and initial content version. Expose the request only to that Customer and authorized Managers.
- [ ] Reserve the single Free Revision if it has not been used and submission falls in the interval from first delivery (inclusive) to one calendar month later (exclusive), at the same Asia/Tehran local time with month-end clamping. Reuse the original delivery timing rule. Use PostgreSQL locks and constraints to enforce at most one open request and one Free Revision consumption per Order.
- [ ] Otherwise lock and show the effective service fee at submission. Seed 100 Stars for thesis proposal writing, research-project proposal writing, and proposal editing; seed 350 for thesis writing, thesis editing, and article writing. Later price changes do not affect the request.
- [ ] Enable settlement only after the Manager reviews the current version. Use a separate Paid Revision charge subject and the shared [Spec 03 settlement rules](../../specs/spec-03.md): Telegram Stars only, or maximum available Wallet Credit with Telegram Stars for any remainder. Recheck eligibility at checkout and settlement; replays cannot settle twice.
- [ ] Confirmation requires current-version review and, for Paid Revisions, successful settlement. Lock the content, consume a reserved Free Revision only at confirmation, and set the due time to confirmation plus 96 hours. A timely submission remains free even if review and confirmation occur after the cutoff. Surface status and deadline through authorized reads.
- [ ] Use TypeScript/Vitest at the Customer, Manager, and payment interfaces with controlled time and Telegram outcomes. Cover month-end clamping, exact cutoff, late confirmation, used entitlement, fee locking, funding choices, and confirmation guards. Use real local PostgreSQL for competing submissions and verify the single open request and reservation through Customer and Manager reads.
