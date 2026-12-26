# Order review

## Confirmed intake is snapshotted on the Order and archived from durable staging

**Id:** ed199551-8891-4908-9c20-d4cb112f227d
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-04.md; dev/tickets/spec-04/ticket-03.md; dev/system-design.md; src/private-drf.ts; tests/tdd/spec-04-ticket-03-test-01.ts; commits a1d7b64, f8ed169
**Revisit when:** Draft deletion, archive staging, or the private archive worker contract changes

On Deposit settlement on both settlement paths, the Order row is created with a frozen `intake` copy of the draft answers while an `order_archive` work item is queued and the Order Draft row is deleted; staged files stay in restricted staging. `POST /private/v1/work/process` handles pending `order_archive` work by uploading each staged file to the configured private archive chat with `sendDocument`, then in one transaction marks the work completed, inserts `order_files` rows keyed by staged file ID carrying the Telegram file ID, byte length, and content type, and deletes that draft's staged files. A missing bot token or archive chat, Telegram transport failure, or non-ok response returns 503 before the transaction, leaving the work pending and staging intact for retry; non-pending work returns `already_processed`, and other work kinds return 422. The orphan sweep retains staged files whose draft ID belongs to an Order even after the draft row is gone.

**Reason:** specification 04, its ticket, and the design require archive transfer only after Deposit settlement, retry from durable staging, staging removal only after durable registration, and confirmed intake kept on the Order as structured data rather than message history; settlement also deletes the draft, so the intake must be copied onto the Order or it would be lost, and without the sweep exception the cleanup pass would delete staging still needed for a pending archive transfer. Keeping staging until the registration transaction succeeds lets a failed or interrupted upload retry without data loss; retry may re-upload files already sent to Telegram, while `on conflict (id) do nothing` keeps `order_files` registration idempotent. Snapshotting, retry from staging, cleanup ordering, and the archive boundary are confirmed by the specification, design, and ticket; the work-item shape, sweep predicate, and partial-upload behavior are inferred from the implementation and tests.

**Rejected alternatives (inferred):** read intake from the live draft or keep the draft row until archive succeeds, delete staging before confirming registration, or track per-file archive upload progress to avoid duplicate archive messages on retry. Settlement deletes the draft independently of archive work, early staging deletion loses the only copy on failure, and the extra per-file upload state is unnecessary when idempotent registration plus retained staging already makes retry safe.

## Manager Order review and archived file access are Order-scoped, permissioned, and audited without stored download URLs

**Id:** 4444ec7b-f244-4d7d-9aa9-df8393000a00
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-04.md; dev/tickets/spec-04/ticket-03.md; dev/system-design.md; src/manager-dashboard.ts; src/private-drf.ts; tests/tdd/spec-04-ticket-03-test-02.ts; commits a54ade1, d6f2698
**Revisit when:** Manager permissions, archived-file storage, or file-access auditing changes

`GET /managers/orders/:id` requires a live Manager session, CSRF-free read, and the `fulfilment` permission; it returns the Order's status, version, quote, frozen intake, derived overdue flag, and archived file metadata, and records an `audit_entries` row with reason `order_detail_read`. `GET /managers/orders/:orderId/files/:fileId` uses the same permission, looks up archived files only by matching both file ID and owning Order ID, and on access calls Telegram `getFile` and downloads the returned `file_path` at request time; after bytes are retrieved it records an audit row with reason `order_file_access` and serves the bytes with the stored content type. `order_files` stores only the persistent Telegram file ID, and Order detail responses omit that reference; missing bot configuration or Telegram failures return 503 with no partial file or audit.

**Reason:** specification 04, its ticket, and the design require Managers to access intake and files through the owning Order under permission and audit, protect private references, and forbid public links or stored temporary Telegram download URLs. Order-scoped lookup prevents using one Order's route to read another Order's file; resolving the temporary path on demand avoids persisting an expiring URL in PostgreSQL; auditing only completed reads records actual access without logging the raw Telegram file reference; and failing closed avoids returning partial or unverified file data. The permission gate, Order scoping, audit requirement, no-temp-URL rule, and reference protection are confirmed by the specification, design, and ticket; the endpoint shapes, audit reasons, and failure statuses are inferred from the implementation and tests.

