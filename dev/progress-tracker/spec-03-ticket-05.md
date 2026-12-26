---
name: progress-tracker-s-03-t-05
---

# Progress Tracker - Spec - 03 - Ticket - 05

**Status:** implementation complete; ticket-05 automated checks pass, legacy ticket-03 revoked-association assertions and live deployment checks pending.

## Implemented
- Discard (`discard-intake`), expired-draft sweep, expired-draft replacement, Customer transfer approval (`approve-transfer`), and Manager customer-access recovery now atomically invalidate active `settlement_attempts` tied to the ended draft or revoked Customer/payer association and release their active `wallet_holds` before removing the draft or swapping access. Attempt rows retain their original payer, amount, and charge subject as detached financial evidence, draft cleanup work is still recorded, and no discarded intake or Order is restored.
- `commit-checkout` returns 409 `conflict` and releases its `commit-checkout` idempotency key while the draft has an active `deposit:<draftId>` settlement attempt joined to an approved `pre_checkout_decisions` row; draft expiry is still reported as `draft_expired` before that guard, and Deposit approval remains capped by the draft cutoff without the non-Deposit grace window.
- Successful-payment ingestion locks the attempt row, then the Deposit draft row, and evaluates the payer association and `now() >= draft.expires_at` only after acquiring those locks (the exact cutoff is stale, including a settlement that waited on the draft lock). A matched charge that cannot settle records `compensation_recorded` on `payment_events` and returns 200 without creating an Order, installment, Wallet spend, hold consumption, or recreated draft, even after a prior pre-checkout approval.
- For a matched XTR charge against an invalidated attempt, a stale or discarded Deposit, or an inactive payer association, compensation durably inserts a `requested` `refund_requests` row (with nullable `order_id`) and a `pending` `refund_attempts` row holding the full original charge amount, original `payer_telegram_id`, and Telegram charge ID. A verified charge whose funding, payer, or amount does not match an attempt is recorded as `review_recorded` for review instead. Replays return 200 `duplicate` and create no additional refund request, refund attempt, review record, or Order; mismatched charges are never compensated automatically.

## TDD coverage
- 7 Vitest tests in `tests/tdd/spec-03-ticket-05-test-01.ts` through `tests/tdd/spec-03-ticket-05-test-07.ts` cover: discarding, expiry, Customer transfer approval, and Manager recovery invalidating open mixed Deposit attempts, releasing Wallet holds, restoring spendable credit, and never reviving intake or creating an Order; approved Deposit replacement blocking and exact-cutoff stale compensation with expiry cleanup; late successful payment after account transfer compensated to the original payer with replay safety; late payment after pre-checkout approval and draft cutoff compensated without consuming holds or intake; mismatched verified charges recorded for review with replay safety; draft lock-wait expiry using post-lock transition time; and authenticated success after association invalidation compensated without Wallet Credit consumption or Order creation.

## Commit history
- 15 `s03-t05` commits: 7 red test commits `28ab7b3`, `19dc6f1`, `f8e04ff`, `8fd0c6d`, `27ca243`, `6dd844c`, and `660d99e`; 7 feature/fix commits `8f90950`, `718bf2b`, `d9e792a`, `1ab687f`, `6327d82`, `77c278a`, and `db587ae`; stale Deposit invalidation and compensation rationale recorded in `dev/why/order-intake.md`, `dev/why/paid-outcomes.md`, `dev/why/refunds.md`, `dev/why/transfer-access.md`, and `dev/why/index.md` (`7c622fa`).

## Verification
- `npx vitest run tests/tdd/spec-03-ticket-05-test-*.ts --testTimeout=30000`: 7 files, 7 tests passed.
- `npx vitest run tests/tdd/spec-03-ticket-*.ts --testTimeout=30000`: 31 of 33 tests passed; `tests/tdd/spec-03-ticket-03-test-03.ts` and `tests/tdd/spec-03-ticket-03-test-04.ts` still assert the superseded `not_applicable` outcome and `active` attempt status for revoked-association non-Deposit charges, which now produce `compensation_recorded` and invalidate the attempt.

## Unverified deployment checks
- Live Telegram successful-payment and refund events after membership departure, transfer, discard, and exact cutoff; production database lock contention for the attempt/draft lock order; real Manager recovery and Customer transfer flows; and refund processing of persisted compensation requests by the refund interface/scheduling have not been exercised; tests use PGlite as the real local PostgreSQL engine, controlled time, and stubbed Telegram/private DRF boundaries with controlled outcomes.
