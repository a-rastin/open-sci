# Refunds

## Refund decisions require the refund-decisions permission, fresh MFA, and redacted audit

**Id:** 64a74b92-ffd8-4ae4-9cfc-95966646d143
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-04.md; dev/system-design.md; src/manager-dashboard.ts; tests/tdd/spec-03-ticket-04-test-01.ts; tests/tdd/spec-03-ticket-04-test-03.ts; commits eb55def, 727453b, aa26eb1
**Revisit when:** Manager permissions, MFA policy, or audit redaction rules change

`POST /managers/refund-decisions` is the authorized Manager refund interface. It requires an authenticated session, CSRF token, the `refund-decisions` permission, the current TOTP, and the expected Order `version`. A missing or stale TOTP, missing permission, or CSRF mismatch returns 403; a stale Order version returns 409; malformed fields return 422; and denied attempts create no refund request, refund attempt, audit entry, or Telegram call. Every accepted refund request, retry, or manual resolution increments the Order version and writes one `audit_entries` row with the Manager, role `refund`, Order target, reason, and time, never the Telegram charge ID, payer ID, phone number, or workload credential.

**Reason:** ticket-04 requires a named refund decision with the appropriate permission, fresh MFA, and expected version, and requires redacted audit entries for refund instructions and manual resolution; the design requires fresh MFA for refund decisions. Fresh TOTP binds a high-risk money movement to a current proof of possession rather than any live session, optimistic versioning rejects stale or replayed decisions, and a redacted audit records who decided what and why without copying raw payment identifiers or credentials. The permission, MFA, expected-version, and redaction requirements are confirmed by the ticket, specification, and design; the field-level checks and audit shape are inferred from the implementation and tests.

**Rejected alternatives (inferred):** rely on the TOTP check from Manager sign-in instead of requiring fresh MFA per refund decision, or store raw Telegram charge and payer identifiers in the audit trail. Reusing sign-in MFA lets a long-lived session issue refunds without a present second factor, and raw identifiers in audit duplicate sensitive payment references the ticket requires redacting.

## Full XTR refunds target the original payer and charge once, never partially or as Wallet Credit

**Id:** bbaa9908-d79e-4f9c-8470-f0a58eb604f6
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-04.md; dev/system-architecture.md; dev/system-design.md; src/manager-dashboard.ts; tests/tdd/spec-03-ticket-04-test-01.ts; tests/tdd/spec-03-ticket-04-test-03.ts; tests/tdd/spec-03-ticket-04-test-04.ts; commits 7f41e07, eb55def, 1c6df1d, aa26eb1
**Revisit when:** partial XTR refunds enter scope, the Telegram refund API changes, or Deposit charge selection changes

`refund-deposit` takes no amount and selects the settled successful Telegram payment for the Deposit. A non-empty amount is rejected with 422, and an Order with no settled XTR charge, including a Wallet-only Deposit, is rejected with 409. The refund uses the stored payment event's original `payer_telegram_id` and `telegram_charge_id`, so after an account transfer it still refunds the original payer. A second attempt for the same `telegram_charge_id` is refused even with a fresh Order version, and competing full-refund decisions carrying the same expected version resolve under the Order row lock to exactly one success and one 409. A mixed Deposit's full XTR refund refunds only its XTR charge; its settled Wallet portion remains independently refundable.

**Reason:** spec-03 and ticket-04 require an XTR refund to select either the full charge or no XTR, always against the original payer and charge ID, and require that concurrent or replayed decisions cannot over-refund; the specification places partial XTR refunds out of scope and forbids converting Wallet Credit to XTR. The original payer is stored on the payment event because the active Telegram association can change while the charge still belongs to the account that paid it, and the per-charge guard enforces one external refund per Telegram charge ID. The selection, full-only, original-payer, and no-conversion requirements are confirmed by the specification, architecture, and ticket; the charge lookup, coalesced amount, and per-charge guard are inferred from the implementation and tests.

**Rejected alternatives (inferred):** refund a partial XTR amount, refund the current account holder instead of the original payer, or allow another refund attempt for a previously attempted charge after a fresh version. Partial XTR is explicitly out of scope and cannot be substituted with converted Wallet Credit, the current holder may not be the payer after a transfer, and permitting a second attempt on the same charge risks a duplicate external refund.

## Refund attempts persist before Telegram and ambiguous outcomes require audited resolution

**Id:** 3df38c06-1ddf-4e2b-a6da-8cc4215b01fb
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-04.md; dev/system-architecture.md; dev/system-design.md; src/manager-dashboard.ts; tests/tdd/spec-03-ticket-04-test-01.ts; tests/tdd/spec-03-ticket-04-test-03.ts; commits 727453b, aa26eb1
**Revisit when:** background scheduling or retry in Specification 06, or Telegram refund response handling, changes

