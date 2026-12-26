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

**Narrowed by:** [Stale Deposit settlement uses post-lock time and records compensation instead of settling](#stale-deposit-settlement-uses-post-lock-time-and-records-compensation-instead-of-settling) — a matched stale Deposit charge now records `compensation_recorded` and a mismatched charge records `review_recorded` rather than `not_applicable`.

## Non-Deposit charge subjects share a 15-minute approval window and conditional settlement grace

**Id:** 0776eba0-63cc-4d14-a1d2-f6b586bdcc87
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-03.md; src/private-drf.ts; tests/tdd/spec-03-ticket-03-test-03.ts; tests/tdd/spec-03-ticket-03-test-04.ts; commits 5aa45a1, 7ef621b, 200dddf
**Revisit when:** settlement timing policy or the shared charge-subject interface changes

Top-Up, Final Payment, and Paid Revision attempts use one non-Deposit timing policy: new pre-checkout approval is allowed only within 15 minutes of attempt issuance, and an already approved attempt may settle through the additional five-minute grace only while the payer still has an active association and the attempt remains eligible; an unapproved attempt cannot use the grace window. A Deposit keeps the draft-expiry cap and cannot extend past the cutoff. While an approved active Top-Up is inside its approval-plus-grace window, starting another Top-Up returns 409 `conflict` and releases the start key, so no new invoice replaces an approved attempt during its settlement window.

**Reason:** spec-03 and ticket-03 require new approval to close after 15 minutes for non-Deposit subjects, an already approved attempt to settle through five additional minutes only while eligible, and no replacement invoice while an approved attempt may still settle. The grace window avoids failing a payment already approved near the deadline, while the replacement guard prevents producing a second charge for the same Top-Up during that window. The unified timing constants and the blocking query shape are inferred from the implementation and tests.

**Rejected alternatives (inferred):** apply the Deposit draft-expiry rule to every subject, keep approval open indefinitely, or allow a new Top-Up invoice while an approved attempt is settling. Non-Deposit subjects have no live draft cutoff, indefinite approval weakens time-bounded eligibility, and replacing an approved attempt could charge twice for one Top-Up.

## Non-Deposit settlement dispatches by charge subject and defers lifecycle guards to later specs

**Id:** 43670ca9-79f3-4fa9-8f0f-d9e5bf1e6e27
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-03.md; src/private-drf.ts; tests/tdd/spec-03-ticket-03-test-04.ts; commits 5aa45a1, 2f18bad
**Revisit when:** Specification 04 or 05 implements production Final Payment or Paid Revision lifecycle guards

The shared settlement path recognizes non-Deposit subjects after checking attempt state, payer, amount, active association, and timing: `topup:<attemptId>` grants Wallet Credit; `final_payment:<orderId>` requires an Order owned by the Customer and marks its outstanding Final Payment installment settled; `paid_revision:<...>` marks the attempt and payment event settled without a local Order or installment change. Any other subject or missing final-payment Order is recorded as `not_applicable`. Production readiness and lifecycle guards for Final Payment and Paid Revision remain with Specifications 04 and 05.

**Reason:** ticket-03 requires one settlement interface across Deposit, Top-Up, Final Payment, and Paid Revision and asks this ticket to verify non-Deposit timing with controlled eligibility while explicitly leaving production lifecycle guards to later specifications. Dispatching by subject keeps the existing single-charge settlement path rather than duplicating webhook ingestion, while marking unmatched targets `not_applicable` preserves the charge for compensation instead of crediting or ordering wrongly.

**Rejected alternatives (inferred):** implement Final Payment and Paid Revision lifecycle rules early inside this ticket, or add separate settlement endpoints per subject. Early guards would preempt Specifications 04 and 05, and separate endpoints would fragment charge deduplication, idempotency, and reconciliation evidence that the common settlement interface provides.

**Narrowed by:** [Final Payment reuses the shared checkout seam and commits pending delivery with settlement](#final-payment-reuses-the-shared-checkout-seam-and-commits-pending-delivery-with-settlement); [Verified stale Final Payment charges record compensation rather than being dropped](#verified-stale-final-payment-charges-record-compensation-rather-than-being-dropped) — Specification 04 ticket-04 now applies Final Payment readiness, settlement, and stale-charge guards; [Paid Revision settles only after current-version review under a separate charge subject](revision-requests.md#paid-revision-settles-only-after-current-version-review-under-a-separate-charge-subject) — Specification 05 ticket-01 now applies Paid Revision review, settlement, hold-to-spend conversion, and payment-event Order association guards.

## Final Payment reuses the shared checkout seam and commits pending delivery with settlement

**Id:** 1feeb702-f1db-43ff-b097-79e3df1b9c0e
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-04.md; dev/tickets/spec-04/ticket-04.md; dev/system-design.md; src/private-drf.ts; src/manager-dashboard.ts; tests/tdd/spec-04-ticket-04-test-03.ts; tests/tdd/spec-04-ticket-04-test-04.ts; tests/tdd/spec-04-ticket-04-test-07.ts; commits e53b9a9, 3301993, 1637203, 49cf35e, b598fac, acd2efc
**Revisit when:** Final Payment checkout shape, settlement transaction, delivery work contract, or queue publication changes

Checkout accepts either `draft_id` or `order_id` and never both; an Order-targeted checkout uses subject `final_payment:<orderId>`, requires the owning Customer, an Order in `awaiting_final_payment`, the expected version, and a positive safe-integer `final_payment_amount` from the locked Quote, and computes the spendable Wallet split. It refuses with 409 while an approved active attempt may settle. XTR or mixed funding issues an invoice and holds the Wallet portion; Wallet-only commit allocates the credit and settles in the same transaction. Settlement, whether from Wallet-only commit or a matched XTR payment event, updates the Order to `awaiting_delivery` with an incremented version, inserts Wallet spends, marks the outstanding Final Payment installment settled, and inserts one pending `delivery` work item for the Order. After commit, queue publication of the new work ID is best-effort: a publish failure is swallowed because the durable work remains pending for the periodic sweep. Payment and checkout replays apply once by existing keys and create no second pending delivery, and history shows payment settled with delivery pending rather than delivered.

**Reason:** specification 04, its ticket, and the design require reusing Specification 03 checkout for XTR, Wallet-only, and mixed settlement, enabling Final Payment only after readiness, committing settlement and pending delivery together, and producing one durable pending delivery despite payment replay or queue publish failure. Writing the delivery work row in the settlement transaction prevents a paid Order with no scheduled delivery, while best-effort publication lets payment acknowledgement succeed when the queue is temporarily unavailable and relies on the periodic sweep; keeping release in a separate work item preserves the distinction between settlement and delivery evidence. The checkout reuse, funding modes, atomic pending delivery, and replay safety are confirmed by the specification, design, and ticket; the shared endpoint switch, work-item shape, and swallowed publish failure are inferred from the implementation and tests.

**Rejected alternatives (inferred):** add a separate Final Payment checkout endpoint, publish delivery only through the queue without a durable row, or fail or roll back settlement when queue publication fails. A separate endpoint would fork split, eligibility, and deduplication behavior, queue-only delivery loses the work item on publish failure, and failing settlement after the payment committed would leave a charged Order without the pending delivery the design requires.

## Verified stale Final Payment charges record compensation rather than being dropped

**Id:** 5f63fd6c-9ac2-4b1b-8dae-bec4e1e66769
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-04.md; dev/tickets/spec-04/ticket-04.md; dev/system-design.md; src/private-drf.ts; tests/tdd/spec-04-ticket-04-test-05.ts; commits bd7b24d, 757d2f0
**Revisit when:** Non-Deposit late-charge policy, stale compensation triggers, or Final Payment attempt lifecycle changes

When a matched `final_payment:<orderId>` XTR charge arrives after the shared non-Deposit approval and grace windows, or after the payer's active association is gone, payment ingestion records `compensation_recorded` with a pending refund request and attempt for the original payer. It does not settle the Final Payment, transition the Order, consume Wallet holds, or create pending delivery, and replay adds no second compensation. Other non-Deposit subjects outside reconciliation still become `not_applicable`.

**Reason:** ticket-04 and the design require compensation for verified stale Final Payment charges, and the design requires any verified charge that cannot settle its intended subject to enter reconciliation or refund with its original payer instead of being dropped or spent. A stale Final Payment follows account-transfer or timing races on a real charge for an already-paid Order, so losing it would leave the Customer with no refund path; refusing to settle preserves Order eligibility and prevents unpaid release. The compensation requirement is confirmed by the specification, design, and ticket; applying it to the subject outside the reconciliation flag and preserving `not_applicable` for other subjects are inferred from the implementation and tests.

**Rejected alternatives (inferred):** mark a stale Final Payment `not_applicable`, settle it despite the window or revoked association, or consume its Wallet holds. Dropping a verified charge leaves real money without a refund record, late settlement bypasses the timing policy, and consuming holds would spend the Customer's credit without settling the obligation.

## Approved Deposit cannot be replaced during its settlement window

**Id:** 10433b74-9d9a-42cc-92e3-ace6498f9fa5
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-05.md; dev/system-design.md; src/private-drf.ts; tests/tdd/spec-03-ticket-05-test-02.ts; commits 19dc6f1, 718bf2b
**Revisit when:** checkout confirmation changes subjects, or Deposit attempts gain a timing window independent of draft expiry

`commit-checkout` returns 409 `conflict` and releases its commit idempotency key when the draft already has an active `settlement_attempts` row for `deposit:<draftId>` joined to an approved `pre_checkout_decisions` row. A Deposit attempt without an approved decision, or one already invalidated, does not trigger this guard; an expired draft still returns `draft_expired` before the guard runs. This blocks issuing or replacing a Deposit invoice while the approved attempt may still settle, and the draft cutoff never extends past its deadline.

**Reason:** ticket-05 and the design require that an approved Deposit cannot be replaced during its settlement window and never extend beyond draft cutoff, matching the existing non-Deposit replacement guard. Replacing the invoice after pre-checkout approval could produce a second charge for the same Deposit, while checking expiry and version first preserves their distinct outcomes. The requirement is confirmed by the specification, design, and ticket; the join query and guard placement are inferred from the implementation and tests.

**Rejected alternatives (inferred):** allow replacing an approved Deposit and rely on Telegram charge deduplication, block every active Deposit attempt even before approval, or apply the non-Deposit grace window to Deposits. Different invoices produce different charge IDs that can both be paid, blocking unapproved attempts would prevent reissuing an unapproved invoice, and Deposit eligibility is capped by the draft deadline.

## Stale Deposit settlement uses post-lock time and records compensation instead of settling

**Id:** 88fdc682-e12f-4b06-a866-6849e404b140
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-05.md; dev/system-design.md; src/private-drf.ts; tests/tdd/spec-03-ticket-05-test-02.ts; tests/tdd/spec-03-ticket-05-test-03.ts; tests/tdd/spec-03-ticket-05-test-06.ts; tests/tdd/spec-03-ticket-05-test-07.ts; commits d9e792a, 1ab687f, 77c278a, db587ae
**Revisit when:** settlement locking order changes, the transition clock source changes, or compensation moves to a separate reconciliation path

Payment-event ingestion locks the attempt row; a matched charge on an already-invalidated attempt is compensated immediately, while an active Deposit attempt then locks the draft row and only after those locks rechecks the active payer association and compares the handler's `now()` against `draft.expires_at`. A matched XTR charge whose attempt is `invalidated`, whose Deposit payer association is no longer active, or whose draft is at or past expiry records `compensation_recorded` on the payment event and returns 200 without creating an Order or installments, consuming a hold, spending Wallet Credit, deleting intake, or recreating a draft. Reading the transition time after lock acquisition makes a settlement that waited on the draft lock until exact expiry stale even if it acquired its attempt lock earlier.

**Reason:** ticket-05 and the design require settlement to race discard and exact expiry using database transition time after locks rather than webhook arrival, pre-checkout, or transaction-start time, and require a verified stale charge to enter compensation with its original payer rather than settle or vanish. A charge that happened after approval still represents real money, so the attempt cannot confirm an Order or consume held Wallet Credit once its draft ended or association was revoked, and the detached attempt remains sufficient to route compensation. The post-lock timing and compensation requirement are confirmed by the specification, ticket, and design; the exact lock order and outcome mapping are inferred from the implementation and tests.

**Rejected alternatives (inferred):** decide expiry from webhook or pre-checkout time, from the time before waiting on the draft lock, or mark stale Deposit successes `not_applicable` without recording compensation. Early timestamps let a lock-wait race settle after cutoff, and dropping the charge without a compensation record would leave a real Telegram payment with no refund path.

## Telegram reconciliation replays missed charges through normal ingestion and compensates stale ones

**Id:** 6018754a-399f-4bcb-9a48-7477f106e6ac
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-06.md; dev/system-design.md; src/manager-dashboard.ts; src/private-drf.ts; tests/tdd/spec-03-ticket-06-test-01.ts; tests/tdd/spec-03-ticket-06-test-03.ts; tests/tdd/spec-03-ticket-06-test-04.ts; tests/tdd/spec-03-ticket-06-test-05.ts; tests/tdd/spec-03-ticket-03-test-03.ts; tests/tdd/spec-03-ticket-03-test-04.ts; commits b1ebf78, 9da0ec0, 39cf8a9, 6b64d0c, 43e263d, 10c676a, e89cc19, 153b214, 95935c7
**Revisit when:** periodic reconciliation scheduling, the Telegram Star Transactions contract, or the non-Deposit late-webhook policy changes

An authenticated Manager with the `commerce` permission (and CSRF on POST) invokes `/managers/payment-reconciliation`. POST pages `getStarTransactions` in 100-entry pages until a short page and replays qualifying incoming transactions—user source, positive safe-integer amount, charge ID, payer ID, invoice payload—as synthetic `successful_payment` events into the existing private payment ingestion path through an in-process handler with a synthetic workload credential, `update_id: 0`, and `Idempotency-Key: 0:successful_payment`. The `telegram_charge_id` row remains the real deduplication key, so repeated scans and a later webhook cannot apply settlement or compensation twice, and the scan never calls `refundStarPayment`. A flagged `reconciliation: true` event routes a matched charge that is no longer eligible at scan time—including a stale non-Deposit attempt—to `compensation_recorded` with a pending `refund_requests`/`refund_attempts` row to the original payer instead of backdating settlement; the ordinary late-webhook path still records `not_applicable` outside the non-Deposit approval and grace windows. Mismatched charge evidence is persisted on `payment_events` as `review_recorded` with structured evidence. GET under the same permission returns `reconciliation_review_read` with `charge_unconfirmed` active attempts, `payment_mismatch` events, `refund_mismatch` items, and `refund_ambiguous` in-review refund attempts.

**Reason:** spec-03, ticket-06, and the design require reconciling missed charges with Telegram evidence, rechecking eligibility with the normal transition clock, compensating a verified stale charge instead of backdating settlement, and surfacing unresolved mismatches for Manager review without issuing another charge on a guess. Routing the ledger entry through the shared ingestion path keeps application, eligibility, charge-ID deduplication, and compensation rules identical to a native success, while paging ensures older charges are not missed and the in-process seam avoids duplicating settlement logic. The `reconciliation` flag scopes scan-time stale compensation without changing ordinary webhook expectations; the review projection also includes active attempts as unconfirmed rather than inferring failure from missing evidence. The requirements and stale-compensation behavior are confirmed by the specification, ticket, and design; the endpoint shape, page size, synthetic event envelope, and `reconciliation` flag are inferred from the implementation and tests.

**Rejected alternatives (inferred):** implement a separate reconciliation settlement path or call `refundStarPayment` during the scan, fetch only the first Star Transactions page, or settle a ledger charge at scan time or mark it `not_applicable`. A separate path risks diverging eligibility and deduplication rules; a direct refund on scan evidence is a guess before Manager review and audit; the first page can miss older charges during an outage; backdating confirms stale obligations, while `not_applicable` leaves a real payment with no refund path.
