# Customer cancellation

## Customer Cancellation decisions are versioned Support records distinct from Order Rejection

**Id:** 41eade73-6954-49b7-b685-87a57ab39b2d
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-04.md; dev/tickets/spec-04/ticket-07.md; dev/system-design.md; src/manager-dashboard.ts; tests/tdd/spec-04-ticket-07-test-01.ts; tests/tdd/spec-04-ticket-07-test-04.ts; tests/tdd/spec-04-ticket-07-test-06.ts; commits fdd8bfc, 8633e07, 1407b20, 0ad20a5, 44dcc8c, d3acfbb, 936381a
**Revisit when:** Customer Cancellation permissions, lifecycle states, delivery guards, or Order history presentation change

`POST /managers/orders/:id/cancellation` requires a live Manager session, CSRF token, `refund-decisions` permission, current TOTP, non-empty `support_request`, `decision` of `declined` or `approved`, non-empty `reason`, and expected Order `version`; the Order row is locked and a stale version returns 409. A `declined` decision records the Support request, decision, reason, and decision time on the Order, increments the version, writes an audit row `customer_cancellation_declined: <reason>` under role `refund`, and leaves status, acceptance, due date, and delivery timestamps unchanged. Any decision on a `delivered`, `cancelled`, or `rejected` Order returns 409 without changing the recorded decision, audit trail, or refund outcome. Manager Order detail exposes the recorded cancellation summary alongside the existing fulfilment fields, and Manager detail-read audit rows use target `order_detail:<orderId>` so reads do not share the Order target used by decision audits. Customer history and status keep `cancelled` distinct from `rejected` and show refunds separately from closure.

**Reason:** specification 04 and ticket 07 require a permissioned, versioned Manager action recording the Customer's Support cancellation request, decision, and audit reason; a declined request leaves lifecycle state unchanged; Customer Cancellation must be distinguishable from Order Rejection with its refund outcome shown separately; closure is unavailable after successful delivery; and competing or repeated decisions must not overwrite a recorded decision or trigger duplicate refunds. Reusing Specification 03's `refund-decisions` permission and fresh TOTP keeps cancellation decisions bound to current proof of possession, and sharing the Order version under a row lock makes title edits, acceptance, rejection, delivery recovery, and cancellation resolve to one winner. Continuing a declined decision's version bump and audit entry retains the refused request as a decision record while preserving the live Order; prefixing detail-read audit targets keeps read-access entries from being mistaken for Order decisions. The permission, MFA, version, status distinctness, and delivery-blocking requirements are confirmed by the specification, design, and ticket; the field names, audit reasons, and target prefix are inferred from the implementation and tests.

**Rejected alternatives (inferred):** reuse Order Rejection as the cancellation record or let declined requests write no Order version or audit; allow closure after or across an in-flight/ambiguous delivery; or permit repeated decisions on a closed Order. Mixing the two outcomes would hide which process ended the Order and whether a refund applies, dropping declined evidence would lose the Support request and decision trail, cancelling over unresolved delivery could abandon a package that was already sent or about to be sent, and accepting later decisions would overwrite history or refund twice.

## Approved Customer Cancellation atomically closes the Order and records source-valid refunds before calling Telegram

**Id:** 71d5aab2-ed53-4010-a3dd-778810276f18
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-04.md; dev/tickets/spec-04/ticket-07.md; dev/system-design.md; src/manager-dashboard.ts; tests/tdd/spec-04-ticket-07-test-02.ts; tests/tdd/spec-04-ticket-07-test-03.ts; tests/tdd/spec-04-ticket-07-test-05.ts; commits 96b7730, 81d21ab, 4204b0f, 59472ad, 91de2af, ff0c851, d3acfbb, 44dcc8c
**Revisit when:** Refund allocation rules, settlement-attempt cancellation, work suppression, or Telegram refund handling change

An approved decision is refused with 409 while any delivery work is `in_progress` or `review` or any delivery attempt is `in_flight` or `review`; once delivery is resolved, one transaction under the Order lock sets status `cancelled`, increments the version, stores the cancellation fields, invalidates active `settlement_attempts` for that Order's draft or `final_payment:<orderId>` subject, releases their active `wallet_holds`, marks pending work items `failed` to suppress unsent dispatch, and writes audit row `customer_cancellation_approved: <reason>`. Selected `refund_xtr_charge_id` values must each be a settled successful-payment charge on the Order with a matching settled attempt amount and no prior refund attempt, and each gets a full-charge refund request and pending attempt carrying the original payer before the transaction commits. A separate `refund_wallet_amount` may refund up to the remaining settled Wallet portion in the existing reverse-spend allocation order, writing append-only compensating grants and `wallet_refund_allocations` while preserving each original grant's source; a Wallet-only refund settles locally with a confirmed request. After commit, each pending XTR refund calls Telegram `refundStarPayment`; success marks it confirmed, a non-ok response marks it failed with evidence and returns 502, and a thrown or ambiguous call marks it `in_review` with ambiguous evidence and returns 503, so no second attempt is issued automatically.

