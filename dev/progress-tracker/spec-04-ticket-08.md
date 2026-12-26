---
name: progress-tracker-s-04-t-08
---

# Progress Tracker - Spec - 04 - Ticket - 08

**Status:** implementation complete; automated tests were run during implementation, not re-run in this documentation step; live deployment checks pending.

## Implemented
- Added `grantReferralReward` in `src/private-drf.ts`, called in the same transaction that records first successful delivery and opens the Free Revision window from both delivery completion and Manager resolution of an ambiguous delivery with matching Telegram evidence. It requires a frozen non-self referrer, two settled installments, and net positive customer funding: direct XTR from settled successful-payment evidence (falling back to settled `xtr` settlement attempts for `deposit:<draftId>` and `final_payment:<orderId>`) less confirmed refunds, plus consumed Wallet Top-Up credit less confirmed Wallet refund allocations. Wholly promotional, fully refunded, or unattributed purchases grant nothing; archive upload, pending work, payment settlement alone, failed sends, and unresolved ambiguous sends never reach the grant.
- Awards insert exactly 100 Stars as a `wallet_grants` row with source `referral_reward` and a `referral_rewards` row, guarded by an existing-Order reward check so concurrent or replayed evidence and later Revisions cannot grant twice, and later refunds do not claw back earned rewards. Referral statistics and Wallet reads expose recorded earnings to the referrer without invited Customer identities, and permissioned Manager Order detail returns deliverables, delivery attempts, and `referral_reward` details so archive upload, pending send, and successful delivery associated with an award are distinguishable.

## TDD coverage
- 8 Vitest tests in `tests/tdd/spec-04-ticket-08-test-01.ts` through `tests/tdd/spec-04-ticket-08-test-08.ts` cover: direct XTR-funded delivery granting exactly 100 Stars and exposing anonymized referral statistics; matching evidence resolving an ambiguous delivery into one award; Manager order records distinguishing archive upload, pending send, and successful delivery with award details; Wallet Top-Up and mixed funding awards plus refunds reducing funding to zero; wholly promotional funding and missing referrer granting nothing; partial pre-delivery refunds leaving customer funding positive while post-award refunds do not claw back; absence of rewards on archive upload, pending work, settled payments, failed sends, and unresolved ambiguous sends; and concurrent/replayed delivery evidence plus a Free Revision yielding a single 100-Star award.

## Commit history
- 12 `s04-t08` red/green commits: 8 red test commits `213e635`, `6db23e1`, `d94b1eb`, `8d5cc93`, `789f4da`, `bef1a33`, `18d1195`, and `a482ee3`; 4 feature commits `58fb5cb`, `e58f301`, `d949042`, and `34da38c`.

## Verification
- Not run in this documentation subagent step, per instruction; implementation commits were preceded by red/green test steps for each slice. No production source or test files were modified in this step.

## Unverified deployment checks
- Live Telegram delivery and Manager ambiguity-resolution flows against production webhook credentials, production database migration of the `referral_rewards` table, live Customer referral statistics and Wallet views, live Manager Order detail referral reward and delivery timeline rendering, and real concurrent delivery settlement contention have not been exercised outside tests. Tests use PGlite as the local PostgreSQL engine and stubbed Telegram boundaries with controlled time and outcomes; live deployment checks remain pending.
