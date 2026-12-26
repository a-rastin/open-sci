# 03: Top up Wallet Credit and use it at checkout

**What to build:** Let a Customer buy Wallet Credit with Telegram Stars, then choose Telegram Stars alone or apply the maximum spendable credit to the Deposit. Use the same settlement interface for all funding choices.

**Blocked by:** [01 — Manage Wallet Credit and redeem Gift Codes](ticket-01.md); [02 — Settle a Quote Deposit with Telegram Stars](ticket-02.md).

**Status:** ready-for-agent

- [ ] The Persian `افزایش موجودی` flow accepts only a positive whole number within configured and Telegram limits. Each Wallet Top-Up is a separate XTR-only charge subject, not an installment; only a valid settled charge grants equal Top-Up credit. Replayed or delayed updates cannot grant the credit twice.
- [ ] New approval closes after 15 minutes for a Top-Up; an already approved attempt may settle through the additional five-minute window only while eligible. No new invoice may replace an approved attempt during its settlement window. Apply the same non-Deposit timing policy to Final Payment and Paid Revision through the shared interface; verify with controlled eligibility and leave production lifecycle guards to [Spec 04](../../specs/spec-04.md) and [Spec 05](../../specs/spec-05.md).
- [ ] Quote checkout shows the exact split for XTR alone or the maximum Wallet Credit, capped at the amount due. If spendable credit changes the proposed split before commitment, return and display the new split for confirmation instead of invoicing or spending against the old one.
- [ ] Spend Gift Code and Referral Reward credit before Top-Up credit; within each group use oldest first, then stable ID. Wallet-only settlement checks subject eligibility under locks and commits the Deposit without a Telegram invoice. Mixed settlement holds the exact allocations and invoices only the XTR remainder. Held credit is unavailable to competing charges; commit the held allocations only on a valid settlement and release them on invalidation. Ticket 05 covers draft cutoff and transfer integration.
- [ ] TypeScript/Vitest exercises a Top-Up followed by a Wallet-funded Deposit through the Persian bot and private DRF. With local PostgreSQL and controlled Telegram outcomes, cover configured bounds, replay, grace-period edges, Wallet-only and mixed funding, changed splits, competing holds, and source order including timestamp ties. Use controlled Referral Reward credit rather than implementing the reward lifecycle.
