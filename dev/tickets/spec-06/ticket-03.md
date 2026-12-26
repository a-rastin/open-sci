# 03: Resume durable work and resolve uncertain Telegram outcomes

**What to build:** Resume committed work after queue outages and give authorized Managers enough evidence to recover failed or uncertain Telegram operations without unintended refunds or duplicate sends.

**Blocked by:** [01 — Operate the shop through permissioned Manager views](ticket-01.md); [Spec 03 ticket 06 — Reconcile payment and refund outcomes with Telegram](../spec-03/ticket-06.md); [Spec 04 ticket 07 — Record Customer Cancellation through Support](../spec-04/ticket-07.md).

**Status:** ready-for-agent

- [ ] Extend existing durable work handling across archive registration, Order Draft cleanup, delivery, refunds, and notices. Commit PostgreSQL work records with their owning transitions and pass only work IDs to Celery. Scan at least once a minute for unclaimed due work and expirations, including work committed before failed enqueue. Sweep abandoned draft files even while Valkey is down.
- [ ] Reconcile Telegram Stars initially every 15 minutes and after outages, using durable payment and refund evidence. Do not settle an ineligible charge or revive a discarded or expired Order Draft.
- [ ] Claim work with a lease, persist attempts before Telegram I/O, and release database locks before external calls. Recheck current state, destination, and file version where applicable at dispatch. Redelivery and expired leases do not authorize a duplicate send or refund.
- [ ] Retry known failures with bounded exponential backoff and honor Telegram's `retry_after`. Escalate repeated, permanent, and ambiguous outcomes. Never infer failure from a timeout or expired lease; require Telegram evidence or an audited Manager resolution before replaying an ambiguous send or refund. Block cancellation while dispatch is unresolved.
- [ ] Show work and attempt status to authorized Managers and expose named retry and resolution actions. An unconfirmed archive upload does not register a package; unconfirmed delivery or refund does not mark the effect successful.
- [ ] Use TypeScript/Vitest through payment, dispatch, and Manager recovery interfaces. Interrupt the queue after commit, redeliver work, expire a lease during external I/O, fail an archive upload, and exercise known failures and ambiguous send and refund outcomes. Verify durable status and resulting effects with controlled Telegram outcomes.
