# Manager operations

## Privileged Manager read views require delegated permission and append audit records

**Id:** 827dfed6-6de1-4cf3-93dc-2c7222895bbc
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-06.md; dev/tickets/spec-06/ticket-01.md; src/manager-dashboard.ts; tests/tdd/spec-06-ticket-01-test-02.ts; tests/tdd/spec-06-ticket-01-test-04.ts; tests/tdd/spec-06-ticket-01-test-05.ts; tests/tdd/spec-06-ticket-01-test-07.ts; tests/tdd/spec-06-ticket-01-test-08.ts; commits 728545c, 8ab02f5, fa463a1, 21b7699, a9cb97f
**Revisit when:** Manager permissions, session lifetime, audit schema, or read authorization change

New Manager GET routes enforce the existing `manager_session` idle and absolute timeout (401, deleting an expired session) and a delegated permission: `customer-access` for `/managers/customers/:id`, `commerce` for `/managers/customers/:id/wallet`, `/managers/customers/:id/referrals`, `/managers/payments`, and `/managers/gift-codes`, `fulfilment` for `/managers/orders/:id/delivery` and `/managers/revision-requests/:id`, `audit` for `/managers/audit`, and `prices` for `/managers/prices`. Each new Customer, Wallet, referral, payments, delivery, Revision Request, and Gift Code view appends an `audit_entries` row with actor, role, opaque target, fixed reason token, and time; reading the audit log appends `audit_view_read` before returning entries. The Order detail and revision/delivery file reads also record audited reads, with file access still limited to a file belonging to the owning Order or Revision Request; the price catalog read does not append an audit entry. Denied and unauthenticated reads return 401/403 without adding audit rows.

**Reason:** spec-06 and ticket-01 require delegated read permissions, redacted views, and audit records for privileged actions including file access. Manager sessions last hours, so every read rechecks the permission instead of trusting sign-in, and recording successful reads answers who inspected Customer, financial, delivery, and audit data. Fixed reason tokens and opaque target IDs keep the audit table from becoming another store of sensitive Customer or Telegram data, and auditing the audit view itself keeps inspection of privileged history accountable. Permissions, read auditing, and redaction are confirmed by the specification and ticket; the shared session guard, permission mapping, audit tokens, and self-audit of the audit view are inferred from the implementation and tests.

**Rejected alternatives (inferred):** audit only mutations, omit audit on the audit view, or record full request/record details in the audit reason. Auditing only writes would leave sensitive Customer and payment reads invisible even though the ticket treats privileged reads and file access as auditable; exempting the audit view makes the most sensitive read the only unrecorded one; embedding record content or free-form reasons would duplicate secrets, Customer intake, and Telegram references the audit is required to redact.

## Manager views expose independent statuses with server-side redaction only

**Id:** 64d76bfa-8a2a-4ac9-a2f7-5e4d4b0fe12f
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-06.md; dev/tickets/spec-06/ticket-01.md; src/manager-dashboard.ts; tests/tdd/spec-06-ticket-01-test-01.ts; tests/tdd/spec-06-ticket-01-test-02.ts; tests/tdd/spec-06-ticket-01-test-03.ts; tests/tdd/spec-06-ticket-01-test-07.ts; tests/tdd/spec-06-ticket-01-test-08.ts; commits 8ede4e8, 728545c, 7b4c7c4, 8ab02f5, 21b7699, a9cb97f
**Revisit when:** Manager view payloads, audit redaction rules, or file-access authorization change

Manager read responses project only permitted identifiers and status summaries: the Order detail view drops Customer `intake` and `archive_file_id`, keeps Order, payment, refund request, and refund attempt statuses in separate fields, and adds payment and refund lists; the Customer view returns the Customer id and Order ids/statuses; Wallet, referral, payment, delivery, and Revision Request views return grants, spends, holds, counts, amounts, metadata, and statuses without Telegram charge or file references; the Gift Code read view omits the code itself. Audit entries use opaque targets such as `customer:<id>`, `order_payments:<id>`, `order_detail:<id>`, and `<ownerId>:<fileId>` with fixed reasons like `order_file_access` and `revision_file_access`, never the viewed content, issued code, phone number, Telegram actor/chat/charge/file identifier, or Customer intake. Tests scan both responses and audit rows for these secrets.

