---
name: progress-tracker-s-01-t-07
---

# Progress Tracker - Spec - 01 - Ticket - 07

**Status:** implementation complete; automated checks pass, live deployment checks pending.

## Implemented
- `createTelegramWebhookHandler` in `src/telegram-webhook.ts` forwards authenticated private-chat `successful_payment` and `refunded_payment` updates to the private payments ingestion seam (`POST /private/v1/payments/events`) with the workload credential and a `${update_id}:${kind}` idempotency key, returning 200 without consulting channel membership or the actor's current association. Unauthenticated updates still fail webhook-secret validation (401) before reaching the seam. Durable ingestion, acknowledgement, and reconciliation remain with later specifications.
- Pre-checkout is a distinct synchronous path in `createTelegramWebhookHandler`: only a valid XTR payment query with a positive safe-integer amount, non-empty invoice payload, and acting Telegram user proceeds; it checks public-channel membership with a 4-second timeout and calls private DRF `POST /private/v1/customer-identity/pre-checkout-eligibility` with a 4-second timeout, failing closed with `ok: false` on any validation, membership, eligibility, timeout, or dependency failure within Telegram's ten-second budget. No attempt ID, phone number, credential, or reason is returned in the answer or response.
- `createPrivateDrfHandler` in `src/private-drf.ts` exposes `pre-checkout-eligibility` and returns `eligible` only when the invoice payload names an unpaid attempt whose `payer_telegram_id` equals the actor and that actor still has an active Customer association; stale payer associations and attempts bound to a revoked payer are `ineligible`. Invalid requests return 422 and dependency failures return 503.
- `resolve-destination` in `createPrivateDrfHandler` resolves receipts and paid Deliverables to the Customer's current active linked private chat for both `receipt` (by charge ID) and `deliverable` (by archive reference) without consulting channel membership or calling Telegram. Re-resolving before dispatch observes a transfer; an in-flight attempt retains its original `payer_telegram_id` and `destination_chat_id` evidence, and a missing active association returns `destination_unavailable` rather than falling back to a revoked chat. Responses and routine logs do not expose raw charge references, private archive references, phone numbers, or the workload credential. Sends, parking, and retries remain with later specifications.

## TDD coverage
- 3 Vitest tests in `tests/tdd/spec-01-ticket-07-test-01.ts` through `-03.ts` cover: authenticated successful-payment and refund events reaching the ingestion seam with workload authentication after a transfer and channel departure while unauthenticated updates never reach it; fail-closed synchronous pre-checkout eligibility covering eligible members, nonmembers, membership lookup errors and timeouts within ten seconds, stale revoked payers, and reuse of stale attempts; private destination resolution for receipts and paid Deliverables before and after transfer, preserved in-flight evidence, missing-destination unavailability without revoked-chat fallback, and non-disclosure in responses and routine logs.

## Commit history
- 6 `s01-t07` commits (3 red tests and 3 green feature commits) from `c2237a4` through `4328114`; rationale recorded in `dev/why/paid-outcomes.md` (`0425a45`).

## Verification
- `npx vitest run tests/tdd/spec-01-ticket-07-test-*.ts --testTimeout=30000`: 3 files, 3 tests passed.
- `npm test`: 52 files, 52 tests passed.
- `npx tsc --noEmit`: fails only on existing missing Node types (`node:crypto`, `Buffer` in `src/manager-dashboard.ts`, `src/private-drf.ts`, `tests/tdd/spec-01-ticket-05-test-08.ts`, `tests/tdd/spec-01-ticket-06-test-02.ts`) and `session` possibly-undefined errors in `src/manager-dashboard.ts`; no ticket-07 errors.

## Unverified deployment checks
- Live Telegram successful-payment and refund updates, real pre-checkout queries inside the ten-second response budget, production channel-membership lookups, real XTR payments/refunds, deployed private DRF ingestion behavior, real PostgreSQL schema behavior, and live destination sends/retries (owned by later specifications) have not been exercised against deployed infrastructure.
