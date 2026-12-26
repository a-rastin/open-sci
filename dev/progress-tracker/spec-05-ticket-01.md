---
name: progress-tracker-s-05-t-01
---

# Progress Tracker - Spec - 05 - Ticket - 01

**Status:** implementation complete; automated tests were run during implementation, not re-run in this documentation step; live deployment checks pending.

## Implemented
- Added workload-authenticated `POST /private/v1/revision-requests` with action `submit-revision-request` to accept a non-empty text Revision Request only from the owning Customer after successful first delivery. The server records `submitted_at` and initial `content_version = 1`, exposes the request through Customer Order history and permissioned Manager Order detail reads scoped to the Customer and authorized Managers, and rejects pre-delivery or foreign-Order submissions.
- Assessment runs under an Order row lock using the frozen `free_revision_closes_at` (or the shared `addOneTehranMonth` rule with month-end clamping): an unused single Free Revision is reserved when submission falls in the interval from first delivery inclusive to one Tehran calendar month later exclusive. Otherwise the request is a Paid Revision that locks the effective service fee at submission: seeded 100 Stars for thesis proposal writing, research-project proposal writing, and proposal editing, and 350 Stars for thesis writing, thesis editing, and article writing; later price changes do not affect the request. PostgreSQL partial unique indexes enforce at most one open request per Order and one non-declined/withdrawn Free Revision; the Free Revision is consumed only at confirmation.
- Added permissioned Manager endpoints `POST /managers/revision-requests/:id/review` and `POST /managers/revision-requests/:id/confirm` with live session, CSRF, `fulfilment` permission, expected `content_version`, row locks, and redacted audit entries. Review records `reviewed_content_version` for the current content; confirmation requires current-version review and, for Paid Revisions, successful settlement, then locks content as `confirmed`, sets `confirmed_at`, and sets `due_at` to confirmation plus 96 hours while a timely submission remains free even if confirmation occurs after the cutoff.
- Extended checkout to accept `revision_request_id` for reviewed, unpaid Paid Revisions with a separate `paid_revision:<revisionId>` settlement subject. Checkout proposes and rechecks the Spec 03 split using Telegram Stars only or maximum available Wallet Credit plus Stars for the remainder, settles Wallet-only revisions locally, records Wallet spends against the Order, sets `payment_status = 'settled'` on both Wallet-only and verified XTR settlement, associates payment-event evidence with the Order, and makes settlement replays idempotent so a revision cannot settle twice.

## TDD coverage
- 7 Vitest tests in `tests/tdd/spec-05-ticket-01-test-01.ts` through `tests/tdd/spec-05-ticket-01-test-07.ts` cover: delivered-Order text submission and scoped Customer/Manager reads; free eligibility within the month-end-clamped cutoff versus Paid Revision at the exact cutoff with fee shown and locked; single open request under competing submissions without consuming the Free Revision; review-gated Paid Revision settlement via separate charge subject with Stars, Wallet-only, and mixed funding plus replay safety; confirmation guards, late confirmation of a timely Free Revision, and 96-hour deadline surfaced on reads; Free Revision consumption only at confirmation with PostgreSQL rejection of a second consumed Free Revision; and the seeded 100/350-Star fee table with fee locking across later Base Price changes.

## Commit history
- 13 `s05-t01` red/green commits: 7 red test commits `7dd3fda`, `bf2aa90`, `f7ef3dd`, `f33ed34`, `91a6c10`, `bd59e0f`, and `b68e198`; 6 feature commits `8a1319a`, `7064d81`, `ebfb583`, `f2723d3`, `58e1a4d`, and `39c3c77`.

## Verification
- Not run in this documentation subagent step, per instruction; implementation commits were preceded by red/green test steps for each slice. No production source or test files were modified in this step.

## Unverified deployment checks
- Live Manager revision review/confirmation forms against session, CSRF, and `fulfilment` permission cookies, live Telegram Stars invoice/payment flows for Paid Revision subjects, production database migration of the `revision_requests` table and partial unique indexes, real Customer Order history and Manager Order detail rendering of revision status/deadline, and live concurrent submission contention have not been exercised outside tests. Tests use PGlite as the local PostgreSQL engine and stubbed Telegram boundaries with controlled time and outcomes; live deployment checks remain pending.
