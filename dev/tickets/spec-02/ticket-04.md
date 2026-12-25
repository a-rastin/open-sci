# 04: Quote a research-project proposal

**What to build:** Let a Customer finish the Persian research-project proposal intake and lock a current Standard or Rush Quote.

**Blocked by:** [03 — Keep one live Order Draft and discard it on exit or expiry](ticket-03.md).

**Status:** ready-for-agent

- [ ] Prompt in the [required order](../../user-requirements.md#shop-items) for university, research title, study type, lead researcher, optional other researchers, and optional extra details. Use the specified Persian prompts and ten study-type choices. Do not ask for a Degree or Major. Ticket 08 adds the Gift Code prompt.
- [ ] Require the mandatory fields, permit explicit optional skips, and accept only up to 500 words of text for extra details. Keep validated answers on the versioned Order Draft; bad input leaves the Customer at the same step.
- [ ] Present the service’s Standard and Rush terms without a Degree adjustment. A current choice locks a Quote through the shared behavior and does not create an Order.
- [ ] TypeScript/Vitest drives this path through private DRF and checks Persian prompt rendering, invalid input, optional skips, and successful Quote lock.
