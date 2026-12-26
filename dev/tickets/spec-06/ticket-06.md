# 06: Rehearse off-host restore and Telegram reconciliation

**What to build:** Recover a lost VPS from off-host backups and verify finance, staged files, and uncertain Telegram effects before allowing payments and delivery to resume.

**Blocked by:** [05 — Deploy and verify the single-VPS shop](ticket-05.md).

**Status:** ready-for-agent

- [ ] Back up PostgreSQL and confirmed-but-unarchived staging daily, encrypted and off-host, with credentials protected separately. Exclude draft intake and draft attachment bytes while retaining the payment attempts and references needed for reconciliation.
- [ ] Restore with money and delivery workers paused. Discard unconfirmed Order Drafts and release their holds without reviving checkout. Reconcile missed Stars events and uncertain effects against Telegram before resuming service.
- [ ] Independently verify restored finance records, private archive references, and confirmed staging files. Route missing Telegram archive bytes to the separate, audited package repair flow without charging again.
- [ ] Rehearse host recovery with a test database, staged files, and controlled Telegram evidence. Use TypeScript/Vitest to verify discarded drafts and released holds, restored references, customer-funded reconciliation, and no duplicate settlement or dispatch when work resumes.
- [ ] Record the measured database recovery point and end-to-end service restoration time. Demonstrate at most 24 hours of database loss and service restored within four hours before relying on the recovery procedure.
