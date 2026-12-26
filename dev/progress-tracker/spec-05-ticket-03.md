---
name: progress-tracker-s-05-t-03
---

# Progress Tracker - Spec - 05 - Ticket - 03

**Status:** implementation complete; automated tests were run during implementation, not re-run in this documentation step; live deployment checks pending.

## Implemented
- Extended workload-authenticated `POST /private/v1/revision-requests` with action `withdraw-revision-request` for the owning verified Customer in a private chat to close an open Revision Request as `withdrawn` before confirmation. Added permissioned Manager decline at `POST /managers/revision-requests/:id/decline`, requiring a live `fulfilment` session, CSRF token, expected `content_version`, and non-empty `reason`; the reason is stored on the request, the Manager decision writes a `revision_decline:<id>` audit entry, and Customer Order history and authorized Manager Order detail expose the closed outcome and reason. Both actions lock the request row, accept only `open` requests, and return 409 for confirmed, already closed, or stale-version requests.
- Closing a request leaves its `withdrawn` or `declined` row in place so the Free Revision reservation and open-request slot are released. A replacement request is assessed against the original delivery window using its own submission time, so a released reservation allows a free replacement before the cutoff but is paid at or after it.
- Closure invalidates any active `paid_revision:<revisionId>` settlement attempt and releases its active Wallet holds. A later verified charge for an invalidated attempt follows the existing shared compensation path against the owning Order without reopening the closed request.
- Added `prepareRevisionClosureRefund` and `completeXtrRefund` for settled Paid Revisions. Inside the closure transaction, it persists an Order-scoped refund restoring remaining Wallet Credit through append-only grants tagged with each original funding source and allocations in reverse-spend order (Top-Up before Gift Code and Referral Reward, newest first), and creates a `requested` refund request with a `pending` attempt carrying the Telegram charge ID and original payer for the full XTR portion; Wallet-only remaining amounts create a `confirmed` request with no attempt. The Telegram `refundStarPayment` call runs after commit and updates the stored attempt/request to `confirmed`, `failed`, or `in_review`, keeping refund status distinct from closure, Order state, and request `payment_status`. Settled payment events now record `attempt_id` evidence for lookup, and replaying closure returns 409 without creating a duplicate refund.

## TDD coverage
- 5 Vitest tests in `tests/tdd/spec-05-ticket-03-test-01.ts` through `tests/tdd/spec-05-ticket-03-test-05.ts` cover: Customer withdrawal closing an open request, releasing an unconsumed Free Revision for a replacement before the cutoff while rejecting free status at the cutoff and refusing closure after confirmation; authorized Manager Unfold decline with required reason, audit entry, Customer/Manager read visibility, and rejection of unauthorized managers or missing reasons; unpaid closure invalidating the active settlement attempt and releasing its Wallet hold while a late verified Stars charge is compensated without reopening; settled closure arranging a full source-preserving Wallet-plus-Stars refund with distinct refund status and replay safe against duplicate refunds; and closure racing Manager confirmation or settlement under local PostgreSQL (PGlite) locking yielding one consistent outcome without reopening, duplicate refunds, or unresolved funds.

## Commit history
- 10 `s05-t03` red/green commits: 5 red test commits `7c72a95`, `1b9843d`, `e57dfeb`, `502ae10`, and `efa11eb`; 4 feature commits `8af216d`, `7ae3583`, `53f1554`, and `47aed4b`; and 1 fix commit `fd47326`. Rationale recorded in `c960c2b`.

## Verification
- Not run in this documentation subagent step, per instruction; implementation commits were preceded by red/green test steps for each slice. No production source or test files were modified in this step.

## Unverified deployment checks
- Live Persian bot Customer withdrawal flow, live Unfold Manager decline form against session, CSRF, and `fulfilment` permission cookies, live Telegram `refundStarPayment` refunds including timeout/ambiguous handling, production database migration adding `revision_requests.reason`, and live concurrent closure versus confirmation/settlement contention have not been exercised outside tests. Tests use PGlite as the local PostgreSQL engine and stubbed Telegram boundaries with controlled time and outcomes; live deployment checks remain pending.