`refund-deposit` and `retry-refund` commit the refund request in `requested` status and a `pending` attempt with its charge, payer, and amount, plus the audit entry, before calling Telegram `refundStarPayment`, and they close the transaction before the network call so no database lock is held across it. A successful `ok` response marks the request and attempt `confirmed` with retained evidence. A non-ok response marks them `failed` with the response evidence and returns 502. A thrown call or network failure marks them `in_review` with ambiguous evidence and returns 503. A `failed` request can be retried through `retry-refund`, which records a new pending attempt against the same request, charge, and original payer; an `in_review` request refuses retry until `resolve-refund` records an audited `failed` or `confirmed` resolution, and no automatic resend occurs.

**Reason:** spec-03, ticket-04, the architecture, and the design require persisting each outgoing refund before calling Telegram, retaining outcome evidence, retrying confirmed failures, and routing timeout or ambiguous effects to review with Telegram evidence or audited resolution before another attempt. A timeout is not proof the external call failed, so treating it as failed and retrying could refund twice, while treating it as confirmed could falsely report money returned; holding a transaction open during the network call would couple database locks to external latency. Persistence-before-call, evidence retention, retry only after confirmed failure, and no automatic resend are confirmed by the sources; the request/attempt table and status field shape are inferred from the implementation and tests.

**Rejected alternatives (inferred):** call Telegram inside the opening transaction and update status under the same lock, automatically retry ambiguous outcomes, or record every non-success as a confirmed failure. Holding locks across the external call serializes database access behind network latency; automatic retry of ambiguous outcomes can double-refund; and classifying ambiguity as failure loses the distinction the review path needs.

## Refund outcomes stay separate from Order state and customer status omits raw Telegram identifiers

**Id:** d9acfff4-df62-4c58-93f8-a45b7f4a0097
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-04.md; dev/system-design.md; src/manager-dashboard.ts; src/private-drf.ts; tests/tdd/spec-03-ticket-04-test-01.ts; tests/tdd/spec-03-ticket-04-test-03.ts; tests/tdd/spec-03-ticket-04-test-04.ts; commits 727453b, aa26eb1
**Revisit when:** Order status presentation, the refund status model, or Customer payment-history privacy requirements change

Refund requests carry their own `requested`, `confirmed`, `failed`, and `in_review` statuses, and refund actions never change Order status such as `awaiting_manager_acceptance`. The Manager read view `GET /managers/refunds` returns the Order and refund requests with attempts and evidence, while `/private/v1/orders/status` returns only the order's ID and status plus its refunds' ID and status to the active associated Customer who owns that Order, with no charge ID, payer ID, evidence, or phone/actor identifiers. The Customer status read requires a private chat matching the actor and an active association.

**Reason:** ticket-04 requires requested, confirmed, failed, and in-review refund outcomes to be shown separately from Order state because a decision alone is not proof money returned, and requires Customer-facing status not to expose raw Telegram charge or payer identifiers; the design likewise warns that `cancelled` is not evidence a refund succeeded. Separate status records prevent a Manager's decision or an Order rejection from being mistaken for a completed refund, while the customer projection omits payment references and evidence that are neither needed nor safe to disclose. The separation, status vocabulary, and redaction requirements are confirmed by the specification, design, and ticket; the endpoint and response shape are inferred from the implementation and tests.

**Rejected alternatives (inferred):** encode refund outcomes into Order status, or include raw Telegram charge, payer, and evidence fields in Customer-facing status. Conflating the lifecycles makes an Order decision look like proof of refund and loses the distinction between failed and ambiguous outcomes; exposing raw identifiers to Customers leaks payment references the ticket explicitly forbids and evidence may contain sensitive external response data.

## Compensation requests refund a matched stale XTR charge to the original payer; mismatches go to review

**Id:** d7ef9b7d-7dd9-4eab-95ef-e81ef7af6fd6
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-05.md; dev/system-design.md; src/private-drf.ts; tests/tdd/spec-03-ticket-05-test-03.ts; tests/tdd/spec-03-ticket-05-test-04.ts; tests/tdd/spec-03-ticket-05-test-05.ts; tests/tdd/spec-03-ticket-05-test-07.ts; commits d9e792a, 1ab687f, 6327d82, 77c278a, db587ae
**Revisit when:** compensation execution and reconciliation land, refund request storage changes, or XTR partial refunds enter scope

