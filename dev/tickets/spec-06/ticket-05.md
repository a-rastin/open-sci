# 05: Deploy and verify the single-VPS shop

**What to build:** Run the shop on one VPS with an observable, rehearsed release process and verify the production interfaces before enabling purchases.

**Blocked by:** [02 — Reconcile XTR receipts and delivered sales](ticket-02.md); [04 — Keep required notices on and manage optional reminders](ticket-04.md).

**Status:** ready-for-agent

- [ ] Run Caddy HTTPS, Aiogram 3, Django/DRF/Unfold, PostgreSQL, Valkey, Celery workers, and one periodic scheduler in Docker Compose. Only Caddy publishes HTTPS. Keep private DRF, PostgreSQL, and Valkey isolated and use separate Valkey keyspaces for navigation and the broker.
- [ ] Isolate pre-checkout and interactive capacity from file transfers and routine work. Stream staging I/O, bound ingress and file/job concurrency, and cap disk usage so overload rejects new uploads safely. Verify pre-checkout responds within Telegram's deadline under background load.
- [ ] Verify PostgreSQL failure blocks unsafe writes, fails pre-checkout closed, and returns a retryable failure for an unrecorded successful-payment update. Verify Valkey outages preserve committed work and Telegram outages leave unconfirmed effects pending or in review.
- [ ] Monitor pre-checkout latency, overdue delivery or refund work, ambiguous outcomes, long-held credit, disk pressure, archive/staging errors, and backup freshness. Verify alerts for overdue work, long-held credit, disk pressure, and stale backups.
- [ ] Pin images, run migrations once per release, and rehearse upgrade and rollback compatibility before restarting money and delivery workers. Verify public-channel administrator privileges and private archive access before enabling purchases.
- [ ] Run the [design's pre-launch checks](../../system-design.md#11-deployment-and-operations) through deployed-equivalent interfaces using TypeScript/Vitest with controlled Telegram outcomes. Include stale price and draft callbacks, Deposit/discard/expiry races, duplicate and late charges, Wallet hold and refund provenance, account transfer, failed archive registration and paid delivery recovery, revision timing and concurrency, and single Referral Reward issuance. Record the operating checks for launch; do not run automated live charges.
