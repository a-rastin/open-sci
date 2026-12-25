---
name: progress-tracker-s-01-t-05
---

# Progress Tracker - Spec - 01 - Ticket - 05

**Status:** implementation complete; automated checks pass, live deployment checks pending.

## Implemented
- `createManagerDashboard` in `src/manager-dashboard.ts` signs in named Managers only with matching password and current TOTP, issues `manager_session` and `manager_csrf` cookies with `HttpOnly`, `Secure`, and `SameSite=Lax`, and rejects repeated failed sign-ins (10 per name) with 429.
- Sessions expire after 30 minutes idle (authenticated activity refreshes the idle window) or eight hours from sign-in, whichever comes first; `offboardManager` deactivates a named Manager and deletes all existing sessions, and offboarded accounts cannot sign in.
- Dashboard operations check permissions per operation: `/managers/prices` requires the `prices` permission plus CSRF header matching the dashboard-issued cookie for POST, and sensitive `/managers/customer-access-recovery` and `/managers/refund-decisions` require their operation permission, CSRF, and a fresh TOTP in the request.
- MFA recovery is operator-assisted via `recoverManagerMfa`; sign-in ignores public bypass flags and no public recovery route exists.
- File access only works through owning routes `/managers/orders/:orderId/files/:fileId` and `/managers/revision-requests/:revisionRequestId/files/:fileId`, requiring the `fulfilment` permission and a file whose owning id matches the route; no standalone Manager file route or public link is exposed.

## TDD coverage
- 10 Vitest tests in `tests/tdd/spec-01-ticket-05-test-01.ts` through `-10.ts` cover sign-in with password+TOTP and secure HTTP-only cookie, permission-checked price update with denied operation, CSRF rejection and acceptance, 30-minute idle expiry with activity refresh, 8-hour absolute expiry, offboarding with an already-issued session, sign-in rate limiting, operator-assisted MFA recovery, fresh MFA for sensitive decisions, and file access via owning Order or Revision Request.

## Commit history
- 20 `s01-t05` commits (10 red tests and 10 green feature commits) from `f82fce9` through `26c2840`.

## Verification
- `npx vitest run tests/tdd/spec-01-ticket-05-test-*.ts`: 10 files, 10 tests passed.
- `npm test`: 23 files, 23 tests passed.
- `npx tsc --noEmit`: fails on ticket-05 files only — `src/manager-dashboard.ts` and `tests/tdd/spec-01-ticket-05-test-08.ts` lack Node types (`node:crypto`, `Buffer`), and `src/manager-dashboard.ts` lines 208/249 report `session` possibly undefined.

## Unverified deployment checks
- Live HTTPS/Secure cookie issuance and browser cookie/CSRF behavior, real authenticator TOTP interoperability, deployed persistence of sessions and sign-in rate-limit state (currently in-memory in the handler), the operational operator-assisted MFA recovery procedure, and production access logging have not been exercised in a deployed environment.