**Reason:** ticket 07 requires approved closure to invalidate open payment attempts, release Wallet holds, suppress unsent fulfilment work, and durably record source-valid refunds for settled installments using Specification 03 permissions, MFA, full-or-no XTR refunds per charge, and independent source-preserving Wallet refunds; closure must be blocked during unresolved delivery so it cannot race dispatch or erase fulfilment evidence. Keeping the closure, attempt invalidation, hold release, work suppression, refund instructions, and audit in one transaction makes the Order outcome and recorded money instructions atomic, while calling Telegram only after commit follows the architecture's persist-before-external-call rule and maps ambiguity to review rather than blind retry. Refunding only explicitly selected settled charges and honoring per-charge attempt and Order version guards prevents duplicate or wrong-charge refunds, and reverse-spend source-preserving Wallet allocations keep funding provenance without converting credit to XTR. The closure effects, source rules, and persist-before-call requirement are confirmed by the specification, design, and ticket; the form fields, matching queries, and status mapping are inferred from the implementation and tests.

**Rejected alternatives (inferred):** call Telegram inside the cancelling transaction or roll back closure when a refund call fails or is ambiguous; refund unselected or partial XTR charges; convert Wallet Credit to XTR; or allow cancellation during an in-flight/ambiguous send. Locks held across network calls couple the Order to external latency, rolling back would lose the cancellation or retry a possibly completed refund, partial or unselected XTR refunds contradict the full-charge rule, conversion destroys funding provenance, and cancelling over unresolved delivery risks abandoning or duplicating a package already sent.

## A late verified charge after Customer Cancellation is compensated against the cancelled Order without reopening it

**Id:** c7562f8a-551d-4979-bac7-e1f1263add81
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-04.md; dev/tickets/spec-04/ticket-07.md; dev/system-design.md; src/private-drf.ts; tests/tdd/spec-04-ticket-07-test-07.ts; commits 2dabb82, 0187da4
**Revisit when:** Stale-charge compensation subjects, refund request Order association, or cancelled Order history change

When a verified successful payment event matches an invalidated `final_payment:<orderId>` attempt, the compensation path records the existing full-XTR `refund_requests` row with `order_id` derived from that subject while keeping the pending attempt's original payer and amount, marks the payment event `compensation_recorded`, and returns 200 without calling Telegram. The cancelled Order retains its status, version, acceptance, due date, and delivery timestamps, while its Customer status and detail show the new refund request separately from the closure; compensation for other stale or revoked attempts without an Order-bearing subject keeps `order_id` null.

**Reason:** ticket 07 requires a late verified charge on an attempt invalidated by Customer Cancellation to be compensated without reopening the Order and with the cancelled Order's history preserved. Deriving the Order from the attempt subject attaches the compensation request to the cancelled Order so its refund outcome is visible with that Order, without creating a placeholder Order or moving the closed lifecycle; keeping ingestion to persisted refund instructions follows the existing persist-before-external-call split. The no-reopen and compensation requirements are confirmed by the specification, ticket, and design; the subject-to-Order derivation and response visibility are inferred from the implementation and tests.

**Rejected alternatives (inferred):** reopen the cancelled Order or create a new Order to hold the compensation, leave `order_id` null for Order-bearing attempts, or call Telegram during payment-event ingestion. Reopening rewrites a closed lifecycle, an unattached request hides the compensation from the affected Order's history, and an inline external refund couples ingestion to network latency and misses review handling.

## Post-closure readiness notices fail pending work instead of dispatching

**Id:** 499afdd9-3c05-4b2c-b6f8-d0ff44ead0ec
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-04.md; dev/tickets/spec-04/ticket-07.md; dev/system-design.md; src/private-drf.ts; tests/tdd/spec-04-ticket-07-test-08.ts; tests/tdd/spec-04-ticket-07-test-02.ts; commits 96b7730, 81d21ab, 13880ae
**Revisit when:** Readiness-notice work processing, post-closure order states, or work-item failure semantics change

Processing a `readiness_notice` work item reads the Order's current status; when the Order is no longer `awaiting_final_payment` or `awaiting_delivery`, the pending work item is marked `failed` and the private work endpoint returns 409 `notification_blocked` without sending any Telegram message. Queued delivery work after closure is likewise blocked by the delivery path's status check rather than dispatched, so closure and unsent work dispatch are mutually exclusive.

**Reason:** ticket 07 requires closure to suppress unsent fulfilment work and keep dispatch and closure mutually exclusive, and specification 06 warns that an incomplete job held across a failure or a cancelled Order must not be mistaken for a successful external operation. Rechecking status at dispatch prevents a notice queued before cancellation from telling the Customer to pay or continuing an Order that no longer exists, while failing the work records that the dispatch was suppressed instead of leaving it pending for future retries. The suppression and mutual-exclusion requirements are confirmed by the specification, ticket, and design; the blocked outcome, 409 status, and failed work status are inferred from the implementation and tests.

**Rejected alternatives (inferred):** send the queued notice regardless of closure, mark suppressed work completed as if delivered, or leave it pending for retry. Sending after closure contradicts the Order outcome, marking it completed falsifies delivery evidence, and leaving it pending invites later dispatch against a cancelled Order.
