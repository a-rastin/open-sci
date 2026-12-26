---
name: progress-tracker-s-01-t-06
---

# Progress Tracker - Spec - 01 - Ticket - 06

**Status:** implementation complete; automated checks pass, live deployment checks pending.

## Implemented
- `createManagerDashboard` in `src/manager-dashboard.ts` handles `POST /managers/customer-access-recovery` for authorized Managers after session, CSRF, `customer-access-recovery` permission, and fresh TOTP checks; missing/wrong MFA or permission returns 403, and missing or blank independent Support corroboration returns 422 without changing either association.
- Recovery approves the exact pending association (Customer, pending token, and expected version) through the same atomic transfer transition as incumbent approval: pending status and 15-minute expiry guards return 404, stale version or target linked to another Customer returns 409, concurrent approvals commit one transfer and return [204, 409], the incumbent association and sibling pending tokens are retired, unpaid commerce attempts become `ineligible` while preserving payer/destination evidence, and the new account gains active Customer access while the old account requires verification.
- Successful recovery appends one redacted `audit_entries` row with Manager, role `manager`, Customer target, time, and reason only; corroboration text, phone numbers, workload credentials, and Customer data are absent from audit rows, responses, and routine logs, and no automated Support inbox is introduced.

## TDD coverage
- 2 Vitest tests in `tests/tdd/spec-01-ticket-06-test-01.ts` and `-02.ts` cover: recovery with permission denial, absent/wrong fresh TOTP, missing/blank corroboration, stale version, wrong association, concurrent approval race, old/new Telegram access, unpaid attempt invalidation with preserved payer/destination, replay conflict, and one redacted audit entry; plus expired pending transfer refusal and changed-association recovery rejection after an incumbent approval retires the old pending token.

## Commit history
- 4 `s01-t06` commits (2 red test commits and 2 green feature/fix commits) from `e6c0717` through `943f25e`; rationale recorded in `dev/why/manager-recovery.md` (`0425a45`).

## Verification
- `npx vitest run tests/tdd/spec-01-ticket-06-test-*.ts`: 2 files, 2 tests passed.
- `npm test`: 52 files, 51 passed and 1 failed at check time — `spec-01-ticket-02-test-09` failed with PGlite `INITDB failed to initialize: ... Hangup` under parallel workers; rerunning that file alone passed (1 file, 1 test). Unrelated to ticket-06.
- `npx tsc --noEmit`: fails only on missing Node types (`node:crypto`/`Buffer` in `src/manager-dashboard.ts`, `src/private-drf.ts`, and ticket-05/06 tests) and `session` possibly-undefined errors in `src/manager-dashboard.ts` (lines 225, 266, 389); no other ticket-06 errors.

## Unverified deployment checks
- A live Django/Unfold admin action, real Manager browser session/CSRF/TOTP behavior, production PostgreSQL transaction and concurrent recovery behavior, human Support corroboration procedure, audit-table retention, and deployed log hygiene have not been exercised against live infrastructure; the recovery operation is implemented only through the TypeScript Manager dashboard route and tests use PGlite as the real local PostgreSQL engine.
