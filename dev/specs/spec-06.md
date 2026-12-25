---
name: spec-06
---

# Specification 06: Manager operations, reporting, and recovery

## Problem Statement

The shop must be operable from one VPS, and Managers need reliable records to recover work and report revenue when Telegram, the queue, or the host fails. An incomplete job or a cancelled Order must not be mistaken for a successful external operation.

## Solution

Provide permissioned Manager views, durable background work with explicit evidence and recovery states, source-aware reports, and a tested single-VPS deployment and restore procedure.

## User Stories

1. As a Manager, I want Customer, Order, Wallet, referral, and Revision Request views, so that I can support Customers without editing protected records directly.
2. As a Manager, I want delegated permissions for prices, commerce, fulfilment, Customer access and audit, so that each operator sees and changes only what their role permits.
3. As a Manager, I want a redacted activity log, so that I can see who changed settings or resolved a financial or delivery issue.
4. As a Manager, I want net direct XTR receipts with Top-Ups shown separately, so that I can reconcile actual Stars movements.
5. As a Manager, I want delivered Order and revision sales grouped by funding source, so that spending Top-Up credit does not count again as direct XTR.
6. As a Manager, I want refund adjustments reported with their timing, so that refunds do not silently disappear into the current price or sales total.
7. As a Manager, I want required notices kept enabled and optional reminders configurable, so that I can reduce noise without suppressing payment or delivery messages.
8. As a Manager, I want to inspect notification, delivery and refund attempts and retry confirmed failures, so that I can recover work without replaying an ambiguous outcome.
9. As a Customer, I want a queue outage not to erase my payment or order, so that pending work can resume when the queue returns.
10. As a Customer, I want an unavailable database to prevent unsafe payment approval, so that an unrecorded change is not treated as complete.
11. As an operator, I want pre-checkout traffic isolated from slow file and background work, so that Telegram's response deadline remains achievable under load.
12. As an operator, I want alerts for stale backups, disk pressure, long-held credit, and overdue delivery or refund work, so that I can intervene before reliability degrades.
13. As an operator, I want a practiced off-host restore and Telegram reconciliation, so that I can recover a lost VPS without reviving expired drafts or double-processing effects.
14. As an operator, I want a launch checklist for channel privileges, archive access and production interfaces, so that I do not accept purchases before the shop is ready.

## Implementation Decisions

- Use Django Unfold to expose owning-module reads and named domain actions for Customer management, service/Degree pricing, Standard/Rush settings, Gift Codes, Wallet and referrals, payment tracking, Orders, package delivery and revisions, notices, reports and audit. Apply the permission, fresh MFA and stale-version rules from [Specification 01](spec-01.md). Never expose raw edits to balances, settled payments, locked Quotes or lifecycle state.
- Append audit records for privileged actions, including recovery, file access, price/settings/promotion changes, state decisions, refunds and ambiguous-work resolution. Record actor, role, object, time and redacted reason/change; expose Order, payment, refund, and attempt status separately. Required payment, readiness and delivery notices stay enabled; optional reminders may be toggled and suppressed if membership cannot be verified. Notice delivery is not evidence of Deliverable release.
- Report net direct XTR by actual transaction time with confirmed refunds deducted and Top-Ups separate. Separately report Order and revision sales by delivery period, split into direct XTR, customer-funded Top-Up credit, and promotional Wallet Credit. Show refund adjustments and timing. Use ledger and delivery evidence, not issued invoices, current prices, or queued events.
- Implement durable PostgreSQL work records for archive registration, draft cleanup, delivery, refunds and notices, committed alongside their owning transition. Celery receives a work ID; scans run at least once a minute, resuming unclaimed due work and expiration even after a failed enqueue. Reconcile Telegram Stars initially every 15 minutes and after outages. Sweep abandoned draft files even when Valkey is down; draft cleanup is not solely a delayed task.
- Claim with a lease and persist attempts before Telegram I/O; never hold database locks across external calls. Recheck state, file version and destination at dispatch. An expired lease does not mean a send or refund failed. Retry known failures with bounded exponential backoff and honor `retry_after`; escalate repeated, permanent and ambiguous outcomes. Require Telegram evidence or an audited Manager resolution before replaying an ambiguous send or refund. Protect cancellation from unresolved dispatch.
- Provision one VPS with Docker Compose: Caddy HTTPS, Aiogram 3, Django/DRF/Unfold, PostgreSQL, Valkey, Celery workers and one periodic scheduler. Only Caddy publishes HTTPS; private DRF, PostgreSQL and Valkey remain isolated. Separate Valkey navigation and broker keyspaces; isolate pre-checkout and interactive capacity from file transfers and routine work. Stream staging I/O; cap disk and job concurrency so overload rejects new uploads safely. Monitor pre-checkout latency, aged work, ambiguous outcomes, credit holds, archive/staging errors and backup freshness.
- Pin images and run migrations once per release. Test upgrade and rollback compatibility before restarting money and delivery workers. Verify public-channel administrator access and private archive access before enabling purchases. PostgreSQL failure blocks unsafe writes and approval; Valkey failure does not erase durable state; Telegram failure leaves unconfirmed effects pending or in review.
- Back up PostgreSQL and confirmed-but-unarchived staging daily, encrypted and off-host, with credentials protected separately. Omit draft intake and attachment bytes without losing reconciliation references. Restore with workers paused; discard unconfirmed drafts and release holds, reconcile Stars and uncertain effects, verify archive references and staged files, then resume. Missing Telegram archive bytes require separate package repair. Practice and verify recovery independently against the design targets: at most 24 hours of database loss and service restored within four hours.

## Testing Decisions

- Use TypeScript/Vitest against deployed-equivalent interfaces and controlled Telegram outcomes. Assert reports from independent fixture amounts, funding categories and timestamps, including refunded Top-Ups and Wallet-funded delivered sales. Verify permissions, audit redaction and required notices staying enabled.
- Interrupt the queue after a committed decision, redeliver jobs, expire a lease during external work, fail an archive upload, and simulate confirmed and ambiguous outcomes. Verify visible work status and recovery rather than internal queue mechanics. Verify PostgreSQL unavailability fails pre-checkout closed and does not acknowledge an unrecorded success event.
- Rehearse deployment and restoration with a test database, staged files and simulated Telegram evidence. Verify restored references, reconciliation, release of draft holds, and no duplicate settlement or dispatch; measure against both recovery targets. Use the [design's pre-launch checks](../system-design.md#11-deployment-and-operations) as the release gate; no automated live charges.

## Out of Scope

Multi-host high availability, permanent second file storage, a public reporting interface, and recovery guarantees for missing Telegram archive bytes.

## Further Notes

Integrates Specifications [01](spec-01.md), [02](spec-02.md), [03](spec-03.md), [04](spec-04.md), and [05](spec-05.md). This specification owns cross-cutting operations and launch verification; durable work and audit invariants apply from the first specification that needs them. See [background work](../system-design.md#8-background-work-capacity-and-external-failures) and [operations](../system-design.md#11-deployment-and-operations).
