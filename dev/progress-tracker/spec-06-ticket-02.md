---
name: progress-tracker-s-06-t-02
---

# Progress Tracker - Spec - 06 - Ticket - 02

**Status:** implementation complete; automated tests were run during implementation, not re-run in this documentation step; live deployment checks pending.

## Implemented
- Added two commerce-permissioned Manager period reports with explicit half-open `[from, to)` bounds: `GET /managers/reports/xtr-receipts` and `GET /managers/reports/sales`. Missing or expired sessions return 401, roles without `commerce` return 403, missing/malformed/inverted ranges return 422, and missing or failing databases return 503; report reads append no `audit_entries` row.
- XTR receipts report sums `settlement_attempts.amount` only through confirmed `payment_events` (`kind = 'successful_payment'`, `outcome = 'settled'`, `evidence->>'attempt_id'`) with `funding = 'xtr'`, attributed to the payment event's transaction time and split into direct XTR and `topup:`-subject Top-Ups. Confirmed XTR refund attempts are deducted at their own time and listed in `refund_adjustments` with source, amount, and `adjusted_at`, producing separate receipts, confirmed refunds, and net figures for direct XTR and Top-Ups; settled attempts lacking confirmed payment evidence are excluded.
- Delivered sales report includes Orders and paid Revision Requests with succeeded delivery evidence in the delivery period, using recorded delivery time (falling back to earliest succeeded attempt time), and splits funding into direct XTR, customer-funded Top-Up credit, and promotional Wallet Credit from Wallet grants. Revision spends now carry `wallet_spends.revision_request_id` and are attributed to the Revision Request rather than the parent Order, while delivered revision time is stored once in `revision_requests.delivered_at`. Zero-total records, issued invoices, queued or ambiguous deliveries, and unconfirmed payments do not create sales.
- Sales refund adjustments list confirmed direct XTR refunds (excluding Top-Up purchase refunds) plus confirmed refund-request Wallet allocations split into Top-Up credit and promotional credit at their actual adjustment time; totals remain gross delivered sales with adjustments separate and deterministically ordered.
- Confirmed payment paths now record `evidence = { attempt_id }` on settled `payment_events` across Telegram charge settlement and reconciliation paths so reports can require confirmed transaction evidence.

## TDD coverage
- 4 Vitest tests across `tests/tdd/spec-06-ticket-02-test-01.ts` through `tests/tdd/spec-06-ticket-02-test-04.ts` cover: net direct XTR receipts with Top-Ups separate, refunded Top-Ups, delivered sales split by direct XTR, Top-Up credit, and promotional credit, refund adjustments after the original receipt/delivery period, and records lacking confirmed receipt or delivery evidence; receipt attribution by payment transaction time; mixed-funded delivered Revision Request attribution without parent Order double counting; and delivery-period attribution by recorded delivery time rather than attempt creation time.

## Commit history
- 8 `s06-t02` red/green commits: red tests `4d622bb`, `995c501`, `68697e6`, `8d4b2f7`; feature/fix commits `657f3f1`, `584b434`, `6754ca8`, `5daa6d5`; plus rationale commit `8a2cda1`.

## Verification
- Not run in this documentation subagent step, per instruction; implementation commits were preceded by red/green test steps for each slice. No production source or test files were modified in this step.

## Unverified deployment checks
- Live Persian Manager report views and forms for XTR receipts and delivered sales, period selection and error responses against real sessions and permissions, live database queries over real payment events, settlement attempts, delivery evidence, Wallet spends/grants, and refund records, and real Telegram settlement/reconciliation paths writing `evidence.attempt_id` have not been exercised outside tests. Tests use PGlite and stubbed Telegram boundaries with controlled outcomes and timestamps; live deployment checks remain pending.
