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
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-02/ticket-08.md; src/private-drf.ts; tests/tdd/spec-02-ticket-08-test-02.ts; commits 67f093b, 939f4bd
**Revisit when:** Specification 03 lands the real redemption service, the handoff signature or transaction boundary changes, or rejected attempts no longer need durable replay protection

Private DRF accepts an optional `redeemGiftCode({ actorTelegramId, code })` callback and treats a missing callback as `{ outcome: "rejected" }` rather than accepting the code. The callback is invoked only inside the answer transaction after active association, draft ownership, expiry, version, current-step, and non-empty-answer checks, so unverified actors, wrong fields, stale versions, and exact-expiry submissions never initiate redemption. A successful `{ outcome: "redeemed", creditedStars }` clears the stored answer and advances the draft; a rejected outcome persists `422 gift_code_rejected` on the idempotency key with the Customer and draft IDs instead of releasing the key as ordinary `invalid_answer` does, so replaying the same request returns the durable failure without invoking the handoff again. Replaying a successful request returns the stored accepted outcome without a second redemption.

**Reason:** ticket-08 requires the handoff to the actor-bound redemption interface owned by Specification 03, controlled test outcomes until it lands, and no code issuance, ledger, or settlement in intake; the injected callback keeps wallet behavior out of this slice, and rejecting by default avoids claiming credit that was never recorded. Durable rejection replay directly serves the requirement that repeated or stale submissions must not initiate another redemption: normal invalid answers release their idempotency key on failure, which would let a repeated Gift Code attempt call the redemption handoff again. Passing the acting Telegram ID binds the handoff to the Customer rather than the chat. The required actor-bound current-step gate and no-duplicate-redemption rule are confirmed by the ticket; the callback option, fail-closed default, and persisted rejection record are inferred from the implementation and tests.

**Rejected alternative (inferred):** implement redemption or the Wallet ledger inside intake, default to accepting when no callback is configured, or release the idempotency key on rejection. Inline redemption would preempt Specification 03 and violate ticket scope, default acceptance would grant unverified credit, and releasing the key on rejection would let an exact replay invoke the redemption handoff a second time.
