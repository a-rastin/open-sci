# Gift code

## Gift Code is an optional pre-pricing step that never changes intake pricing

**Id:** b1fc0b2f-a312-43db-8312-c3bc885c1998
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/ADR/ADR-002.md; dev/specs/spec-02.md; dev/specs/spec-03.md; dev/tickets/spec-02/ticket-08.md; src/private-drf.ts; src/telegram-webhook.ts; tests/tdd/spec-02-ticket-08-test-01.ts; tests/tdd/spec-02-ticket-08-test-02.ts; commits daa4695, 0ab7c85, 67f093b, 939f4bd
**Revisit when:** Gift Code placement changes across services, Wallet Credit becomes tied to a draft or Quote, or another intake service gains the step

The five flows `thesis-proposal-writing`, `research-project-proposal-writing`, `proposal-editing`, `thesis-editing`, and `article-writing` place an optional `gift_code` step between `extra_details` and `price_offer`; `thesis-writing` goes directly from its findings source to `price_offer` without it. The webhook renders a Persian prompt with an explicit skip button, and private DRF accepts an explicit skip as storing `null` and advancing to the Price Offer. A submitted non-skip code must be redeemed before the draft advances; the stored answer is `null` rather than the code, no Wallet Credit is written into the draft answers, and the Standard/Rush Price Offer and Quote split are unchanged. A rejected code returns 422 `gift_code_rejected` and leaves the draft at `gift_code` with the same version, answers, and empty offer so the Customer can retry or skip.

**Reason:** ADR-002 defines a Gift Code Redemption as unrestricted Wallet Credit rather than a repricing or draft-bound reservation, so intake must neither adjust the Base Price, either alternative, nor the Quote; successful credit also survives draft discard or expiry. Leaving a rejected submission at the current step preserves the Customer's recovery point without exposing a repriced or partially advanced draft, and clearing the stored answer keeps the redeemed code and credit out of Order Draft state. Prompt placement, the explicit skip, the five-service scope, and the `thesis-writing` exclusion are confirmed by the ticket and specification; clearing the stored answer and preserving the draft version on rejection are inferred from the implementation and tests. Why `thesis-writing` specifically lacks the step is not recorded beyond the ticket's explicit exclusion.

**Rejected alternative (inferred):** apply the code as a Base Price or Price Offer reduction, record credited funds on the draft, or advance the draft on rejection. ADR-002 rejects draft-bound credit and repricing because credit must remain usable the same way wherever it is redeemed, and advancing on rejection would consume the step and let a failed submission change the presented offer.

## Gift Code redemption uses an injected fail-closed handoff with durable rejection replay

**Id:** 54088669-882f-4453-99b9-4ae3adcb19cb
**Type:** decision
**Status:** superseded
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-02/ticket-08.md; src/private-drf.ts; tests/tdd/spec-02-ticket-08-test-02.ts; commits 67f093b, 939f4bd
**Revisit when:** the handoff signature or transaction boundary changes, or rejected attempts no longer need durable replay protection

Private DRF accepts an optional `redeemGiftCode({ actorTelegramId, code })` callback and treats a missing callback as `{ outcome: "rejected" }` rather than accepting the code. The callback is invoked only inside the answer transaction after active association, draft ownership, expiry, version, current-step, and non-empty-answer checks, so unverified actors, wrong fields, stale versions, and exact-expiry submissions never initiate redemption. A successful `{ outcome: "redeemed", creditedStars }` clears the stored answer and advances the draft; a rejected outcome persists `422 gift_code_rejected` on the idempotency key with the Customer and draft IDs instead of releasing the key as ordinary `invalid_answer` does, so replaying the same request returns the durable failure without invoking the handoff again. Replaying a successful request returns the stored accepted outcome without a second redemption.

