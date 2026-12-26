# Paid outcomes

## Pre-checkout is a dedicated fail-closed synchronous path

**Id:** ac9898be-a568-43c7-bce5-57e1765cb5eb
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-01.md; dev/tickets/spec-01/ticket-07.md; src/telegram-webhook.ts; src/private-drf.ts; tests/tdd/spec-01-ticket-07-test-02.ts; commits dd9303f, d99fbe8
**Revisit when:** Telegram's checkout response budget or membership-check architecture changes

Telegram `pre_checkout_query` updates are handled on their own synchronous branch instead of the interactive membership gate. The bot checks public-channel membership with a 4-second timeout, calls private DRF `pre-checkout-eligibility` with a 4-second timeout, accepts only XTR payments with a positive safe-integer amount and non-empty invoice payload, and answers `ok:false` on any validation, membership, eligibility, timeout, or dependency failure. No attempt ID, phone number, credential, or reason is included in the answer or response.

**Reason:** Telegram requires an `answerPreCheckoutQuery` within ten seconds; the interactive gate's 15-second membership timeout can outlast that budget, and an unanswered or late query is unsafe. Failing closed prevents payment approval when membership or the payer association cannot be verified. The ticket and spec confirm the distinct path and ten-second budget; the 4-second membership and DRF timeouts and accepted payment shape are inferred from the implementation and test.

**Rejected alternative:** reuse the interactive membership check and authorize gate with their defaults. Rejected because their timeout is longer than the checkout budget and interactive Customer-specific gating does not check that the invoice attempt is an unpaid attempt of the active payer.

## Pre-checkout eligibility binds the attempt to the active payer association

**Id:** 77ec8603-a72b-460a-b311-7b0e155dec8d
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** dev/specs/spec-01.md; dev/tickets/spec-01/ticket-07.md; src/private-drf.ts; tests/tdd/spec-01-ticket-07-test-02.ts; commit dd9303f
**Revisit when:** attempt lifecycle or pre-checkout validation rules change

When the bot asks private DRF whether a checkout is eligible, DRF returns `eligible` only if the invoice payload names an unpaid commerce attempt whose recorded payer equals the Telegram actor and that actor still has an active association to the attempt's Customer. Otherwise it returns `ineligible`; stale payer associations and attempts opened by a revoked payer are both rejected, including when another active account presents the old attempt ID.

**Reason:** membership alone does not prove the payer is entitled to this attempt. A transfer revokes the old association and marks its unpaid attempts ineligible, so checking the attempt's payer against the current active association stops a revoked or different account from completing checkout with someone else's attempt.

**Rejected alternative (inferred):** authorize pre-checkout only by channel membership or by the caller-supplied attempt ID. Rejected because a stale payer or an active account reusing another payer's attempt would pass.

## Payment and refund events bypass membership and current-association gates

**Id:** a57c947d-266e-4908-b151-a6594893b710
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** dev/specs/spec-01.md; dev/tickets/spec-01/ticket-07.md; src/telegram-webhook.ts; tests/tdd/spec-01-ticket-07-test-01.ts; commit e2b34d0
**Revisit when:** payment ingestion acknowledgement or reconciliation is implemented, or channel entitlement is redefined

Once the webhook secret authenticates an update, private-chat `successful_payment` and `refunded_payment` messages are forwarded to the private payments ingestion seam with the workload credential and `${update_id}:${kind}` idempotency key, and the webhook returns 200 without consulting channel membership or the actor's current association. This holds after the Customer leaves the channel or transfers access and the paying Telegram account is revoked.

**Reason:** a charge already happened; membership departure and access transfer must not prevent the shop from accounting for the payment or refund. The ticket explicitly requires unconditional ingestion of authenticated successful-payment and refund events while interactive access remains gated, and later specs own durable ingestion and reconciliation.

**Rejected alternative:** apply the interactive membership/association gate or route payment events through the bot's Customer destination. Rejected because it would drop charge and refund records exactly when the Customer left the channel or transferred accounts.

## Native payment ingestion is acknowledged only after durable settlement or outcome

**Id:** a1f3c9c0-473f-496e-8d43-a1c5e49cb508
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-02.md; src/telegram-webhook.ts; src/private-drf.ts; tests/tdd/spec-03-ticket-02-test-04.ts; commit 7b5acf4
**Revisit when:** Telegram delivery retry handling or the reconciliation owner changes

The webhook awaits the private DRF payment-event ingestion call and returns 200 only after DRF returns a successful outcome. If the ingestion call rejects, fails with a non-success response, or DRF cannot durably record the event, the webhook answers 503 so Telegram retries the update; DRF likewise maps PostgreSQL failure during ingestion to 503 `dependency_unavailable`.