**Reason:** ticket-01 requires redacted Manager views and audit records, and requires Order, payment, refund, and attempt statuses to be shown independently so a cancelled Order with a settled payment and an unresolved refund is not collapsed into one state. Doing the projection in the server response rather than in the Unfold UI ensures every caller and test receives the redacted shape; omitting Telegram file/charge IDs and intake protects private resources and Customer content, while omitting issued Gift Codes prevents a read-only role from redeeming or copying live codes. Server-side redaction and independent statuses are confirmed by the ticket and tests; the exact projection fields and audit target/reason tokens are inferred from the implementation.

**Rejected alternatives (inferred):** return the raw Order/intake/deliverable rows and rely on the UI to hide sensitive fields, or merge payment, refund, and Order statuses into one display state. UI-only redaction leaks secrets to any direct HTTP caller and to audit, and a merged status would hide an in-review refund behind a cancelled Order or make settled funds look reversed.

## Fresh TOTP and the prices permission guard price catalog changes

**Id:** 9be08c77-433f-455d-9edd-be724d8a0b01
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-06.md; dev/tickets/spec-06/ticket-01.md; dev/specs/spec-01.md; src/manager-dashboard.ts; tests/tdd/spec-06-ticket-01-test-05.ts; tests/tdd/spec-06-ticket-01-test-06.ts; commits 53f76a1, f090a70
**Revisit when:** Manager MFA policy, price catalog actions, or permission names change

`GET` and `POST` on `/managers/prices` both require a live Manager session with the `prices` permission; other Managers receive 403 without catalog data. A price/Standard/Rush update action additionally requires the CSRF token, the expected catalog version, and a current TOTP code matching `generateTotp(manager.totpSecret, now())`; missing or stale TOTP returns 403, a stale catalog version returns 409, and only a valid save updates the catalog, bumps the version, and appends a redacted audit entry naming the changed service/degree and values.

**Reason:** spec-06 and ticket-01 require delegated permission for pricing and apply the Specification 01 fresh-MFA rule to privileged Manager changes. A Manager session can remain signed in for hours, so checking TOTP only at sign-in would let a stale or borrowed session change public prices; requiring the current code binds the price change to present possession of the factor. The permission check on reads keeps pricing terms out of roles that cannot manage them. The permission, fresh-MFA, and audit requirements are confirmed by the specification and ticket; requiring TOTP per POST and putting the permission check before GET catalog data are inferred from the implementation and tests.

**Rejected alternatives (inferred):** treat the TOTP accepted at sign-in as sufficient for price changes, or allow any signed-in Manager to read prices and hide only the edit control. Treating sign-in TOTP as enough contradicts the fresh-MFA policy for privileged changes and keeps a long session dangerous; read access still reveals pricing terms to roles outside the pricing permission.

## Order acceptance rejects unexpected form fields

**Id:** 570e5f48-2e30-4a0f-8e08-41a4ee7889ad
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-06.md; dev/tickets/spec-06/ticket-01.md; src/manager-dashboard.ts; tests/tdd/spec-06-ticket-01-test-09.ts; commits a9cb97f
**Revisit when:** Named Manager action form parsing or protected-field enforcement changes

The named Order accept action (`POST /managers/orders/:id/accept`) accepts only the `version` field and returns 422 when any other form field such as `status`, `quote`, `payment_status`, or `wallet_balance` is supplied, leaving the Order unchanged and appending no audit entry. Gift Code issuance already follows the same unknown-field rejection, while no generic HTTP route can patch a protected Order, Wallet, Quote, or settled payment record.

**Reason:** spec-06 and ticket-01 require Unfold changes to go through named domain actions and forbid raw edits to Wallet balances, settled payments, locked Quotes, and lifecycle state. Rejecting an unexpected field instead of silently ignoring it stops a caller from submitting a protected edit, receiving a success/conflict while believing the raw value was applied, and keeps each action's accepted input equal to its domain seam. The prohibition on raw protected edits and named-actions requirement are confirmed by the specification and ticket; returning 422 with no audit entry on unknown fields is inferred from the implementation and tests.

**Rejected alternatives (inferred):** silently ignore unrecognized form fields, or rely on the Unfold form/UI to send only the intended fields. Ignoring would obscure an attempted protected-field edit and can report success for a request that did not do what the caller asked; UI-only restriction is bypassed by direct HTTP requests.
