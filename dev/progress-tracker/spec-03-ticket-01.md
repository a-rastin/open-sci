---
name: progress-tracker-s-03-t-01
---

# Progress Tracker - Spec - 03 - Ticket - 01

**Status:** implementation complete; automated checks pass, live deployment checks pending.

## Implemented
- `POST /private/v1/wallet` is an authenticated private DRF route that validates the private chat actor/chat identity and an active Customer association, then reads spendable balance as `coalesce(sum(amount), 0)` over `wallet_grants`. The Telegram webhook backs `/wallet` and the Wallet menu action with the Persian read `کیف پول` and whole-Star balance, renders the Persian actions `افزایش موجودی` (`wallet:topup`, activated by Ticket 03) and `اعمال کد هدیه` (`wallet:gift_code`), and discards any live Order Draft before Wallet behavior runs.
- `POST /managers/gift-codes` is the named, permissioned Manager issuance action: it requires a signed-in Manager session with the `commerce` permission and CSRF, accepts only a positive whole-Star `amount` and optional parseable `expiresAt`, rejects extra fields and invalid input, and creates a random single-use code with an atomic `audit_entries` record whose reason includes only amount and expiry, never the raw code. Managers and Customers have no direct Wallet balance edit, transfer, or withdrawal action.
- `redeemGiftCodeInTransaction` is shared by the actor-bound `POST /private/v1/wallet` `redeem-gift-code` action and current-version intake Gift Code submissions (default path when no injected callback is provided). It locks the Gift Code and Customer rows, rejects missing, already redeemed, exact-expiry (`now >= expires_at`), and non-positive/non-integer codes with the same `gift_code_rejected` outcome, marks redemption only where `redeemed_at is null`, and appends one source-aware `wallet_grants` row with `source = 'gift_code'` in the same transaction.
- Wallet redemption requires `Idempotency-Key: <update_id>:redeem-gift-code` and hashes update ID, action, actor, chat, and code. Replays return the stored credited amount or stored rejection without granting again, and a key reused with a different payload returns 409 `conflict`. The webhook tracks a per-actor pending Gift Code prompt, keeps it recoverable after an invalid Persian rejection message, clears it and re-renders the updated Wallet after success, and ignores unsolicited or unauthorized redemption attempts without exposing Customer or redemption identifiers.
- Intake continues to pass actor association, draft ownership, current-step, version, and expiry checks before reaching the shared redemption helper; successful credit persists as unrestricted Wallet Credit after draft discard or expiry without changing either price alternative, the Quote, or installments, and an invalid code leaves intake recoverable.

## TDD coverage
- 6 Vitest tests in `tests/tdd/spec-03-ticket-01-test-01.ts` through `tests/tdd/spec-03-ticket-01-test-06.ts` cover: Persian Wallet read, whole-Star balance, actions, and draft discard for active verified Customers; permissioned single-use Gift Code issuance with redacted audit and denied balance mutation; actor-bound Wallet redemption with replay, another Customer, expired, and unknown-code rejection; concurrent redemption by two distinct Customers granting at most one source-aware grant; the Persian Wallet prime UI flow with invalid-code recovery, replay and unauthorized rejection, and updated balance; and intake redemption for persistent credit with unchanged pricing, replay, stale, wrong-field, and another-Customer rejection.

## Commit history
- 12 `s03-t01` code and test commits: red tests `5d1ad96`, `6238076`, `6d4f006`, `e60f821`, `bbad667`, `d2fcce4`; feature commits `79221f7`, `aba8447`, `12995aa`, `09f031b`, `0b2df52`, `280b2bc`; Gift Code issuance and Wallet redemption rationale recorded in `dev/why/gift-code.md` and `dev/why/index.md` (`946e278`).

## Verification
- `npx vitest run tests/tdd/spec-03-ticket-01-test-*.ts --testTimeout=30000`: 6 files, 6 tests passed.

## Unverified deployment checks
- Live Telegram Wallet rendering and Gift Code prompt flow (including in-memory pending prompt behavior across restarts), the live Manager dashboard/Unfold issuance action, production VPS/PostgreSQL deployment and concurrent load, and real Telegram callback/text delivery have not been exercised; tests use PGlite as the local PostgreSQL engine, controlled time, and a stubbed Telegram boundary.
