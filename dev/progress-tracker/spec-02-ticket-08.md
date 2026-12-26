---
name: progress-tracker-s-02-t-08
---

# Progress Tracker - Spec - 02 - Ticket - 08

**Status:** implementation complete; automated checks pass, live deployment checks pending.

## Implemented
- `src/private-drf.ts` inserts an optional `gift_code` step between `extra_details` and `price_offer` for `thesis-proposal-writing`, `research-project-proposal-writing`, `proposal-editing`, `thesis-editing`, and `article-writing`; `thesis-writing` still advances from its findings source directly to `price_offer`. An explicit skip stores `null` and advances to the Price Offer, and the Standard/Rush offers, locked Quote totals, and installment split remain unchanged.
- `gift_code` is treated as an optional answer step: submitting it requires an authorized active association, the live owned draft, a matching version, current-step placement, and a non-empty value; stale, wrong-step, unverified-actor, wrong-field, or exact-expiry submissions are rejected before reaching the redemption handoff. Success stores `null` instead of the code and advances to `price_offer` without writing Wallet Credit into draft answers or tying credit to the draft.
- `createPrivateDrfHandler` accepts an injected `redeemGiftCode({ actorTelegramId, code })` callback returning `{ outcome: "redeemed", creditedStars }` or `{ outcome: "rejected" }`; a missing callback fails closed as rejected. Redemption runs inside the answer transaction only after all draft and ownership checks. A rejection returns 422 `gift_code_rejected`, leaves the draft at `gift_code` with the same version, answers, and empty offer for retry or skip, and persists the rejection against the idempotency key with the Customer and draft IDs so an exact replay returns the durable failure without calling the handoff again. Replaying a successful request returns the stored outcome without a second redemption.
- `createTelegramWebhookHandler` renders the Persian Gift Code prompt with the explicit `بدون کد هدیه` skip option before pricing; the gift code is not issued, the Wallet ledger and settlement are not implemented here, and intake lookup/cleanup does not reverse a successful redemption (ADR-002).

## TDD coverage
- 2 Vitest tests in `tests/tdd/spec-02-ticket-08-test-01.ts` and `tests/tdd/spec-02-ticket-08-test-02.ts` cover: the Persian Gift Code prompt appearing before pricing on the five eligible services but not on thesis writing, explicit skip preserving the Standard and Rush Price Offer, actor-bound redemption handoff only for an authorized current draft step, rejected-code recoverability, successful redemption advancing to an unchanged Price Offer without draft-bound credit, stale and repeated-submission replay handling without a second redemption, and unchanged totals and Quote split.

## Commit history
- 5 `s02-t08` commits: red test commits `daa4695` and `67f093b`; feature commits `0ab7c85` and `939f4bd`; Gift Code intake and redemption rationale recorded in `dev/why/gift-code.md` and `dev/why/index.md` (`4a3340f`).

## Verification
- `npx vitest run tests/tdd/spec-02-ticket-08-test-*.ts --testTimeout=30000`: 2 files, 2 tests passed.

## Unverified deployment checks
- Live Telegram Gift Code flows for Persian prompts, real Specification 03 redemption behavior and credited funds persisting after discard or expiry, and production VPS or PostgreSQL storage have not been exercised; tests use PGlite as the real local PostgreSQL engine, controlled time, and a stubbed Telegram/private DRF boundary with controlled redemption outcomes.
