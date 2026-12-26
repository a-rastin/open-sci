---
name: progress-tracker-s-04-t-02
---

# Progress Tracker - Spec - 04 - Ticket - 02

**Status:** implementation complete; automated tests were run during implementation, not re-run in this documentation step; live deployment checks pending.

## Implemented
- Added workload-authenticated `POST /private/v1/orders/history` supporting `read-order-history` and `read-order-detail`, available only in a private chat whose chat ID matches a safe-integer actor Telegram ID with an active `customer_associations` row. Invalid requests return 422, mismatched chat or missing active association returns 403, foreign or unconfirmed detail requests return 404 `not_found`, and database failures return 503 `dependency_unavailable`.
- Both reads scope Orders to the active Customer and require an existing `installment_payments` row with `kind = 'deposit'` and `status = 'settled'`, keeping unconfirmed intake, stale or compensated Deposits, and other Customers' Orders out of history and detail. History returns 10 Orders per page ordered by `created_at desc, id desc` with `page`, `page_size`, `total`, and `has_next`; missing, non-positive, or non-safe-integer pages default to 1. The projection includes Order ID, Research Service, fulfilment status, locked Quote, ordered Installments (deposit, final payment), and creation time, while excluding Customer/phone, payer and charge identifiers, payment evidence, and private archive references.
- `/subscriptions` and `سفارش‌های من` normalize to the same `orders` destination (the Persian label is mapped to `/subscriptions` before the private-chat command gate). The bot renders the Persian paginated history with Research Service, locked Quote total, both Installment Payments with separate statuses, and fulfilment status; an empty state (`سفارش‌های من\nهنوز سفارشی ثبت نشده است.`); `بعدی` when `has_next`; `قبلی` when the returned page is above 1; per-Order `orders:detail:<orderId>` callbacks; and `orders:page:<n>` pagination callbacks. Navigation and detail callbacks recheck public-channel membership and active Customer association before calling private DRF, detail reads look the Order up server-side by ID, and DRF errors fall back to safe empty-history or not-found text.

## TDD coverage
- 5 Vitest tests in `tests/tdd/spec-04-ticket-02-test-01.ts` through `tests/tdd/spec-04-ticket-02-test-05.ts` cover: both history entry points opening the same authorized paginated Persian history with one confirmed Order awaiting Manager Acceptance showing Research Service, locked Quote, both Installment Payments, and fulfilment status separately; previous-page navigation from a later page; `سفارش‌های من` routing through the same authorized history as `/subscriptions`; exclusion of unconfirmed intake, stale Deposits, other Customers, and private payment/archive references; and navigation/detail callback membership rechecks plus Telegram and direct DRF detail reads never exposing another Customer's or unconfirmed Order.

## Commit history
- 10 `s04-t02` commits: 5 red test commits `28a51ba`, `3a48104`, `e2a6bb2`, `d3e0523`, and `c19e04f`; 5 feature commits `6feb72b`, `73c096a`, `2e5ce5e`, `bcd4d6d`, and `f02d5b5`; order history rationale recorded in `dev/why/order-history.md` and `dev/why/index.md` (`83c8bae`).

## Verification
- Not run in this documentation subagent step, per instruction; implementation commits were preceded by red/green test steps for each slice.

## Unverified deployment checks
- Live Telegram command/callback delivery and membership responses, production private-DRF networking and error behavior, and real Customer histories larger than one page have not been exercised outside tests; tests use PGlite as the local PostgreSQL engine and stubbed Telegram/private DRF boundaries with controlled outcomes.