For a verified successful charge that cannot apply, the ingestion path matches the reported charge against the payload's settlement attempt: only an `xtr` attempt whose recorded payer Telegram ID equals the event actor and whose amount equals the reported total is unambiguously matched. A matched stale or revoked attempt—an already invalidated attempt, an expired Deposit draft, or an inactive Deposit payer association—records a `refund_requests` row with status `requested` and `order_id` set when the attempt subject names `final_payment:<orderId>` (otherwise null) plus a `pending` `refund_attempts` row carrying the Telegram charge ID, original payer, and full XTR amount, marks the payment event `compensation_recorded`, and returns 200 without consuming or granting Wallet Credit or creating an Order. A charge that resolves to an attempt but fails that match marks the event `review_recorded` with no refund request or attempt; a payload with no attempt keeps `not_applicable`. A replay of the same Telegram charge ID returns `duplicate` and adds no second refund request or review entry.

**Reason:** ticket-05 requires a verified charge that cannot apply to be recorded and, when unambiguously matched, to create a full XTR refund request to the original payer without consuming Wallet Credit or creating an Order, while mismatches go to review and replays do not duplicate requests. Full XTR refunds cannot be partial or converted into Wallet Credit, and refunding a payer or amount that does not match the attempt could send money to the wrong account or refund the wrong sum; preserving mismatches for review leaves evidence for resolution instead of silently refunding or dropping the charge. Making `order_id` nullable lets a compensation request exist before any Order while reusing refund request and attempt records; recording a pending request rather than calling Telegram in ingestion follows the design's persist-before-external-call and later scheduling ownership (the scheduling split is inferred). The unambiguous-match, full-charge, original-payer, replay, and mismatch-review requirements are confirmed by the specification, ticket, and design; the schema reuse and outcome names are inferred from the implementation and tests.

**Rejected alternatives (inferred):** compensate through Wallet Credit or a Wallet grant, refund any payload-matched charge regardless of amount or payer, drop mismatched charges, or create a placeholder Order to attach the refund. Wallet compensation converts an external charge into internal credit and contradicts the no-conversion rule, mismatched refunds risk paying the wrong amount or person, and dropping evidence or inventing an Order hides the charge or creates a false Order lifecycle entry.

**Related:** [Refund attempts persist before Telegram and ambiguous outcomes require audited resolution](#refund-attempts-persist-before-telegram-and-ambiguous-outcomes-require-audited-resolution); [A late verified charge after Customer Cancellation is compensated against the coupled Order without reopening it](customer-cancellation.md#a-late-verified-charge-after-customer-cancellation-is-compensated-against-the-cancelled-order-without-reopening-it)

## Telegram reconciliation confirms in-review refunds from evidence and flags mismatches without resending

**Id:** 90aa7688-4122-4605-8bb6-e960fdb04ef8
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-06.md; dev/system-design.md; src/manager-dashboard.ts; src/private-drf.ts; tests/tdd/spec-03-ticket-06-test-02.ts; tests/tdd/spec-03-ticket-06-test-05.ts; commits 19ed572, 19e4620, 39cf8a9, 6b64d0c, e89cc19, 153b214
**Revisit when:** refund scheduling or retry in Specification 06, the Telegram refund transaction shape, or Manager resolution of review items changes

During `/managers/payment-reconciliation`, Star Transactions entries with no `source` and `receiver.type === "user"` are treated as outgoing refund evidence when they carry a charge ID, positive safe-integer amount, and payer Telegram ID. A single `refund_attempts` row still `in_review` whose `refund_requests` row is also `in_review` and matches charge ID, payer, and amount is updated in a transaction to `confirmed` with structured evidence; an amount mismatch against an existing attempt upserts a `reconciliation_review_items` row keyed `refund_mismatch:<chargeId>` with `in_review` status and evidence. The scan never calls `refundStarPayment`, adds no Wallet Credit, and leaves unmatched or ambiguous refund attempts `in_review`. The GET review projection includes `refund_ambiguous` for in-review attempts and `refund_mismatch` items, while repeated scans and a later `refunded_payment` update leave the same confirmed outcome and item counts unchanged.

**Reason:** ticket-06 requires matched refund evidence to update the existing refund outcome without a second external refund or duplicate Wallet Credit, and requires unresolved mismatches and ambiguous effects to appear in the Manager review interface without automatic resend; a timeout or missing webhook alone never proves a refund succeeded or failed. Confirming the existing attempt rather than creating another request preserves one external refund per charge; requiring charge ID, payer, amount, and unique in-review match prevents confirming the wrong refund; persisting mismatches in a keyed review table keeps repeated scans idempotent while retaining evidence. These requirements and the no-resend rule are confirmed by the specification, ticket, and design; the matching shape, evidence payload, and review table are inferred from the implementation and tests.

**Rejected alternatives (inferred):** treat a timed-out refund as failed and retry or as succeeded automatically, create a new refund request or Wallet grant when ledger evidence appears, or confirm any outgoing transaction sharing only the charge ID. Retrying or resending risks a duplicate external refund; evidence of a refund should resolve the existing attempt, not duplicate credit; ignoring payer or amount could mark the wrong refund confirmed.
