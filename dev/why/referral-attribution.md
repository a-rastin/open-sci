# Referral attribution

## Invitation Link candidates defer until verified Customer association and latest valid wins

**Id:** 1a2b3600-34d5-4b1c-a532-0596473b2862
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-04.md; dev/tickets/spec-04/ticket-01.md; dev/glossary.md; src/private-drf.ts; src/telegram-webhook.ts; tests/tdd/spec-04-ticket-01-test-01.ts; tests/tdd/spec-04-ticket-01-test-02.ts; tests/tdd/spec-04-ticket-01-test-03.ts; tests/tdd/spec-04-ticket-01-test-05.ts; commits d0e7a9a, f0a9796, a589ff8, e1ab504, 2a3c58e, 6d21792, 4813749, 9a50187
**Revisit when:** attribution timing, transfer approval, or the Invitation Link payload format changes

A private-chat `/start` with payload `ref_<referrerTelegramId>` records the latest valid candidate keyed by the referred Telegram actor rather than a Customer. Malformed payloads, non-positive IDs, unverified or non-Customer referrers, and self-links pointing at the actor or the actor's own Customer are ignored without replacing a prior valid candidate; a later valid link replaces the candidate with its referrer. The candidate attaches to the resulting Customer only when an active association is created or verified, including after incumbent or Manager transfer approval, and only while the candidate is still unattached, so an already verified Customer keeps its attribution. Referral statistics show the referrer only the count of verified invited Customers, with no invitee identity, phone, or Telegram ID, and unearned reward counts remain zero until the reward ticket records them.

**Reason:** spec-04 and ticket-01 require invitation attribution to belong to the verified Customer through the active association, to apply a deferred candidate only after verified access, and to ignore invalid and self links without losing the latest valid candidate. Telegram delivers `/start` before contact verification has established Customer ownership, so keying the pending candidate by Telegram actor lets verification, including a deferred transfer approval, resolve which Customer the candidate belongs to, while keeping the latest valid candidate preserves what the actor most recently chose. Omitting invitee identities follows the ticket privacy requirement, and placeholder reward totals follow ticket-08 ownership of reward recording. Deferral, latest-valid replacement, invalid/self handling, and identity-free statistics are confirmed by the specification and ticket; the candidate table shape, attach-once guards, and ignored/stats-read outcomes are inferred from the implementation and tests.

**Rejected alternative (inferred):** discard Invitation Links from unverified actors because no Customer exists yet, let a malformed or self link erase a valid candidate, or keep only the first referrer. Discarding pre-verification links would lose attribution for the ordinary flow where `/start` precedes contact sharing; erasing on an invalid link would let a typo or self-link cancel a valid invitation; and first-referrer-wins contradicts the requirement that the latest valid link before Deposit confirmation determines attribution. Exposing invitee identities or presenting unearned rewards as earned was rejected to protect invitee privacy and to leave reward accounting to ticket 08.

## Order referrer is frozen only when a Deposit confirmation creates the Order

**Id:** ad08f5a9-e65a-47cb-ada1-2129f172aea1
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-04.md; dev/specs/spec-03.md; dev/tickets/spec-04/ticket-01.md; src/private-drf.ts; tests/tdd/spec-04-ticket-01-test-04.ts; tests/tdd/spec-04-ticket-01-test-05.ts; commits 37eb5ec, f1e893a, 4813749
**Revisit when:** Deposit confirmation stops creating Orders, referral rewards evaluate a different attribution point, or transfers can re-attribute existing Orders

Every path that confirms a Deposit and creates an Order—Wallet-only spending as well as XTR-invoiced or mixed settlement—resolves the payer Telegram actor's verified referral candidate for that Customer inside the confirmation transaction and stores the referrer Customer on the Order as `referrer_customer_id`. A later valid Invitation Link updates only the candidate used by future Orders and leaves existing Orders' referrer untouched. A stale Deposit charge after transfer, a compensated charge, or a replay of a confirmed charge creates no Order and therefore cannot create or change attribution.

**Reason:** spec-04 and ticket-01 require the latest valid Invitation Link recorded before Deposit confirmation to determine an Order's frozen referrer across all funding paths, require later links to affect future Orders only, and prevent stale or replayed payments from creating or changing an Order. Resolving the referrer in the same transaction that commits the Order keeps Order existence and attribution atomic: no Order exists before a settled Deposit, so stale or replayed settlement cannot write attribution, and storing the referrer on the Order prevents later link changes from retroactively rewriting which referrer a purchase belongs to. The freeze timing, all-funding-path coverage, and stale/replay exclusion are confirmed by the specification and ticket; resolving the candidate by payer Customer and storing it on the Order row are inferred from the implementation and tests.

**Rejected alternative (inferred):** resolve the referrer when a Referral Reward is evaluated at delivery, or keep only the candidate table and read the current candidate at reward time. Delaying resolution would let a later Invitation Link rewrite attribution between Deposit confirmation and delivery, which the ticket forbids, and reading the candidate later loses the frozen purchase attribution established by the payer's confirmation.

**Related:** [Referral Reward is awarded at first successful delivery from net customer funding](referral-rewards.md#referral-reward-is-awarded-at-first-successful-delivery-from-net-customer-funding)