**Rejected alternatives (inferred):** serve archived files through a public or presigned link, cache Telegram's temporary `file_path` on `order_files`, or resolve a Manager file request by file ID alone. Public links bypass Manager authentication and audit, persisting a temporary path stores a soon-to-expire reference the design forbids, and file-ID-only lookup crosses Order ownership boundaries.

## Order review actions share one Order version under a row lock, and title editing is narrowly scoped

**Id:** b56fb2cd-2fd3-4fb7-80bf-f8c592c8b159
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-04.md; dev/tickets/spec-04/ticket-03.md; dev/system-design.md; src/private-drf.ts; src/manager-dashboard.ts; tests/tdd/spec-04-ticket-03-test-03.ts; tests/tdd/spec-04-ticket-03-test-05.ts; commits b082a94, d063ef4, ecc6982, 195f431, b78dbf4, 45e0f3e
**Revisit when:** Additional Customer-editable Order fields, Manager review actions, or concurrency rules are introduced

`POST /private/v1/orders/title` requires an active-associated owning Customer in a private chat matching the acting Telegram ID, a `thesis-proposal-writing` Order in `awaiting_manager_acceptance`, an expected `version`, and a non-blank title. It locks the Order row, rejects stale versions with 409, trims and replaces only `intake.title` while preserving other intake fields, and increments `orders.version`. Manager accept and reject actions also require the expected `version`, lock the Order row, and increment the same version; a stale Manager decision is rejected with no acceptance, rejection, refund, wallet, or audit change, and a title edit after acceptance returns 409 `order_not_editable`. Order detail and history projections expose the current version plus the accepted title from the frozen intake.

**Reason:** specification 04, its ticket, and the design require title editing only for thesis-proposal-writing before Manager acceptance, versioned Manager actions so a concurrent change cannot overwrite a decision, and no Manager decision against stale intake. Sharing one Order version between Customer edits and Manager decisions under a row lock makes every competing change resolve to one winner: an accepted title edit forces the Manager to review the new version, while a completed acceptance freezes the title. Restricting the edit to the owning associated Customer in their own private chat follows the platform's authorization model. The edit scope, version requirement, and race guarantee are confirmed by the specification, design, and ticket; status codes, field-level behavior, and response projection are inferred from the implementation and tests.

**Rejected alternatives (inferred):** track separate content and review versions, or apply title edits and Manager decisions without an expected version or row lock. Separate counters let a Manager acceptance commit against intake that changed underneath it, and unguarded last-write-wins behavior could overwrite an accepted title or decide on a superseded version.

## Manager Acceptance fixes the due instant while overdue stays derived and never advances lifecycle state

**Id:** 2d7b5148-010d-42e9-a954-ead4ba7f3b8a
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-04.md; dev/tickets/spec-04/ticket-03.md; dev/system-design.md; src/manager-dashboard.ts; src/private-drf.ts; tests/tdd/spec-04-ticket-03-test-04.ts; tests/tdd/spec-04-ticket-03-test-06.ts; commits ecc6982, 195f431, c7ce80f, 6f74ae3
**Revisit when:** Quoted delivery terms or in-progress Order lifecycle states change

`POST /managers/orders/:id/accept` requires the `fulfilment` permission, CSRF token, and expected Order version, and succeeds only from `awaiting_manager_acceptance` when every staged file ID referenced recursively anywhere in the frozen intake exists in that Order's `order_files` rows and the locked Quote has a finite positive `delivery_days`. It records `accepted_at = now`, `due_at = accepted_at + delivery_days × 24h`, moves status to `in_progress`, increments the version, and writes an `order_accepted` audit row; otherwise it returns 409 with no change. Both Manager Order detail and Customer Order history compute `overdue` as `due_at != null && due_at < now`, so the exact due instant is not overdue and passing it changes no persisted state or readiness.

