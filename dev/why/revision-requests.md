# Revision requests

## Revision eligibility and fee lock at submission against delivery timing and seeded fees

**Id:** 03598833-08c4-4e4f-ba48-b107874e5727
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-05.md; dev/tickets/spec-05/ticket-01.md; dev/system-design.md; src/private-drf.ts; src/manager-dashboard.ts; tests/tdd/spec-05-ticket-01-test-01.ts; tests/tdd/spec-05-ticket-01-test-02.ts; tests/tdd/spec-05-ticket-01-test-03.ts; tests/tdd/spec-05-ticket-01-test-06.ts; tests/tdd/spec-05-ticket-01-test-07.ts; commits 7dd3fda, 8a1319a, bf2aa90, 7064d81, f7ef3dd, ebfb583, bd59e0f, 39c3c77, b68e198
**Revisit when:** Free Revision window calculation, revision fee schedule, service catalog, or request-concurrency constraints change

`POST /private/v1/revision-requests` accepts a non-empty text submission only from the owning verified Customer in a private chat for an Order with a recorded first delivery. It locks the Order row, rejects with 409 while an open request exists, and records server `submitted_at`, `content_version` 1, and either `kind: free` with fee 0 when no non-declined/withdrawn Free Revision exists and submission falls from `first_delivered_at` inclusive to the one-Tehran-month cutoff (or stored `free_revision_closes_at`) exclusive, or `kind: paid` with the locked `fee_stars` from `REVISION_SERVICE_FEES`—100 for the three proposal services and 350 for thesis writing, thesis editing, and article writing. Partial unique indexes enforce at most one open request per Order and at most one non-declined/withdrawn Free Revision per Order; the Free Revision is merely reserved while open and is consumed when the request becomes confirmed.

**Reason:** spec-05 and ticket-01 require at most one open Revision Request per Order, eligibility measured from the original delivery window using submission time so slow review does not turn a timely Free Revision into a paid one, PostgreSQL locks and constraints protecting both the open request and single Free Revision entitlement, and a service-specific Paid Revision fee locked and shown at submission. Evaluating against `first_delivered_at` at submission preserves the promised one-month free window, while locking a separate seeded fee table keeps revision prices independent of mutable Quote Base Prices so later catalog changes cannot reprice an existing request. The eligibility window, reservation/consumption split, seeded amounts, and fee locking are confirmed by the specification and ticket; the constant table, partial indexes, and rejection outcomes are inferred from the implementation and tests.

**Rejected alternatives (inferred):** decide free eligibility at confirmation or derive the fee earlier at checkout, derive revision fees from the price catalog, or enforce one open request and one Free Revision only in application checks. Confirmation-time eligibility would penalize Customers for Manager delay, catalog-derived fees would let later price edits change a locked fee, and application-only checks would race under concurrent submissions.

## Paid Revision settles only after current-version review under a separate charge subject

**Id:** 66f7c718-fc96-434b-b446-55611496081d
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-05.md; dev/tickets/spec-05/ticket-01.md; dev/specs/spec-03.md; dev/system-design.md; src/private-drf.ts; src/manager-dashboard.ts; tests/tdd/spec-05-ticket-01-test-04.ts; commits f33ed34, f2723d3, 91a6c10
**Revisit when:** Paid Revision settlement, checkout subjects, content-version review tracking, or Shared settlement rules change

Manager `POST /managers/revision-requests/:id/review` requires a live session, CSRF token, `fulfilment` permission, and the expected `content_version`, stores `reviewed_content_version` for that version, and writes a `revision_review:<id>` audit row. Checkout accepts `revision_request_id` exclusively from `draft_id` and `order_id`, requires the owning Customer, an open paid unsettled request, matching `content_version`, and a current-version review, and otherwise returns 409 for stale version or `review_required`. It computes the shared Wallet split from the locked `fee_stars`: Wallet-only commit records spends on the revision's Order and marks `payment_status` settled, while XTR or mixed funding creates a `paid_revision:<revisionId>` attempt and invoice with Wallet holds. Settling that subject locks the Revision Request, converts active holds to spends on its Order, marks the attempt and revision payment settled, and associates the payment event with the Order; replays cannot settle twice.

**Reason:** ticket-01 requires Paid Revision settlement only after Manager review of the current content version, a separate Paid Revision charge subject, shared Specification 03 funding rules (Telegram Stars only or maximum Wallet Credit plus Stars remainder), rechecking eligibility at checkout and settlement, and replay safety. A separate subject reuses the shared checkout, charge-deduplication, timing, and compensation paths without pretending the revision is an Order or installment; storing the reviewed content version ties review approval to exact content so stale reviews cannot authorize payment, and converting holds into spends on the revision's Order preserves original funding provenance for later refunds. The review gate, funding choice, separate subject, and no-double-settlement requirements are confirmed by the specification and ticket; the review fields, outcome names, and hold conversion are inferred from the implementation and tests.