**Reason:** a charge already happened, so an unacknowledged event must remain retryable until its outcome is durable. Returning success before persistence could mark the update delivered while the payment or refund is lost, and a retried Telegram update reuses the same update-ID key plus charge ID so the retry converges instead of duplicating settlement.

**Rejected alternative (inferred):** acknowledge 200 optimistically and rely on later reconciliation after a database failure. Rejected because Telegram would stop retrying an event that was never stored, leaving no durable charge evidence for reconciliation.

## One application per Telegram charge ID with idempotent duplicate and refund acknowledgement

**Id:** d83ea83e-4d81-4d36-9ebf-99d90ad6525d
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-02.md; src/private-drf.ts; tests/tdd/spec-03-ticket-02-test-05.ts; tests/tdd/spec-03-ticket-02-test-06.ts; commits 21d161c, 9dc38cc
**Revisit when:** Telegram charge correlation, duplicate handling, or refund reconciliation changes

`payment_events` is keyed by Telegram charge ID, not update ID. A duplicate success or refund for an already recorded charge returns 200 with its stored outcome instead of 409, applies no second Order or installment change, and preserves the original payer; a refund arriving after a successful charge updates that charge record to `refund_recorded` and returns 200.

**Reason:** the spec requires one application per Telegram charge ID even across distinct updates, while webhook idempotency keys only deduplicate one update action. A duplicate acknowledgement must be a successful response, because a non-2xx answer makes the webhook return 503 and Telegram retry a charge that is already recorded. A refund event can legitimately arrive after the successful-payment row exists, so treating the existing charge row as a conflict or keeping its settled outcome would lose the refund event.

**Rejected alternative (inferred):** deduplicate only with the `${update_id}:${kind}` idempotency key, or reject a duplicate charge ID and post-charge refund as conflicts. The update key cannot catch another update naming the same charge, and 409 responses would leave Telegram retrying without recording the refund.

## Pre-checkout decisions are persisted and replayed by query ID

**Id:** b2d9bfcb-c43b-46bc-ba7e-a1f80759531d
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-02.md; src/private-drf.ts; src/telegram-webhook.ts; tests/tdd/spec-03-ticket-02-test-02.ts; commit b2398cc
**Revisit when:** Telegram pre-checkout query retry behavior or the 15-minute approval window changes

The webhook evaluates public-channel membership and passes the boolean result to private DRF instead of gating the eligibility call on membership. DRF stores each decision in `pre_checkout_decisions` keyed by `query_id`, replays the stored decision for the same query and payload, allows at most one approved decision per attempt, and approves a new query only when the attempt is active, payer- and amount-matched, associated, within 15 minutes of issuance, and before draft expiry.

**Reason:** Telegram can retry a query, and recomputing eligibility could produce a different answer or approve the same attempt twice; persisting both approvals and denials makes the answer durable and replayable. Sending the membership result into DRF lets DRF record and replay membership-caused denials as part of the same authoritative decision, rather than leaving those queries with no stored decision. The replay, one-approval, and 15-minute-bounded-by-draft-expiry rules are confirmed by the ticket; the membership-passthrough placement and storage shape are inferred from the implementation and tests.

**Rejected alternative (inferred):** keep membership gating in the webhook and call DRF only after membership succeeds, or recompute the decision on every query delivery. Gating in the webhook would skip recording denials caused by non-membership, and recomputation would let a retried query diverge from its original answer or re-approve an attempt.

## Settlement transitions under locks and persists inapplicable charges for compensation

**Id:** 6965e151-91ed-49ff-818b-8ff78449a05a
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-02.md; src/private-drf.ts; tests/tdd/spec-03-ticket-02-test-03.ts; tests/tdd/spec-03-ticket-02-test-04.ts; commit 2c4e87f
**Revisit when:** Ticket 05–06 compensation or reconciliation, archive execution, or Order lifecycle handling lands

An applicable successful charge rechecks attempt, payer, amount, subject, and live draft under database locks, then atomically creates one Order awaiting Manager Acceptance with the locked Quote, a settled Deposit and an outstanding Final Payment, records pending archive work, marks the attempt settled, and removes the confirmed draft. A verified charge that cannot be applied is stored as `not_applicable` with its original payer and creates no Order, instead of being rejected or credited.

**Reason:** the ticket requires using database transition time after locks so an expired or discarded draft cannot be confirmed by a late webhook, and requires atomic movement of confirmed intake plus durable evidence of every verified charge. Persisting an inapplicable charge preserves the payer and charge ID for later refund or reconciliation without reviving discarded intake or consuming Wallet Credit.

**Rejected alternative (inferred):** decide expiry or draft liveness from webhook arrival time, resurrect a discarded draft to accept the payment, or discard charges that do not match a live attempt. Those alternatives would let stale or duplicate obligations confirm, or would leave a real Telegram charge with no record for compensation.