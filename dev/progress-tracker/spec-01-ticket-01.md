---
name: progress-tracker-s-01-t-01
---

# Progress Tracker - Spec - 01 - Ticket - 01

**Status:** implementation complete; automated checks pass, live deployment checks pending.

## Implemented
- `createTelegramWebhookHandler` in `src/telegram-webhook.ts` rejects missing or mismatched Telegram webhook secrets with 401 before parsing or acting on updates.
- Private `/support`, `/paysupport`, and the Support menu callback reply only with the Persian Support contact, without membership checks and without exposing Customer or payment data.
- Other private commands check `getChatMember` against the public channel, fail closed with Persian join instructions on nonmember, lookup error, 15s timeout, or malformed result, and show the six-item two-column Persian shop menu on `/start` (including invitation-link payloads) and `/purchase` only to verified members. Membership is rechecked for every command; `restricted` with `is_member: true` counts as a member.

## TDD coverage
- 13 Vitest tests in `tests/tdd/spec-01-ticket-01-test-01.ts` through `-13.ts` cover wrong/missing secret rejection, verified member menu, nonmember join prompt, Support commands and callback without membership, lookup error, timeout, invitation-link payload, restricted active member, leave-and-rejoin recheck, and malformed membership response.

## Commit history
- 26 `s01-t01` commits (13 red tests and 13 green feature/fix commits) from `87e86d3` through `bbc1e35`; restricted-member rationale recorded in `dev/why/channel-membership.md` (`1e8382a`).

## Verification
- `npx vitest run tests/tdd/spec-01-ticket-01-test-*.ts`: 13 files, 13 tests passed.
- `npm test`: 22 files, 22 tests passed at check time; the concurrent ticket-05 worker's untracked `tests/tdd/spec-01-ticket-05-test-10.ts` appeared afterward and is unrelated.
- `npx tsc --noEmit`: fails only on unrelated concurrent ticket-05 files (`src/manager-dashboard.ts`, `tests/tdd/spec-01-ticket-05-test-08.ts`, `-10.ts`: missing Node types/`Buffer`, `ManagerDashboardOptions.files`); no ticket-01 errors.

## Unverified deployment checks
- Live Telegram webhook secret header handling, real `getChatMember` against the configured public channel with bot administrator access, deployed timeout/network behavior, leave-and-rejoin, Persian menu rendering in a Telegram client, and production logs (secret/raw updates absent) have not been exercised against real Telegram infrastructure.