**Rejected alternatives (inferred):** settle before review or reuse `final_payment:<orderId>` / the Order's installments for revision fees, or treat any prior review as sufficient after content changes. Pre-review settlement would charge for work the Manager has not accepted, reusing Order subjects would confuse revision fees with installments and risk duplicate settlement, and ignoring content version would let changed instructions proceed on an outdated approval.

## Confirmation requires current-version review and payment, consumes the Free Revision, and starts the 96-hour deadline

**Id:** b338271e-8f6d-4c17-b7f1-436fdec668ab
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-05.md; dev/tickets/spec-05/ticket-01.md; dev/system-design.md; src/manager-dashboard.ts; src/private-drf.ts; tests/tdd/spec-05-ticket-01-test-05.ts; tests/tdd/spec-05-ticket-01-test-06.ts; commits 91a6c10, 58e1a4d, bd59e0f, 39c3c77
**Revisit when:** Confirmation guards, Free Revision consumption semantics, revision deadline, or Customer/Manager revision projections change

Manager `POST /managers/revision-requests/:id/confirm` locks the Revision Request and requires it to remain open, the expected `content_version` to match, `reviewed_content_version` to equal the current content version, and a paid request to have settled payment; otherwise it returns 409 (`review_required` or `payment_required`). On success it sets status `confirmed`, `confirmed_at`, and `due_at` to confirmation plus 96 hours, and writes a `revision_confirm:<id>` audit row. A Free Revision submitted inside the window stays free even when review and confirmation occur after the cutoff, and confirmation is the transition that consumes its reservation. Customer Order detail and Manager Order detail expose each request's kind, locked fee, content version, payment status, confirmation time, and due time.

**Reason:** spec-05 and ticket-01 require confirmation after current-version review and, for Paid Revisions, settled payment; locking content, consuming the reserved Free Revision at confirmation, starting the four-day deadline from confirmation rather than submission, keeping a timely submission free across late confirmation, and surfacing status and deadline through authorized reads. Separating submission-time reservation from confirmation-time consumption implements the ticket's rule that a declined or withdrawn request releases entitlement while a confirmed one keeps it, and anchoring `due_at` to `confirmed_at` measures Manager turnaround from the agreed work. The guards, deadline, late-confirmation freedom, and read fields are confirmed by the specification and ticket; the row-lock transaction, outcome strings, and projection shape are inferred from the implementation and tests.

**Rejected alternatives (inferred):** compute the 96-hour deadline from submission, consume or charge the Free Revision at submission, or allow confirmation with a stale or missing review. Submission-anchored deadlines would penalize Customers for review time, submission-time consumption would lose the entitlement on declined or withdrawn requests, and stale confirmation could apply work against outdated instructions.

## Pre-confirmation edits version content, invalidate review and active attempts, and retain settled fees

**Id:** 3a99960c-927b-4f51-926c-d8fb8ac93893
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-05.md; dev/tickets/spec-05/ticket-02.md; dev/system-design.md; src/private-drf.ts; src/manager-dashboard.ts; tests/tdd/spec-05-ticket-02-test-01.ts; tests/tdd/spec-05-ticket-02-test-02.ts; tests/tdd/spec-05-ticket-02-test-03.ts; commits a422159, 6b6ff11, e6b8a54
**Revisit when:** Revision edit lifecycle, content-version checks, checkout or settlement invalidation, or confirmation locking change

`POST /private/v1/revision-requests` accepts `edit-revision-request` from the owning verified Customer in a private chat and locks the Revision Request row. Only an `open` request is editable: confirmed or otherwise closed requests return 409, as do mismatched `content_version` values. A valid edit sets `content` from the request body, increments `content_version`, clears `reviewed_content_version`, replaces the request's `revision_files` row when a validated DOCX is supplied, and preserves `submitted_at`, `kind`, and locked `fee_stars`. It invalidates any active `paid_revision:<revisionId>` settlement attempt and releases its active Wallet holds, while an already settled fee remains on the same Revision Request. After an edit, review and confirmation against an older content version or without a current-version review return 409, and checkout refuses to open another attempt for a settled Paid Revision; confirmation locks content against later edits.

**Reason:** spec-05 and ticket-02 require edits before confirmation to preserve the original submission time, Free Revision reservation, and locked fee while keeping Manager review and settlement tied to the current content version. Clearing the reviewed version and checking `content_version` prevents a stale review or confirmation from applying outdated instructions, and confirming locks the content the Manager agreed to. Separating unsettled attempts from settled fees follows the ticket: an unpaid attempt is invalidated and its hold released because payment must be re-approved after re-review, whereas an already settled fee stays on the same request with fresh review and no new payment so the Customer is not charged twice. Edit versioning, review invalidation, settled-fee retention, and stale-action rejection are confirmed by the specification and ticket; the row lock, outcome strings, single-row file replacement, and active-attempt invalidation details are inferred from the implementation and tests.

**Rejected alternatives (inferred):** require a new Revision Request or refund-and-recharge after payment, keep prior review valid across edits, allow edits after confirmation, or leave the old review and active checkout attempt in place. Refund-and-recharge would charge or delay a Customer whose fee already settled, keeping review would let Managers confirm outdated instructions, post-confirmation edits would alter locked work, and an untouched active attempt could settle stale pre-edit instructions.

