# 03: Keep one live Order Draft and discard it on exit or expiry

**What to build:** Make the thesis proposal path safe to resume after invalid answers or lost navigation, and make leaving intake or reaching the one-hour cutoff irreversible for that draft.

**Blocked by:** [02 — Take a thesis proposal from `/purchase` to a locked Quote](ticket-02.md).

**Status:** ready-for-agent

- [ ] Concurrent starts for the same Customer cannot create two live Order Drafts. The hard cutoff is one hour from original creation; at the exact expiry instant the draft is invalid, even before cleanup. Quote lock does not extend the deadline. Use the database transition time after taking the relevant locks.
- [ ] An explicit outside command or menu action (including `/price` and the separate Wallet menu) discards the draft before the destination proceeds. An invalid answer, a stale callback, or a duplicate callback does not discard, advance twice, or reopen intake.
- [ ] Losing Valkey navigation hints does not rewind PostgreSQL progress or extend expiry. The Persian bot can recover the current step from authoritative state.
- [ ] Discard and expiry remove intake and the unconsumed Quote; periodic work finds expired drafts even after a queue failure. Preserve only the detached references needed for payment reconciliation or file cleanup. The owning behavior is completed by ticket 05 for staged files and [Specification 03](../../specs/spec-03.md) for attempt invalidation, hold release, and stale charges; do not introduce checkout or a fake payment ledger here.
- [ ] TypeScript/Vitest uses controlled time and real local PostgreSQL to exercise competing starts, exact cutoff, Quote lock without extension, replay and stale callbacks, Valkey navigation loss, and discard-before-destination ordering through the shared interfaces.
