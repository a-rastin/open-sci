---
name: progress-tracker-s-01-t-04
---

# Progress Tracker - Spec - 01 - Ticket - 04

**Status:** implementation complete; ticket-04 automated checks pass, five ticket-02 conflict tests fail against the new transfer semantics, live deployment checks pending.

## Implemented
- `createPrivateDrfHandler` in `src/private-drf.ts` opens a pending transfer with a 15-minute opaque approval token when an unlinked account verifies a phone already owned by a Customer, without disclosing incumbent existence or Customer data and while the incumbent keeps active access. Replaying the same verify-contact idempotency key returns the same token without opening another transfer.
- `POST /private/v1/customer-identity/approve-transfer` accepts only the incumbent's linked private chat and the exact pending association, and atomically revalidates expiry (usable just before 15 minutes, rejected exactly at the boundary), rejects a target account already linked to another Customer, revokes the incumbent association, activates the new one, invalidates sibling pending tokens, marks the token used, and replays the recorded `transfer_approved` outcome for identical idempotent requests; concurrent approvals commit at most one transfer. A revoked account can then verify a different phone as a new Customer.
- Approval marks unpaid commerce attempts for the revoked association `ineligible` while preserving their recorded `payer_telegram_id` and `destination_chat_id`; later attempts open only for the new active association with fresh evidence. Old actor authorization and stale callbacks cannot authorize shop actions after commit. `createTelegramWebhookHandler` in `src/telegram-webhook.ts` sends the same Persian verification success text for a pending transfer as for fresh verification, and new private actions `open-commerce-attempt`/`read-commerce-attempt` bind commerce attempts to the active access contract without implementing settlement.

## TDD coverage
- 9 Vitest tests in `tests/tdd/spec-01-ticket-04-test-01.ts` through `-09.ts` cover: pending transfer on a matching phone without disclosing the incumbent while the incumbent retains access; incumbent-only approval from the linked private chat with activation and revocation; replay of verification returning the same opaque token without a second transfer; sibling pending tokens invalidated by approval; stale pending transfer rejected for an account already linked to another Customer; revoked account verifying a different phone as a new Customer; indistinguishable response text between pending transfer and unlinked phone; approval invalidating callbacks and unpaid attempts while preserving in-flight payer/destination evidence and binding new attempts to new access; and concurrent approval atomicity plus just-before/exactly-at 15-minute expiry.

## Commit history
- 17 `s01-t04` commits (red tests and green feature/fix/test-refinement commits) from `1df8a21` through `eb8fba6`; rationale recorded in `dev/why/transfer-access.md` and `dev/why/customer-identity.md` (`64b3924`).

## Verification
- `npx vitest run tests/tdd/spec-01-ticket-04-test-*.ts`: 9 files, 9 tests passed.
- `npm test`: 47 files, 42 passed and 5 failed at check time; failures are ticket-02 tests (`spec-01-ticket-02-test-03`, `-04`, `-05`, `-06`, `-09`) that still expect 409 `conflict` when a competing account verifies an owned phone, whereas ticket-04 now returns 202 `transfer_pending`.
- `npx tsc --noEmit`: fails only on existing missing Node types (`node:crypto`, `Buffer` in `src/manager-dashboard.ts`, `src/private-drf.ts`, `tests/tdd/spec-01-ticket-05-test-08.ts`) and `session` possibly-undefined errors in `src/manager-dashboard.ts`; no ticket-04 errors.

## Unverified deployment checks
- Live Telegram contact updates and incumbent approval interaction in a Telegram client (approval is currently exposed only on the private DRF endpoint; the webhook has no approval command or callback), real PostgreSQL concurrency and transaction behavior, production workload credential handling and approval-token delivery, and deployed settlement/callback integration (settlement is intentionally out of scope for this ticket) have not been exercised against live infrastructure.
