# 02: Reconcile XTR receipts and delivered sales

**What to build:** Give authorized Managers two period reports in Unfold: actual XTR receipts for reconciliation, and delivered Order and revision sales by funding source.

**Blocked by:** [01 — Operate the shop through permissioned Manager views](ticket-01.md); [Spec 03 ticket 03 — Top up Wallet Credit and use it at checkout](../spec-03/ticket-03.md); [Spec 03 ticket 06 — Reconcile payment and refund outcomes with Telegram](../spec-03/ticket-06.md).

**Status:** ready-for-agent

- [ ] Report net direct XTR by actual transaction time, deducting only confirmed XTR refunds at their transaction time and showing Top-Ups and their refunds separately.
- [ ] Report delivered Order and revision sales by delivery period using recorded delivery evidence and settlement allocations. Split sales into direct XTR, customer-funded Top-Up credit, and promotional Wallet Credit. Spending Top-Up credit never creates a second direct XTR receipt.
- [ ] Show refund adjustments by source and actual adjustment time, including adjustments after the original receipt or delivery period. Use ledger and delivery evidence; issued invoices, current prices, and queued or ambiguous deliveries do not establish sales or receipts.
- [ ] Use TypeScript/Vitest at the report interface with independently specified amounts, funding splits, and timestamps. Cover refunded Top-Ups, mixed and Wallet-funded delivered sales, a later-period refund, and records lacking confirmed receipt or delivery evidence.
