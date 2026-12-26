# 04: Issue and review source-preserving refunds

**What to build:** Let an authorized Manager refund a settled charge subject to its original funding sources and distinguish the refund outcome from the Order decision.

**Blocked by:** [03 — Top up Wallet Credit and use it at checkout](ticket-03.md).

**Status:** ready-for-agent

- [ ] A named Unfold refund decision requires the appropriate permission, fresh MFA, and the expected version. Record a redacted audit entry for refund instructions and manual resolution. Show requested, confirmed, failed, and in-review refund outcomes separately from Order state; a decision alone is not proof of money returned. Customer-facing status does not expose raw Telegram charge or payer identifiers.
- [ ] A refund can select a full XTR charge or no XTR, always against the original payer and charge ID. Independently refund up to the charge subject’s remaining settled Wallet portion with append-only compensating credits that preserve the original funding categories. Reverse allocations in reverse spend order for an aggregate partial Wallet refund. Never convert Wallet Credit to XTR. Concurrent or replayed decisions cannot over-refund or duplicate credit.
- [ ] Record the refund request durably and persist each outgoing attempt before calling Telegram, without holding database locks across the call. Retain outcome evidence. A confirmed failure can be retried through the authorized interface; a timeout or ambiguous result goes to review and must not trigger automatic resend. Require Telegram evidence or audited resolution before a further attempt in an ambiguous case.
- [ ] TypeScript/Vitest verifies permission and fresh MFA, full XTR refund to the original payer after transfer, independent partial Wallet refund in reverse order, duplicate and competing requests, and confirmed versus failed versus ambiguous outcomes. Use local PostgreSQL and controlled Telegram responses only. Specs 04–05 own lifecycle decisions that request refunds; Spec 06 owns background scheduling.
