# 06: Reconcile payment and refund outcomes with Telegram

**What to build:** Let an operator investigate missed payment events and uncertain refunds using Telegram evidence, without issuing another charge or refund on a guess.

**Blocked by:** [05 — Reverse stale Deposits without reviving intake](ticket-05.md).

**Status:** ready-for-agent

- [ ] Expose a permissioned reconciliation action that compares recorded attempts, charges, and refunds with Telegram Star Transactions and authenticated charge/refund updates. Use available payer, payload, amount, and transaction or charge identifiers to match unambiguously; retain the evidence without exposing raw identifiers in Customer responses or routine logs.
- [ ] Route a matched missed charge through the same application and deduplication rules as a success update. A ledger entry does not prove the draft was live: recheck eligibility with the normal transition clock and compensate a verified stale charge instead of backdating settlement. Repeated scans and a later webhook cannot apply the charge or request compensation twice.
- [ ] Matched refund evidence updates the existing refund outcome without a second external refund or duplicate Wallet Credit. Unresolved mismatches and ambiguous effects appear in the Manager review interface without automatic resend. A missing webhook or timeout alone never proves a charge failed or a refund succeeded.
- [ ] TypeScript/Vitest exercises the operator action, native events, and recorded outcomes with local PostgreSQL and controlled Telegram transaction evidence. Cover a missed valid payment, a stale charge, a lost refund event, mismatched evidence, timeout without evidence, and replay. [Spec 06](../../specs/spec-06.md) owns periodic scheduling, leases, and outage recovery.
