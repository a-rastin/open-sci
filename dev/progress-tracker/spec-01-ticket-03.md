---
name: progress-tracker-s-01-t-03
---

# Progress Tracker - Spec - 01 - Ticket - 03

**Status:** implementation complete; automated checks pass, live deployment checks pending.

## Implemented
- `createTelegramWebhookHandler` in `src/telegram-webhook.ts` routes Persian commands and menu callbacks to matching destinations: `/start`, `/purchase`, and the `shop` callback show the shop menu; `/price`/`prices` and `/terms` serve any verified channel member; `/subscriptions`/`orders`, `/wallet`/`wallet`, and `referral` require an active Customer association. `/support` and `/paysupport` retain ticket 01 behavior.
- Every interactive action, including callbacks, rechecks membership for the acting Telegram user; nonmembers receive Persian join instructions without Customer data. Verified members without an active association receive Persian verification guidance for Customer-specific destinations.
- The association check calls private DRF `/private/v1/customer-identity/authorize` with the workload credential and fails closed when a configured check cannot authenticate (missing credential, failed request, non-200 response, or non-`customer_active` outcome).
- `/terms` explains in Persian that confirmed documents are retained in the private archive while the shop operates, without promising indefinite Telegram retention or exposing an archive reference.

## TDD coverage
- 4 Vitest tests in `tests/tdd/spec-01-ticket-03-test-01.ts` through `-04.ts` cover: matching destinations for Persian commands and menu callbacks after membership checks; active-association requirement for Customer-specific destinations; fail-closed behavior when the association check cannot be authenticated; and Persian terms describing private archive retention without an archive reference or indefinite Telegram promise.

## Commit history
- 8 `s01-t03` commits (4 red test commits and 4 green feature/test refinement commits) from `1515f2f` through `5847296`; rationale recorded in `dev/why/shop-routing.md` and `dev/why/archive-retention.md` (`5847296`).

## Verification
- `npx vitest run tests/tdd/spec-01-ticket-03-test-*.ts`: 4 files, 4 tests passed.
- `npm test`: 42 files, 36 passed and 6 failed at check time; failures are in concurrent ticket-02/ticket-04 files (`spec-01-ticket-02-test-03`, `-04`, `-05`, `-06`, `-09`, and `spec-01-ticket-04-test-04`), unrelated to ticket-03.
- `npx tsc --noEmit`: fails only on existing Node type errors (`node:crypto`, `Buffer`) and `session` possibly-undefined errors in `src/manager-dashboard.ts`, `src/private-drf.ts`, and `tests/tdd/spec-01-ticket-05-test-08.ts`; no ticket-03 errors.

## Unverified deployment checks
- Live Telegram command and callback updates, real channel-membership revocation between actions, production private DRF authorization calls, and Persian message rendering in a Telegram client have not been exercised against deployed infrastructure.
