# 07: Record Customer Cancellation through Support

**What to build:** Let a Customer request cancellation through human Support and let a Manager record the decision and any refund without rewriting delivery history.

**Blocked by:** [06 — Recover paid delivery without charging again](ticket-06.md).

**Status:** ready-for-agent

- [ ] A permissioned, versioned Unfold action records the Support request, decision, and audit reason on the Order. A declined request leaves lifecycle state unchanged. History distinguishes Customer Cancellation from Order Rejection and shows the refund outcome separately from the closure.
- [ ] Closure is unavailable after successful delivery and blocked during an in-flight or ambiguous send until resolved. Make dispatch and closure mutually exclusive. Handle adjustments after delivery separately; preserve existing fulfilment evidence.
- [ ] Approved closure invalidates open payment attempts, releases Wallet holds, suppresses unsent fulfilment work, and durably records any source-valid refund instructions for settled installments. Reuse Spec 03 permissions, fresh MFA, and original-source allocations: full or no XTR refund per charge, and independent Wallet refunds that preserve funding provenance. Compensate a late verified charge on an invalidated attempt without reopening the Order.
- [ ] Use TypeScript/Vitest to cover refusal, unpaid and paid pre-dispatch closures, an in-flight or ambiguous send, actual delivery, late payment, repeated decisions, and refunds across both installments. Verify observable Order history and money outcomes.
