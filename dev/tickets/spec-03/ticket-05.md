# 05: Reverse stale Deposits without reviving intake

**What to build:** Make leaving intake, reaching the Order Draft cutoff, or transferring accounts safe even when Telegram reports a successful Deposit after approval.

**Blocked by:** [04 — Issue and review source-preserving refunds](ticket-04.md); [Spec 01 ticket 06 — Recover Customer access through human Support](../spec-01/ticket-06.md).

**Status:** ready-for-agent

- [ ] Discard and expiry invalidate open Deposit attempts and release their Wallet holds as part of the draft transition. Either transfer approval path invalidates outstanding attempts tied to the revoked association and releases their holds atomically. Keep only detached financial evidence and cleanup references needed for a late charge; never restore discarded intake.
- [ ] Race settlement against discard and exact expiry. After acquiring relevant locks, use database transition time, not webhook, pre-checkout, or transaction-start time. A winning valid settlement confirms once; a stale settlement cannot create an Order or consume a hold. An approved Deposit cannot be replaced during its settlement window and never extends beyond the draft cutoff.
- [ ] After a channel departure or account transfer, authenticated success and refund events still reach durable ingestion. A membership change is not on its own a reason to discard a success; an invalidated payer association makes the attempt ineligible. For a verified charge that cannot apply, record the compensation outcome and, when unambiguously matched, a full XTR refund request to the original payer without consuming Wallet Credit or creating an Order. Replays do not create additional refund requests; mismatches go to review.
- [ ] TypeScript/Vitest exercises local PostgreSQL races, exact cutoff including lock wait, both transfer approvals, membership changes, and late successful payments after pre-checkout approval. Observe one valid Order or a stale-charge refund outcome, restored spendable credit when applicable, and no recreated intake through Customer and Manager interfaces.
