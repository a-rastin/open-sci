---
name: progress-tracker-s-03-t-06
---

# Progress Tracker - Spec - 03 - Ticket - 06

**Status:** implementation complete; automated checks pass, live deployment checks pending.

## Implemented
- Added permissioned `GET`/`POST /managers/payment-reconciliation`. Both methods require a valid Manager session and the `commerce` permission; POST also requires a matching CSRF cookie/header. POST pages Telegram `getStarTransactions` in 100-entry pages until a short page and, for qualifying incoming transactions (user source, positive safe-integer amount, charge ID, payer ID, non-empty invoice payload), replays them as synthetic `successful_payment` events into the existing private payment ingestion handler with an in-process workload credential, stable `Idempotency-Key: 0:successful_payment`, and `reconciliation: true`. Telegram charge IDs remain the deduplication key, repeated scans and later webhooks do not apply settlement or compensation twice, and the scan never calls `refundStarPayment`.
- A verified charge matched at scan time but no longer eligible under the normal transition clock—including a stale non-Deposit attempt—is routed to `compensation_recorded` with a full-amount pending `refund_requests`/`refund_attempts` row to the original payer rather than backdated settlement; ordinary late-webhook handling outside the approval/grace windows still records `not_applicable`.
- Outgoing Star Transactions evidence (no `source`, user `receiver`, charge ID, positive safe-integer amount, payer ID) confirms exactly one matching in-review `refund_attempts` row and its in-review `refund_requests` row to `confirmed` with structured evidence, adding no new refund request or Wallet Credit and never resending. Amount mismatches persist a keyed `reconciliation_review_items` row (`refund_mismatch:<chargeId>`, `in_review`) with expected/actual evidence; unmatched or ambiguous refund attempts stay `in_review`, and a timeout or missing webhook alone never proves failure or success.
- Mismatched incoming charges persist structured matching evidence on `payment_events.evidence` as `review_recorded`. GET returns `reconciliation_review_read` with `charge_unconfirmed` active attempts, `payment_mismatch` events, `refund_mismatch` items, and `refund_ambiguous` in-review attempts, while raw identifiers stay out of Customer responses and routine logs. Telegram or database failures return `reconciliation_unavailable` (502/503). Added `payment_events.evidence jsonb` and `reconciliation_review_items`.

## TDD coverage
- 5 Vitest tests in `tests/tdd/spec-03-ticket-06-test-01.ts` through `tests/tdd/spec-03-ticket-06-test-05.ts` cover: manager reconciliation of a missed Top-Up Star charge through the same settlement and deduplication rules without exposing raw identifiers; lost refund evidence confirming the existing in-review refund without a second external refund or duplicate Wallet Credit and idempotent rescans; paging through the full Star Transactions window past the first page; a ledger-matched missed Top-Up charge stale at scan time rechecked with the transition clock and compensated once instead of backdated; and mismatched payment/refund evidence plus timeout without Telegram evidence surfacing in Manager review without automatic resend.

## Commit history
- 11 `s03-t06` commits: 5 red test commits `b1ebf78`, `39cf8a9`, `19ed572`, `43e263d`, and `e89cc19`; 5 feature commits `9da0ec0`, `6b64d0c`, `19e4620`, `10c676a`, and `153b214`; payment and refund reconciliation rationale recorded in `dev/why/paid-outcomes.md`, `dev/why/refunds.md`, and `dev/why/index.md` (`aa2d3d1`).

## Verification
- `npx vitest run tests/tdd/spec-03-ticket-06-test-*.ts --testTimeout=30000`: 5 files, 5 tests passed.
- `npx vitest run tests/tdd/spec-03-ticket-*.ts --testTimeout=30000`: 38 files, 38 tests passed across Spec 03.

## Unverified deployment checks
- Live Telegram `getStarTransactions` pagination and real transaction shapes for missed charges and refunds; production database lock contention and long transaction behavior during multi-page scans; real Manager review UI consumption of `review_items`; and periodic reconciliation scheduling, leases, and outage recovery deferred to Specification 06 have not been exercised; tests use PGlite as the real local PostgreSQL engine, controlled time, and stubbed Telegram/private DRF boundaries with controlled outcomes.
