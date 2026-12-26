# Manager reporting

## XTR receipts require confirmed payment-event evidence and use payment transaction time

**Id:** de054903-ca80-41b0-a690-51ef4ceac4bd
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-06.md; dev/tickets/spec-06/ticket-02.md; src/manager-dashboard.ts; src/private-drf.ts; tests/tdd/spec-06-ticket-02-test-01.ts; tests/tdd/spec-06-ticket-02-test-02.ts; commits 657f3f1, 584b434
**Revisit when:** payment event settlement recording, settlement-attempt schema, or the XTR receipt report definition changes

`GET /managers/reports/xtr-receipts` sums a settlement attempt's `amount` only when a `payment_events` row with `kind = 'successful_payment'` and `outcome = 'settled'` links to that attempt through `evidence->>'attempt_id'`, the attempt has `funding = 'xtr'`, and the payment event's `created_at` falls in the requested period. Attempts whose subject begins with `topup:` are reported as `top_ups`, everything else as `direct_xtr`. The settlement paths write `evidence = { attempt_id }` to the payment event when the charge is confirmed; settlement attempts marked `settled` without a matching confirmed payment event, or whose payment event is only `review_recorded`, are excluded even if the attempt itself says `settled`. Receipts are attributed to the payment transaction's time, not attempt creation time, so an attempt created in one period and confirmed in the next is reported in the next.

**Reason:** ticket-02 requires net direct XTR by actual transaction time and requires reports to use ledger evidence rather than issued invoices, current prices, or queued events. A settlement attempt's own `settled` status is an internal marker and does not prove Telegram confirmed the charge, and an attempt can be created long before its payment success arrives (test-02 seeds attempts in period 1 with confirmed payment events in period 2). Linking through the confirmed payment event and attributing by that event's time reports only money actually received, in the period Telegram recorded it. The requirement to use transaction-time confirmed receipts and separate Top-Ups is confirmed by the specification and ticket; the `evidence.attempt_id` link, `successful_payment`/`settled` pairing, and `topup:` subject split are inferred from the implementation and tests.

**Rejected alternatives (inferred):** sum `settlement_attempts` with `status = 'settled'` by `created_at` directly, or attribute receipts to attempt creation time while still requiring an event. The first counts attempts that were never confirmed externally and can include `review_recorded` payments; using attempt creation time would report a charge in the period the invoice or attempt was made rather than when the Stars transaction settled, contradicting the actual-transaction-time requirement.

## Delivered sales are attributed to recorded delivery time and split by funding source

**Id:** 897dfb09-7b6a-449f-96a1-3b34105c5faa
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-06.md; dev/tickets/spec-06/ticket-02.md; src/manager-dashboard.ts; src/private-drf.ts; tests/tdd/spec-06-ticket-02-test-01.ts; tests/tdd/spec-06-ticket-02-test-03.ts; tests/tdd/spec-06-ticket-02-test-04.ts; commits 657f3f1, 6754ca8, 5daa6d5
**Revisit when:** delivery completion records, wallet grant/spend schema, or the delivered sales report definition changes

`GET /managers/reports/sales` includes an Order or paid Revision Request only when it has a succeeded delivery attempt and its recorded delivery time falls in the half-open requested period. Delivery time is `coalesce(orders.first_delivered_at, min(succeeded delivery_attempt.created_at))` for Orders and `coalesce(revision_requests.delivered_at, min(succeeded revision_delivery attempt.created_at))` for revisions; revision delivery now records `revision_requests.delivered_at` once at success. Direct XTR is summed from settled `xtr` settlement attempts for the Order's `deposit:<draftId>` and `final_payment:<orderId>` subjects or the revision's `paid_revision:<revisionId>` subject, again requiring a matching confirmed payment event. Wallet funding comes from `wallet_spends` joined to `wallet_grants`: `source = 'top_up'` becomes `top_up_credit`, every other grant source becomes `promotional_credit`. Revision Wallet spends now carry `wallet_spends.revision_request_id`; revision sales sum spends by that column in the revision's own delivery period, while Order sales exclude spends with a `revision_request_id`. Sales with zero total are omitted; issued invoices, queued work, review/in-flight attempts, and unsettled payment events do not create a sale.

**Reason:** spec-06 and ticket-02 require delivered Order and revision sales reported by delivery period from delivery evidence and settlement allocations, split into direct XTR, customer-funded Top-Up credit, and promotional Wallet Credit, without Top-Up spending creating a second direct XTR receipt. Using recorded delivery time rather than payment time or attempt creation time puts recovered or late-recorded deliveries in the period delivery actually completed (test-04 seeds an attempt created in period 1 that succeeds and is recorded in period 2). Splitting by the funding grant keeps Top-Up and promotional credit visible as non-XTR funding rather than cash receipts. Recording `revision_request_id` on revision spends is necessary because those spends also reference the parent Order; without it the parent Order's sales would absorb revision funding and the revision sale would double-count it (test-03). Confirmed requirements are the delivery-period attribution, funding split, and exclusion of invoices, current prices, and queued or ambiguous deliveries; the exact timestamp fallback, subject matching, grant-source partition, and `revision_request_id` column are inferred from implementation and tests.

