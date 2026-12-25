---
name: progress-tracker-s-02-t-03
---

# Progress Tracker - Spec - 02 - Ticket - 03

**Status:** implementation complete; automated checks pass, live deployment checks pending.

## Implemented
- `src/private-drf.ts` enforces one live Order Draft per Customer with a unique index on `order_drafts(customer_id)`. `start-intake` returns 409 `conflict` while the existing draft has `expires_at > now` and replaces a row once `expires_at <= now` even before the sweep runs; a losing concurrent insert maps PostgreSQL error `23505` to 409 `conflict` instead of `dependency_unavailable`. Draft reads, answers, and offer selections reject a draft at `now >= expires_at` with 409 `draft_expired` before version comparison, using the transition time under the lock; locking a Quote leaves `expires_at` one hour from `started_at`.
- `discard-intake` in `createPrivateDrfHandler` validates the private chat, idempotency key, and active Customer association, then deletes the Customer's draft and its unconsumed Quote in the same transaction that records a `work_items` row (`kind = draft_cleanup`) carrying only the work, draft, and Customer identifiers. `createPrivateDrfHandler` exposes `/private/v1/work/sweep` (`sweep-due-work`) to expire due drafts, record their cleanup work, delete them, and return pending work IDs; an `enqueueWork` callback runs after commit and its failure is ignored because the durable row remains pending for the sweep. No checkout, payment ledger, or staged-file cleanup is introduced here.
- `src/telegram-webhook.ts` calls `discard-intake` for explicit outside commands and menu/callback destinations, including `/price` and the separate Wallet menu, before sending the destination response. Intake option and skip callbacks embed their step (`intake:option:<step>:<index>`, `intake:skip:<step>`); an invalid answer, stale callback from an earlier step, or duplicate callback submits nothing, does not discard or advance twice, and re-renders the authoritative Persian prompt from the current draft so lost Valkey navigation hints recover without rewinding progress or extending expiry.

## TDD coverage
- 6 Vitest tests in `tests/tdd/spec-02-ticket-03-test-01.ts` through `tests/tdd/spec-02-ticket-03-test-06.ts` cover: invalid at the exact one-hour cutoff with a locked Quote not extending expiry; competing `start-intake` requests converging on one live draft; explicit outside command or menu action (`/price` and Wallet) discarding the draft and unconsumed Quote before the destination proceeds; invalid, stale, and duplicate callbacks neither discarding, advancing twice, nor reopening intake; discard and expiry removing intake and unconsumed Quote while the periodic sweep finds expired drafts after a queue failure and keeps only detached cleanup references; and loss of Valkey navigation hints not rewinding progress or extending expiry with Persian prompt recovery from authoritative state.

## Commit history
- 12 `s02-t03` commits (6 red test commits `1c8f203`, `037778c`, `97e0bbc`, `5186d22`, `eb5e700`, and `9608e06`; 6 green feature commits `2009d48`, `e4868e3`, `16db2ff`, `549ca96`, `bef7fee`, and `2c948d8`); draft expiry, discard, and callback rationale recorded in `dev/why/order-intake.md` and `dev/why/index.md` (`0189dc8`).

## Verification
- `npm test`: 65 files, 65 tests passed on 2026-12-26.

## Unverified deployment checks
- Live Telegram callback delivery for step-tagged option/skip buttons and outside commands racing an active draft, real queue enqueue/sweep behavior against deployed infrastructure, production PostgreSQL unique-index behavior under real concurrency, and real Valkey navigation-hint loss have not been exercised against live infrastructure; tests use PGlite as the real local PostgreSQL engine, controlled time, and stubbed Telegram/private DRF boundaries.