## Revision DOCX attachments are validated from bytes and served only through the owning Revision Request

**Id:** 1b2df9cf-789f-4b57-b11e-24a1d1af7eca
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-05.md; dev/tickets/spec-05/ticket-02.md; dev/specs/spec-04.md; src/private-drf.ts; src/manager-dashboard.ts; tests/tdd/spec-05-ticket-02-test-01.ts; commits a422159, 6b6ff11
**Revisit when:** Private file validation rules, accepted revision attachment types, or file access routes change

At submission and edit, private DRF accepts an optional Telegram document descriptor, downloads its bytes with the bot token, and runs the shared `validateSourceFile` checks (20 MB cap applied to actual bytes and declared size, content validation rather than trusting filename or MIME type), rejecting content whose validated type is not DOCX with 422 before changing content version or releasing holds. Accepted files are stored in `revision_files` keyed by `revision_request_id` with content type, byte length, and Telegram file ID; Customer and Manager Order detail expose only `id`, `content_type`, and `byte_length`, never the Telegram reference. Authorized Managers retrieve bytes through `/managers/revision-requests/:revisionRequestId/files/:fileId`, which requires a live `fulfilment` session, matches both the Revision Request and file IDs, downloads from Telegram at request time, audits `revision_file_access`, and returns 404 for mismatched owners or generic Order/public file routes.

**Reason:** ticket-02 applies the spec-04 private file rules to revision attachments and restricts access to owning Customers and authorized Managers, while spec-05 limits revision attachments to text or validated DOCX. Reusing `validateSourceFile` keeps the size cap, declared-size check, and package validation consistent with other private uploads, while the explicit DOCX-only check rejects PDFs that the shared validator would otherwise accept for intake. A revision-scoped table and route keep revision files separate from original Order files, prevent file-ID-only access across revision ownership boundaries, and mirror the audited at-request-time Telegram download used for Order files without persisting temporary download paths. The DOCX-only rule, 20 MB validation, metadata-only projections, and Manager-only authenticated retrieval are confirmed by the specification and ticket; the table shape, route path, and audit reason are inferred from the implementation and tests.

**Rejected alternatives (inferred):** reuse `order_files` for revision attachments, trust the Telegram MIME type or filename, store a temporary Telegram download path, or serve revision files through a generic or public file route. Sharing `order_files` would conflate revised instructions with original Order attachments and their ownership checks, trusting metadata would accept spoofed or malformed files, storing temporary paths would persist soon-to-expire references, and a generic route would bypass Revision Request ownership and access audit.

## Late charges for non-active revision attempts compensate against the owning Order

**Id:** caa8c668-d4ef-47ff-8111-3a497b45cb49
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-05.md; dev/tickets/spec-05/ticket-02.md; dev/specs/spec-03.md; src/private-drf.ts; tests/tdd/spec-05-ticket-02-test-01.ts; tests/tdd/spec-05-ticket-02-test-02.ts; tests/tdd/spec-05-ticket-02-test-03.ts; commits 0e78ad3, 561f8ec, 77347c5, e6b8a54
**Revisit when:** Non-Deposit settlement attempt statuses, compensation routing, or Order-scoped refund projections change

On `successful_payment` ingestion, a matching XTR charge for a settlement attempt whose status is anything other than `active`—including an attempt invalidated by a Revision Request edit or an attempt already marked settled—is recorded as compensation rather than settling the subject: it creates a `requested` refund request with a `pending` refund attempt and marks the payment event `compensation_recorded`. For `paid_revision:<revisionId>` attempts, the refund request's `order_id` is resolved from `revision_requests.order_id`; `final_payment:<orderId>` continues to take its Order ID from the subject. The revised Revision Request's content, payment status, and Wallet holds remain unchanged by the late charge, and Customer Order reads plus authorized Manager `/managers/refunds?orderId=...` reads expose the pending refund.

**Reason:** spec-05 and ticket-02 require a later verified charge for an attempt affected by an edit to go through the shared compensation rules without applying it to the revised request. After a settled-fee edit the old attempt is no longer `active` (it is settled rather than invalidated), so checking only for `invalidated` would silently drop a late charge instead of refunding it; treating every non-active attempt as compensation preserves the no-double-charge rule for both invalidated and settled attempts. Associating the compensation refund with the owning Order lets the Customer and authorized Managers see the pending refund through existing Order-scoped refund projections without inventing a revision-specific refund view. The compensation behavior, owning-Order visibility, and unchanged revised request are confirmed by the ticket and tests; the `status !== active` predicate, outcome names, and Order lookup are inferred from the implementation.

**Rejected alternatives (inferred):** apply the late charge to the current revision or reopen settlement, compensate only `invalidated` attempts, or leave revision compensation detached from any Order. Applying it would double-charge or settle a request that still requires review, compensating only invalidated attempts would lose charges arriving after a settled-fee edit, and a detached refund would be invisible to Order-scoped Customer and Manager reads.
