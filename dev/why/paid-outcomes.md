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
