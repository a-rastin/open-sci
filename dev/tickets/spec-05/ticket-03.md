# 03: Decline or withdraw before confirmation

**What to build:** Let the Customer withdraw or an authorized Manager decline a Revision Request before confirmation, without consuming the Free Revision or keeping a settled fee.

**Blocked by:** [02 — Submit DOCX and edit before confirmation](ticket-02.md); [Spec 03 ticket 04 — Issue and review source-preserving refunds](../spec-03/ticket-04.md).

**Status:** ready-for-agent

- [ ] Expose the two actions through the Persian bot and Unfold, respectively. Record the reason where required, audit the Manager decision, and show the closed outcome through authorized reads. Reject closure by these actions after confirmation.
- [ ] Release an unconsumed Free Revision reservation when closing. Assess any new request against the original delivery window using its own submission time; once that window closes, a released reservation does not make a later request free.
- [ ] Invalidate any unpaid attempt and release its Wallet hold. Compensate a verified late charge without reopening the request. If already settled, arrange a full source-preserving refund: return Wallet Credit to its original funding categories and refund the XTR portion to the original payer. Keep refund status distinct from closure.
- [ ] Use TypeScript/Vitest with controlled time and Telegram outcomes to cover both closure actions, renewed eligibility before but not at the cutoff, refusal after confirmation, unpaid hold release, mixed-funding refund provenance, and replay without duplicate refunds. With real local PostgreSQL, verify that closure racing confirmation or settlement produces one consistent outcome.
