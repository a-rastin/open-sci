---
name: progress-tracker-s-03-t-04
---

# Progress Tracker - Spec - 03 - Ticket - 04

**Status:** implementation complete; automated checks pass, live deployment checks pending.

## Implemented
- `POST /managers/refund-decisions` is the authorized Manager refund interface requiring an authenticated session, CSRF token, the `refund-decisions` permission, fresh TOTP, and the expected Order `version`. Missing or stale MFA, missing permission, or CSRF mismatch returns 403; a stale version returns 409; malformed fields return 422; and denied attempts create no refund request, attempt, audit entry, or Telegram call. Accepted decisions, retries, and resolutions increment the Order version and write one `audit_entries` row with the Manager, role `refund`, Order target, reason, and time, never raw Telegram charge/payer IDs or credentials.
- Full XTR `refund-deposit` takes no amount and selects the Order's settled successful Telegram Deposit payment, using the stored original `payer_telegram_id` and `telegram_charge_id` so refunds still target the original payer after an account transfer. A non-empty amount returns 422, an Order without a settled XTR charge (including Wallet-only) returns 409, a second attempt for the same charge ID returns 409, and competing same-version decisions resolve under the Order row lock to exactly one success and one 409. A mixed Deposit's Wallet portion remains independently refundable, partial XTR is rejected, and Wallet Credit is never converted to XTR.
- Independently, `refund-wallet` refunds up to the Order's remaining settled `wallet_spends` minus existing `wallet_refund_allocations`, writing append-only compensating `wallet_grants` that preserve each original funding source and link back through the original spend without mutating spends. Allocations reverse spend order (Top-Up before Gift Code/Referral Reward, newest first with stable ID ties); Wallet refunds settle locally as confirmed requests with no attempt or Telegram call, and amounts above the remaining settled Wallet portion return 409. `wallet_spends` now records `order_id` during full-Wallet and mixed settlement to scope Order refunds.
- `refund-deposit` and `retry-refund` persist the `requested` refund request and a `pending` attempt (charge, original payer, amount) plus audit and Order version increment before calling Telegram `refundStarPayment`, closing the transaction before the network call. A successful `ok` response marks the request and attempt `confirmed` with retained evidence; a non-ok response marks them `failed` and returns 502; a thrown or network-ambiguous call marks them `in_review` with evidence and returns 503. A `failed` request can be retried via `retry-refund` against the same request, charge, and payer; an `in_review` request refuses retry until `resolve-refund` records an audited `failed` or `confirmed` resolution, with no automatic resend.
- Refund outcomes remain separate from Order state. `GET /managers/refunds?orderId=...` returns the permissioned Manager view of the Order plus refund requests with attempts and evidence, while `POST /private/v1/orders/status` returns only the Order ID and status plus refund request IDs and statuses to the actively associated Customer in the matching private chat, exposing no Telegram charge ID, payer ID, evidence, or phone/actor identifiers.

## TDD coverage
- 4 Vitest tests in `tests/tdd/spec-03-ticket-04-test-01.ts` through `tests/tdd/spec-03-ticket-04-test-04.ts` cover: full XTR refund to the original payer after account transfer with persistence-before-Telegram, fresh MFA, expected version, audit redaction, and outcome/Order-state separation; partial settled Wallet refund in reverse spend order with append-only source-preserving credits and replay/excess rejection; confirmed Telegram failure retry, timeout entering `in_review` with no automatic resend, and audited resolution before another attempt; and competing or replayed full XTR and Wallet decisions, partial XTR rejection, no Wallet-to-XTR conversion, and customer-facing status redaction.

## Commit history
- 9 `s03-t04` commits: 4 red test commits `7f41e07`, `71558b1`, `fd858d7`, and `1c6df1d`; 4 feature commits `eb55def`, `5cba8dd`, `727453b`, and `aa26eb1`; refund selection, attempt lifecycle, and Wallet refund rationale recorded in `dev/why/refunds.md`, `dev/why/wallet-credit.md`, and `dev/why/index.md` (`44702da`).

## Verification
- `npx vitest run tests/tdd/spec-03-ticket-04-test-*.ts --testTimeout=30000`: 4 files, 4 tests passed.
- `npx vitest run tests/tdd/spec-03-ticket-01-test-*.ts tests/tdd/spec-03-ticket-02-test-*.ts tests/tdd/spec-03-ticket-03-test-*.ts tests/tdd/spec-03-ticket-04-test-*.ts --testTimeout=30000`: 26 files, 26 tests passed.

## Unverified deployment checks
- Live Telegram `refundStarPayment` responses and timeout behavior, production Manager browser sessions with real TOTP clocks and CSRF cookies, deployed Manager/private DRF routing, production PostgreSQL lock contention under concurrent refund/checkout/settlement load, and Specs 04–06 Order lifecycle decisions and scheduling have not been exercised; tests use PGlite as the real local PostgreSQL engine, controlled time, and stubbed Telegram boundaries with controlled outcomes.