**Reason:** specification 04, its ticket, and the design fix delivery due at acceptance plus quoted days × 24 hours, require acceptance only when required intake files are available, and require overdue to be shown separately without the clock marking work ready or changing Order state. Deriving overdue at read time keeps time display from becoming a state transition or depending on sweep timing; checking all staged IDs recursively in the frozen intake covers every attachment slot without hardcoding per-service field names and prevents acceptance while an archive transfer is still incomplete. The due formula, availability precondition, and separate derived overdue are confirmed by the specification, design, and ticket; the recursive scan, strict comparison, and response fields are inferred from the implementation and tests.

**Rejected alternatives (inferred):** persist an overdue status or run a scheduled job that transitions stale Orders, or check only that some `order_files` row exists. A time-driven state change would conflate the clock with lifecycle and could race readiness or cancellation, and an existence check would accept an Order missing one of several referenced attachments.

## Order rejection refunds Wallet sources locally and persists an XTR refund attempt before calling Telegram

**Id:** 6b73ba85-0490-4827-8d08-af4f9f101771
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-04.md; dev/tickets/spec-04/ticket-03.md; dev/system-design.md; src/manager-dashboard.ts; tests/tdd/spec-04-ticket-03-test-07.ts; tests/tdd/spec-04-ticket-03-test-08.ts; commits 0504978, 9d22bb3, 7376963, c379483
**Revisit when:** Order rejection scope, Wallet/refund allocation rules, or the refund lifecycle changes

`POST /managers/orders/:id/reject` requires a live session, CSRF token, `refund-decisions` permission, current TOTP, non-empty reason, and expected Order version, and applies only to `awaiting_manager_acceptance`. Under the Order lock it refuses with 409 when a settled XTR Deposit charge already has any `refund_attempts` row or when there is no XTR charge and no remaining refundable Wallet spend. In one transaction it sets status `rejected`, increments the version, creates a `refund_requests` row (`requested` when an XTR charge exists, otherwise `confirmed`), creates a `pending` `refund_attempts` row carrying the original payer, charge ID, and full charged amount when applicable, and issues append-only source-preserving compensating Wallet grants through `wallet_refund_allocations` for the remaining settled Wallet portion in the existing reverse-spend allocation order; it records a redacted audit row `order_rejected: <reason>` under role `refund`. After commit, an XTR refund calls Telegram `refundStarPayment` outside the transaction: success marks request and attempt `confirmed`, non-ok marks them `failed` with response evidence and returns 502, and a thrown/network failure marks them `in_review` with ambiguous evidence and returns 503. Wallet-only rejection returns the confirmed request immediately, and the rejected Order plus refund status remain visible in history.

**Reason:** specification 04 and its ticket require rejection only while awaiting acceptance, with refund permission and fresh MFA, a durable full Deposit refund to original sources using Specification 03 allocations, a distinct refund outcome retained alongside the rejected Order, and no double refund on replay. Reusing the refund request/attempt and source-preserving Wallet allocation machinery keeps Order rejection consistent with existing refund statuses, retry, and review rules; committing local Wallet compensation with the rejection makes it atomic with the Order decision, while the external XTR call follows the existing persist-before-call rule so no database lock is held across network latency and an external failure or ambiguity cannot silently undo the recorded decision or make it look like money was returned. The Order version guard and existing per-charge attempt guard prevent duplicate decisions and duplicate external refunds. The permission, MFA, status separation, allocation source rules, and replay safety are confirmed by the specification, design, and ticket; the endpoint composition, immediate wallet settlement, and Telegram call placement are inferred from the implementation and tests.

**Rejected alternatives (inferred):** convert the Wallet portion to XTR or refund only the XTR charge, call Telegram inside the opening transaction, or roll back the rejection when the XTR refund fails or is ambiguous. Conversion contradicts source-preserving refunds, holding a transaction across the network couples locks to external latency, and rolling back the decision would lose the Order outcome and prevent the existing retry/review paths from resolving an uncertain refund.

**Related:** [Refund decisions require the refund-decisions permission, fresh MFA, and redacted audit](refunds.md#refund-decisions-require-the-refund-decisions-permission-fresh-mfa-and-redacted-audit); [Wallet refunds issue append-only compensating credits in reverse spend order without converting to XTR](wallet-credit.md#wallet-refunds-issue-append-only-compensating-credits-in-reverse-spend-order-without-converting-to-xtr)