**Reason:** ticket-08 requires the handoff to the actor-bound redemption interface owned by Specification 03, controlled test outcomes until it lands, and no code issuance, ledger, or settlement in intake; the injected callback keeps wallet behavior out of this slice, and rejecting by default avoids claiming credit that was never recorded. Durable rejection replay directly serves the requirement that repeated or stale submissions must not initiate another redemption: normal invalid answers release their idempotency key on failure, which would let a repeated Gift Code attempt call the redemption handoff again. Passing the acting Telegram ID binds the handoff to the Customer rather than the chat. The required actor-bound current-step gate and no-duplicate-redemption rule are confirmed by the ticket; the callback option, fail-closed default, and persisted rejection record are inferred from the implementation and tests.

**Rejected alternative (inferred):** implement redemption or the Wallet ledger inside intake, default to accepting when no callback is configured, or release the idempotency key on rejection. Inline redemption would preempt Specification 03 and violate ticket scope, default acceptance would grant unverified credit, and releasing the key on rejection would let an exact replay invoke the redemption handoff a second time.

**Superseded by:** the real Wallet redemption path in [Gift Code redemption locks the code and Wallet in one shared transaction](#gift-code-redemption-locks-the-code-and-wallet-in-one-shared-transaction) and [Wallet Gift Code redemption persists idempotent replay outcomes](#wallet-gift-code-redemption-persists-idempotent-replay-outcomes). When no `redeemGiftCode` callback is injected, private DRF now performs the in-transaction redemption instead of rejecting by default; the callback option and durable intake rejection replay remain active.

## Gift Code issuance is issuance-only with a redacted atomic audit

**Id:** ad8cc2a1-e1a6-4938-a4de-3db5b04051e9
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-01.md; src/manager-dashboard.ts; tests/tdd/spec-03-ticket-01-test-02.ts; commits 6238076, aba8447
**Revisit when:** Manager permissions or audit redaction rules change, or another path can mutate Wallet Credit

`POST /managers/gift-codes` is the only Manager Gift Code action. It requires a signed-in Manager with the `commerce` permission and CSRF, accepts only `amount` and optional `expiresAt`, and rejects extra form fields or non-positive, fractional, malformed, or empty amounts or invalid expiry with 422 without issuing a code or writing audit history. An issued code is 16 random bytes encoded as base64url. The `gift_codes` row and an `audit_entries` row are inserted in one transaction; the audit entry records the Manager, role, `gift_code` target, time, and a reason containing only the amount and expiry, never the raw code. The dashboard exposes no balance-edit, transfer, or withdrawal action, and extra fields attempting those operations are rejected with Customer Wallet balances unchanged.

**Reason:** ticket-01 requires a named permissioned action that issues a single-use code without letting Managers edit Wallet balances directly, and requires a redacted audit entry. The strict field allowlist keeps the endpoint issuance-only so extra target or Customer fields cannot become a hidden balance mutation, and the transactional insert keeps issuance and its audit record together. Omitting the raw code from audit preserves an issuance trail without recording the redeemable secret; the code format and exact audit fields are inferred from the implementation and tests, while the named action, permission gate, whole-Star amounts, optional expiry, redaction, and no-direct-edit rules are confirmed by the ticket.

**Rejected alternative (inferred):** add a general Dashboard balance adjustment or include the issued code in the audit reason. Ticket-01 forbids direct balance edits, transfers, and withdrawals, and an audit containing raw codes would expose redeemable secrets.

## Gift Code redemption locks the code and Wallet in one shared transaction

**Id:** fae52821-2d73-4080-a3ef-c0d2d371b072
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/ADR/ADR-002.md; dev/specs/spec-03.md; dev/tickets/spec-03/ticket-01.md; src/private-drf.ts; src/telegram-webhook.ts; tests/tdd/spec-03-ticket-01-test-03.ts; tests/tdd/spec-03-ticket-01-test-04.ts; tests/tdd/spec-03-ticket-01-test-05.ts; tests/tdd/spec-03-ticket-01-test-06.ts; commits 6d4f006, 12995aa, bbad667, 0b2df52, d2fcce4, 280b2bc
**Revisit when:** Wallet gains spends, holds, or refunds beyond grants, redemption moves out of PostgreSQL, or intake stops sharing the private DRF transaction

The actor-bound `redeem-gift-code` action on `POST /private/v1/wallet` and the default intake Gift Code path both call the same `redeemGiftCodeInTransaction` helper inside their database transaction. It locks the `gift_codes` row with `for update`, rejects missing, already redeemed, expired at `now >= expires_at`, or non-positive and non-integer codes as the same `gift_code_rejected` outcome, locks the Customer row, marks the code redeemed only where `redeemed_at is null`, and inserts one `wallet_grants` row with `source = 'gift_code'` and a fresh UUID. Spendable balance is `coalesce(sum(amount), 0)` over `wallet_grants`; redemption never changes the draft, Price Offer, Quote, or installments. Wallet success clears the pending prompt and re-renders the Wallet with the new balance and actions, while rejection shows a Persian invalid-code message and leaves the prompt ready for retry. Intake still checks actor association, draft ownership, current step, version, and expiry before reaching the helper.

**Reason:** spec-03 and ticket-01 require one actor-bound redemption action for Wallet and intake, with the code and Wallet locked and the redemption plus append-only source-aware grant committed together so concurrent distinct Customers can credit at most one and expired or redeemed codes grant nothing. Reusing one helper keeps the two entry points on identical locks, checks, and grant shape, and deriving spendable balance from `wallet_grants` preserves funding source and unrestricted credit per ADR-002. A single `gift_code_rejected` outcome avoids disclosing whether a code exists, was redeemed, or expired. The row locks, grant-table shape, uniform rejection, and shared helper are inferred from the implementation and tests; the single-redemption, exact-expiry, same-action, and atomic source-aware grant requirements are confirmed by spec-03, ticket-01, and ADR-002.

**Rejected alternative (inferred):** implement separate redemption paths for Wallet and intake, or check the code and credit the Wallet without row locks. Separate paths risk drifting apart between the two entry points the ticket requires to share one action, and an unlocked check-then-write allows two concurrent Customers to redeem the same code.

## Wallet Gift Code redemption persists idempotent replay outcomes

**Id:** 1de2ecbb-0706-49ff-8458-2279c6a5605d
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/tickets/spec-03/ticket-01.md; src/private-drf.ts; src/telegram-webhook.ts; tests/tdd/spec-03-ticket-01-test-04.ts; tests/tdd/spec-03-ticket-01-test-05.ts; commits e60f821, 09f031b, bbad667, 0b2df52
**Revisit when:** the bot stops scoping Wallet redemption to Telegram update IDs, Wallet sends other idempotency keys, or replay storage moves

Wallet redemption requires `Idempotency-Key: <update_id>:redeem-gift-code` and hashes the update ID, action, actor Telegram ID, chat ID and type, and code. The transaction reserves the key with `on conflict do nothing`; an exact replay returns the stored `gift_code_redeemed` outcome with the original credited amount or the stored `gift_code_rejected` without touching the code or Wallet again, while reusing the key with a different hash returns 409 `conflict`. Both successes and rejections are persisted on the idempotency row. The webhook remembers a pending Gift Code prompt in an in-memory per-actor set, rechecks membership and active association before setting it, ignores unsolicited text without it, and submits each awaited text message with its update-scoped key; the prompt stays set after rejection for retry and clears after success.

**Reason:** ticket-01 requires replay not to grant again and repeated submissions not to initiate another redemption. Telegram can redeliver the same update after a successful redemption; persisting the outcome lets that replay return the original success instead of re-executing the redemption and turning the now-redeemed code into a rejection, and storing rejections prevents repeated invalid attempts from re-entering the transaction. Hashing the request prevents a reused key from returning another payload's outcome or acting on a changed code or actor. The ticket confirms replay safety; the composite key, request hash, persisted rejection and success, and in-memory pending prompt are inferred from the implementation and tests.

**Rejected alternative (inferred):** execute every redemption request and rely only on the code's single-use flag, or store only successful outcomes. Re-executing on replay turns a legitimate redelivery of a successful update into a rejection and runs redemption again; storing only successes would let repeated invalid submissions re-enter the transaction instead of replaying the durable failure.
