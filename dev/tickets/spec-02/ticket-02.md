# 02: Take a thesis proposal from `/purchase` to a locked Quote

**What to build:** Show the six Research Services on `/purchase` and make thesis proposal writing the first complete path from Persian intake to a locked Quote.

**Blocked by:** [01 — Publish and manage Research Service prices](ticket-01.md).

**Status:** ready-for-agent

- [ ] `/purchase` and its menu equivalent show the six Research Services in the [requirements](../../user-requirements.md#shop-items). Selecting thesis proposal writing opens a Customer-owned, versioned Order Draft; this ticket need not implement the other five intake paths.
- [ ] Prompt in the prescribed order for university, Degree, Major, proposal title, study type, student, supervisor, optional advisor, and optional extra details. Render the five Degree and ten study-type choices as specified; accept any free-text Major for every listed Degree. Extra details accept text only, at most 500 words; accept 500 and reject 501. Optional fields can be explicitly skipped. The Gift Code prompt is added by ticket 08.
- [ ] PostgreSQL owns structured, accepted answers and the current step/version. Accept only the authorized actor’s current draft step/version; invalid input does not advance it. Use the shared private DRF action conventions for idempotency and typed outcomes.
- [ ] Present and store both alternatives’ totals and delivery days against the draft/version. In the transaction that would lock the Quote, compare all four displayed values with current terms. If any differ, including only the unselected option or only its duration, redisplay both alternatives and require a new selection. An old callback cannot select the refreshed offer.
- [ ] A current selection locks the option, total, delivery days, catalog provenance, and both installment amounts. Deposit rounds down and Final Payment takes the remainder (801 Stars → 400 + 401). Later Manager edits do not change the Quote; locking creates no Order or Installment Payment records.
- [ ] TypeScript/Vitest drives intake through the Persian bot and private DRF, tests invalid answers and optional skips, changes effective terms through the Manager pricing action, and verifies stale-offer refresh and Quote immutability.