**Rejected alternatives (inferred):** attribute sales to payment time or delivery-attempt creation time, derive totals from current quotes or invoices, or attribute wallet spends only by `order_id`. Payment time reports sales before delivery and can place them in a period where no delivery happened; attempt creation time misplaces recovered deliveries; quotes or invoices are not payment or delivery evidence; joining spends only by `order_id` counts revision funding under the parent Order and double-counts the revision.

## Refunds are confirmed, separately timed adjustments rather than edits to closed periods

**Id:** 6b7436df-71f3-40ae-8a8f-c3528c51aaa4
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-06.md; dev/tickets/spec-06/ticket-02.md; src/manager-dashboard.ts; tests/tdd/spec-06-ticket-02-test-01.ts
**Revisit when:** refund attempt/request statuses, wallet refund allocations, or report refund-adjustment rules change

Both reports count only confirmed refunds and time them by the refund record's own timestamp, not the original receipt or delivery period. The XTR receipts report subtracts confirmed XTR `refund_attempts` from the matching category to produce `net` and lists each in `refund_adjustments` with `source`, `amount`, and `adjusted_at`; its source is `top_up` when the attempt's linked settlement subject starts with `topup:`, or when no subject resolves and the refund request has no Order, otherwise `direct_xtr`. The sales report lists confirmed direct XTR refunds, excluding Top-Up purchase refunds, plus `wallet_refund_allocations` of confirmed refund requests split by grant source into `top_up_credit` and `promotional_credit`; its `totals` remain the sum of delivered sales while these adjustments are shown separately. Requested, failed, in-review, and unconfirmed attempts are ignored. Adjustments are sorted by `adjusted_at` then source.

**Reason:** spec-06 and ticket-02 require confirmed refunds deducted at their transaction time, Top-Ups and their refunds shown separately, and refund adjustments shown with their timing, including adjustments occurring after the original receipt or delivery period. Timing a refund where it actually happened keeps an earlier period's receipts and delivered sales as originally reported while making the later refund visible instead of silently reducing the current price or total; excluding unconfirmed attempts follows the rule that only confirmed refunds are money returned, matching the refund status model. The confirmed-only, actual-time, and source-separation requirements are confirmed by the specification and ticket; the classification fallback, sales-adjustment composition, gross sales totals with separate adjustments, and sorting are inferred from implementation and tests.

**Rejected alternatives (inferred):** rewrite the original receipt or delivery period when a refund later occurs, count requested or failed refunds as reductions, or fold Top-Up purchase refunds into direct XTR receipt or sales adjustments. Retroactive rewriting would change already-reported periods and hide when the refund happened; counting unconfirmed requests would report money not returned; mixing Top-Up purchase refunds into direct sales adjustments conflates Wallet funding with direct Stars sales.

## Report endpoints require commerce access and an explicit half-open period

**Id:** c4e5ad77-8079-44ab-8846-ce67a4c1aa5e
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-06.md; dev/tickets/spec-06/ticket-02.md; src/manager-dashboard.ts; tests/tdd/spec-06-ticket-02-test-01.ts; tests/tdd/spec-06-ticket-02-test-02.ts; commit 657f3f1
**Revisit when:** Manager permission mapping, report period syntax, or audit requirements for reports change

`GET /managers/reports/xtr-receipts` and `GET /managers/reports/sales` require a live Manager session with the `commerce` permission; an expired or missing session returns 401 and a role without commerce returns 403. Both `from` and `to` query parameters are required, must parse as dates, and must satisfy `from < to`; a missing, malformed, or inverted range returns 422. A missing or failing database returns 503. Periods are half-open `[from, to)` over stored UTC timestamps, and sales and adjustment arrays are ordered deterministically (delivered time then id; adjustment time then source). These report reads append no `audit_entries` row. Both return JSON with `outcome` (`xtr_receipts_report_read` or `sales_report_read`), echoed `from` and `to`, their totals, and adjustments.

**Reason:** ticket-02 addresses authorized Managers and spec-06 assigns delegated permissions including `commerce` and the redacted-audit/manager-view model; the reports expose shop-wide revenue and refund figures, so they use the same commerce permission already guarding payments and Wallet views. Requiring both bounds and rejecting malformed or inverted ranges avoids silently inventing a reporting window or returning misleading totals; half-open bounds avoid double-counting an instant at a period boundary. The permission, required bounds, and 422/503 behaviors are inferred from implementation and tests (test-01 asserts anonymous 401, fulfilment 403, and invalid dates 422). The absence of report audit rows is observed in the implementation; spec-06 and ticket-02 do not list report reads among audited actions.

**Rejected alternatives (inferred):** allow any signed-in Manager to view revenue reports, default to a current week or month when bounds are omitted, or use inclusive end bounds. Opening revenue data to all Managers breaks the delegated commerce boundary; defaulting a period hides which window was reported; inclusive ends would count events at midnight in two adjacent periods.
