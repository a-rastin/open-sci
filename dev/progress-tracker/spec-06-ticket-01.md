---
name: progress-tracker-s-06-t-01
---

# Progress Tracker - Spec - 06 - Ticket - 01

**Status:** implementation complete; automated tests were run during implementation, not re-run in this documentation step; live deployment checks pending.

## Implemented
- Added permissioned Manager read views guarded by the existing idle/absolute session timeouts: `GET /managers/customers/:id` requires `customer-access`; `/managers/customers/:id/wallet`, `/managers/customers/:id/referrals`, `/managers/payments?orderId=`, and `GET/POST /managers/gift-codes` require `commerce`; `/managers/orders/:id/delivery` and `/managers/revision-requests/:id` require `fulfilment`; `GET /managers/audit` requires `audit`; and `GET/POST /managers/prices` require `prices`. Each new privileged read appends an `audit_entries` row with actor, role, opaque target, fixed or sanitized reason, and time; the audit view records its own `audit_view_read` entry before returning entries, while the price catalog read does not append an entry. Denied and unauthenticated reads return 401/403 without audit rows.
- Redacted projections: Order detail omits Customer `intake` and raw Telegram archive/file references and returns independent Order, installment payment, refund request, refund attempt, and delivery attempt statuses; Wallet, referral, payment, delivery, Revision Request, Customer, and Gift Code views return identifiers, amounts, metadata, and statuses without Telegram charge/file identifiers, phone numbers, Customer intake, or issued Gift Code values. File reads require `fulfilment`, remain restricted to files of the owning Order or Revision Request, and append `order_file_access`/`revision_file_access` audit entries keyed by `<ownerId>:<fileId>`.
- Price updates (`POST /managers/prices`) require the `prices` permission, CSRF token, current TOTP code, and expected catalog version; valid saves update Standard/Rush settings and optional Degree base price, bump the catalog version, and append a redacted summary, while stale TOTP or version returns 403/409. Existing named actions (Order accept/decline, refund decisions, cancellation, delivery recovery, and access recovery approval) enforce delegated permission, fresh MFA, expected version, and redacted audit entries; `POST /managers/orders/:id/accept` rejects unexpected fields such as `status`, `quote`, `payment_status`, or `wallet_balance` with 422 before any mutation or audit entry, and generic raw-edit paths to protected records are unavailable or denied.

## TDD coverage
- 9 Vitest tests in `tests/tdd/spec-06-ticket-01-test-01.ts` through `tests/tdd/spec-06-ticket-01-test-09.ts` cover: independent statuses of a cancelled Order, its settled payment, unresolved refund, and refund attempt in a redacted Order view; permissioned Customer view with Orders and audit; package delivery and attempt statuses without raw Telegram file references; permissioned redacted audit view with self-audit; prices permission denial and catalog read; price update permission, fresh MFA, stale version rejection, and audit; permissioned audited Customer file access restricted to the owning Order or Revision Request; Wallet, referral, payment, refund, package delivery, Revision Request, and Gift Code views with permission enforcement, independent statuses, redaction, and audited reads; and named actions rejecting raw protected fields while denying stale permissions/versions/MFA and recording redacted audit entries for state decisions, refunds, settings/promotions, access recovery, and manual resolution.

## Commit history
- 18 `s06-t01` red/green commits: 9 red test commits `58d26c0`, `c59dad4`, `d735d62`, `b137a39`, `18b2d33`, `4839622`, `9df3812`, `ff749c4`, and `28fdb13`; 9 feature commits `8ede4e8`, `728545c`, `7b4c7c4`, `fa463a1`, `53f76a1`, `f090a70`, `21b7699`, `8ab02f5`, and `a9cb97f`; plus rationale commit `b589980`.

## Verification
- Not run in this documentation subagent step, per instruction; implementation commits were preceded by red/green test steps for each slice. No production source or test files were modified in this step.

## Unverified deployment checks
- Live Persian Manager views and forms for Customers, Wallet, referrals, payments, delivery, Revision Requests, Gift Codes, pricing, refunds, and audit against real session, CSRF, permission, and TOTP cookies; live database queries behind the new views; live Telegram refund, recovery, and delivery actions; and real concurrent named-action contention have not been exercised outside tests. Tests use PGlite and stubbed Telegram boundaries with controlled time and outcomes; live deployment checks remain pending.
