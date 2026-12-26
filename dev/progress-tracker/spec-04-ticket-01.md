---
name: progress-tracker-s-04-t-01
---

# Progress Tracker - Spec - 04 - Ticket - 01

**Status:** implementation complete; automated tests were run during implementation, not re-run in this documentation step; live deployment checks pending.

## Implemented
- Added workload-authenticated `POST /private/v1/referrals` supporting `read-referral-stats` and `capture-referral` in a private chat whose chat ID matches a safe-integer actor Telegram ID. Stats reads require an active `customer_associations` row and return the referrer's count of verified invited Customers with zero qualifying-purchase and earned-Star placeholders until ticket 08 records rewards, exposing no invitee identities. Capture stores the latest valid candidate keyed by referred Telegram actor in `referrals`, ignoring malformed or non-positive referrer IDs, unverified referrers, and self-links pointing at the actor or their own Customer without replacing a prior valid candidate; candidates stay unattached until the actor has an active association and are attached once on verification or transfer approval while leaving an already attached Customer unchanged.
- `کد دعوت` now renders the required invitation message, the authorized Customer's referral statistics, and their dedicated `https://t.me/open_science_bot?start=ref_<actorId>` Invitation Link, falling back to the link without statistics when the private DRF read fails. Private-chat `/start ref_<id>` captures valid non-self invitation payloads before menu routing, while invalid, non-positive, and self links are skipped without overwriting an existing candidate, and successive valid links keep the latest one.
- Every Deposit confirmation that creates an Order — Wallet-only, XTR-invoiced, and mixed settlement — resolves the payer's verified candidate for that Customer inside the confirmation transaction and freezes the referrer Customer on `orders.referrer_customer_id` (with schema addition for existing databases). Later Invitation Links affect future Orders only, and stale, compensated, or replayed payments cannot create an Order or change frozen attribution.

## TDD coverage
- 5 Vitest tests in `tests/tdd/spec-04-ticket-01-test-01.ts` through `tests/tdd/spec-04-ticket-01-test-05.ts` cover: the authorized Customer's invitation menu with required message, identity-free statistics, and dedicated Invitation Link plus unverified-actor verification prompt; deferred attribution from an unverified `/start` until contact verification; ignoring invalid and self links without replacing a prior valid candidate while keeping latest valid links; Wallet-only Deposit confirmation freezing the latest candidate on the Order with later links affecting only future Orders; and stale post-transfer Deposit confirmation creating no Order, verification applying a deferred candidate to the new active association, and replaying a confirmed XTR Deposit leaving frozen attribution unchanged.

## Commit history
- 10 `s04-t01` commits: 5 red test commits `d0e7a9a`, `a589ff8`, `2a3c58e`, `37eb5ec`, and `4813749`; 5 feature commits `f0a9796`, `e1ab504`, `6d21792`, `f1e893a`, and `9a50187`; referral attribution rationale recorded in `dev/why/referral-attribution.md` and `dev/why/index.md` (`9111423`).

## Verification
- Not run in this documentation subagent step, per instruction; implementation commits were preceded by red/green test steps for each slice.

## Unverified deployment checks
- Live Telegram deep-link `/start` payload delivery and Persian menu rendering, production private-DRF networking and failure behavior, and real transfer-approval flows for deferred candidates have not been exercised outside tests; tests use PGlite as the local PostgreSQL engine and stubbed Telegram/private DRF boundaries with controlled outcomes.
