# 08: Grant one Referral Reward on a Qualifying Purchase

**What to build:** Credit the frozen referrer with 100 Stars in Wallet Credit on first successful delivery of a Qualifying Purchase and show the recorded reward in referral statistics.

**Blocked by:** [01 — Share Invitation Links and freeze attribution](ticket-01.md); [05 — Release the selected Deliverable and record receipt](ticket-05.md).

**Status:** ready-for-agent

- [ ] Evaluate both settled installments and the frozen referrer in the same transaction that records first successful delivery and opens the Free Revision window. Grant exactly 100 Stars of Referral Reward credit if net direct XTR or consumed Wallet Top-Up credit remains positive after recorded refunds. No frozen referrer or wholly promotional funding means no award.
- [ ] Grant at most one reward per Order, including concurrent and replayed evidence. An archive upload, pending job, payment, or failed or ambiguous send grants nothing. A later refund does not claw back an earned reward, and a revision cannot earn another.
- [ ] Referral statistics and Wallet reads expose recorded earnings to the referrer without revealing invited Customers’ identities. Manager records distinguish the archive upload, pending send, and successful delivery associated with an award.
- [ ] Use TypeScript/Vitest to verify direct XTR, Wallet Top-Up, mixed and wholly promotional funding, net customer funding reduced to zero, and partial refunds with customer funding remaining. Drive delivery outcomes and assert independent Stars amounts, including exactly 100 on success and no duplicate grant. Release with ticket 05.
