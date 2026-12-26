# Order intake

## Starting a service replaces the Customer's live Order Draft

**Id:** 83ee28db-4807-47c4-bf06-efb2b9ecff6a
**Type:** decision
**Status:** superseded
**Evidence:** inferred
**Source:** dev/specs/spec-02.md; dev/tickets/spec-02/ticket-02.md; dev/system-design.md §4; src/private-drf.ts; tests/tdd/spec-02-ticket-02-test-01.ts; tests/tdd/spec-02-ticket-02-test-02.ts; commits 4e1fc5a, 0c1601b
**Revisit when:** Customers need multiple concurrent drafts, or discarded drafts gain retention or history requirements

The specification and system design enforce one live Order Draft per Customer. On `start-intake`, the private DRF deletes any existing `order_drafts` rows for the Customer and inserts a new draft at version 1 in the same transaction; `read-intake` joins the active Customer association and assumes a single draft row. Starting intake from another service therefore replaces the previous draft rather than rejecting the request.

**Reason:** selecting a Research Service on `/purchase` is an explicit Customer action, so a leftover draft from an abandoned or mistaken intake must not block starting a new one. Replacing it in the start transaction preserves the one-live-draft invariant and keeps the single-row draft read unambiguous. The one-live-draft rule is confirmed by the specification; the delete-then-insert replacement mechanism is inferred from the implementation and tests.

**Rejected alternative (inferred):** reject a new start while an older draft exists, or retain multiple drafts and select the newest. Rejecting traps the Customer unless they first leave the flow through another command, and multiple drafts make the current intake ambiguous and conflict with the one-live-draft rule.

**Superseded by:** [Competing starts keep one live Order Draft](#competing-starts-keep-one-live-order-draft). A live draft is now rejected with 409 `conflict` rather than replaced; only an expired draft is replaced before periodic cleanup.

## Extra-details attachments are rejected without advancing the draft

**Id:** b7ce7c87-3eb1-48a1-8f36-ec92012f51d5
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-02.md; dev/tickets/spec-02/ticket-02.md; src/private-drf.ts; src/telegram-webhook.ts; tests/tdd/spec-02-ticket-02-test-05.ts; commit 442f9d5
**Revisit when:** other services in the same Draft lifecycle accept file uploads through private staging

At the `extra_details` step, Telegram documents and photos are rejected in Persian without calling the private DRF, leaving the draft step, version, and answers unchanged. The text answer is still limited to 500 words on the private DRF side, and optional extra details skip stores `null`.

**Reason:** extra details are text-only, and invalid input must neither discard the active draft nor consume its current step/version; answering with an attachment or its caption would accept material the step forbids, while advancing the draft would invalidate the Customer's recovery point. The text-only limit and rejected attachments are confirmed by the specification and ticket; the webhook interception that leaves the draft version untouched is inferred from the implementation and test. The webhook currently ignores documents and photos outside `extra_details`, which is scoped to this ticket's first intake path.

**Rejected alternative (inferred):** forward the attachment or its caption as an intake answer. Rejected because the step accepts text only and no private file staging exists for this flow yet.

**Related:** [Failed intake input re-renders the current step prompt](#failed-intake-input-re-renders-the-current-step-prompt) adds prompt re-rendering after this rejection.

## Competing starts keep one live Order Draft

**Id:** ab58adaf-9140-4e46-b66b-2aacc38fad05
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/ADR/ADR-001.md; dev/specs/spec-02.md; dev/tickets/spec-02/ticket-03.md; src/private-drf.ts; tests/tdd/spec-02-ticket-03-test-01.ts; tests/tdd/spec-02-ticket-03-test-02.ts; tests/tdd/spec-02-ticket-03-test-03.ts; commits 037778c, e4868e3
**Revisit when:** Customers may hold multiple concurrent drafts or need to replace a still-live draft by starting another service

A unique index on `order_drafts(customer_id)` enforces one row per Customer. `start-intake` returns 409 `conflict` while the existing draft has `expires_at > now`, and deletes and replaces a row once `expires_at <= now` even if the periodic sweep has not removed it. A concurrent insert that loses the unique-index race maps PostgreSQL error `23505` to 409 `conflict` rather than `dependency_unavailable`.

**Reason:** the previous delete-then-insert allowed two concurrent starts to delete nothing and both insert, leaving two drafts for one Customer. A database unique constraint plus rejecting a live duplicate guarantees at most one live draft under concurrency. An expired draft is already invalid under [ADR-001](../ADR/ADR-001.md), so letting a fresh start replace it before cleanup keeps the Customer able to restart without waiting for the sweep; rejecting any existing row until cleanup would block intake for an already-invalid draft. The one-live-draft requirement is confirmed by the specification and ticket; the unique index, conflict outcome, and `23505` mapping are inferred from the implementation and tests.

**Rejected alternative:** always delete and replace any existing draft (the previous behavior), which races into two rows. Also rejected: reject every existing draft regardless of expiry, which traps the Customer until the periodic sweep deletes an expired draft.

## Expiry and discard delete intake synchronously and defer only detached cleanup work

**Id:** 83eac41e-6635-4a2b-ad39-6a7f6ed036cb
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/ADR/ADR-001.md; dev/specs/spec-02.md; dev/system-design.md §4 and §8; dev/tickets/spec-02/ticket-03.md; src/private-drf.ts; src/telegram-webhook.ts; tests/tdd/spec-02-ticket-03-test-01.ts; tests/tdd/spec-02-ticket-03-test-03.ts; tests/tdd/spec-02-ticket-03-test-05.ts; commits 1c8f203, 2009d48, 97e0bbc, 16db2ff, eb5e700, bef7fee
**Revisit when:** payment reconciliation or file cleanup needs more than draft and Customer identifiers, or a real queue worker replaces the sweep response

Every draft read, answer, and offer selection rejects a draft at `now >= expires_at` with 409 `draft_expired` before version comparison, even when the row has not yet been swept; locking a Quote leaves `expires_at` one hour from `started_at`. An explicit outside command or menu action calls `discard-intake` before the destination proceeds, deleting the draft and its unconsumed Quote in the transaction and recording a `work_items` row (`kind = draft_cleanup`) carrying only the work, draft, and Customer IDs. `enqueueWork` is called after commit and its failure is ignored because the durable row remains pending for `sweep-due-work`, which also scans expired drafts itself, records cleanup work, deletes them, and returns pending work.

**Reason:** ADR-001 requires the draft invalid at the exact cutoff and explicit exit to discard before the action proceeds, so expiry cannot depend on when the sweep runs. Recording minimal cleanup work in the same transaction as deletion means a queue outage neither retains intake nor loses cleanup, and retaining only identifiers lets payment reconciliation or file cleanup reject a late charge without keeping bulk intake or Quote data. The cutoff, discard ordering, detached-reference constraint, and sweep-after-queue-failure requirement are confirmed by the specification and ticket; deleting synchronously, the `work_items` shape, and swallowing enqueue errors are inferred from the implementation and tests.

**Rejected alternative:** enforce expiry only when the sweep deletes rows, or delete drafts only from an asynchronous worker. Rejected because a late callback or answer could act during the delay and a queue outage would retain invalid intake. Also rejected: storing intake or Quote contents in the cleanup work item, which contradicts keeping only detached references.

## Stale callbacks leave intake untouched and re-render the authoritative step

**Id:** 924d5efe-39e7-49a1-9041-dc9c72d83c9d
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-02.md; dev/system-design.md §2; dev/tickets/spec-02/ticket-03.md; src/telegram-webhook.ts; tests/tdd/spec-02-ticket-03-test-04.ts; tests/tdd/spec-02-ticket-03-test-06.ts; commits 5186d22, 549ca96, 9608e06, 2c948d8
**Revisit when:** navigation hints move into server-side state or intake callback payloads change

Option and skip buttons embed their step (`intake:option:<step>:<index>`, `intake:skip:<step>`). On an intake callback the webhook reads the authoritative draft from private DRF and submits an answer only when the callback's step equals `draft.step`; a stale callback from an earlier step or a duplicate tap submits nothing and re-renders the Persian prompt for the current step. Invalid answers return 422 `invalid_answer` without advancing or discarding, and the bot keeps no navigation state of its own, so a fresh process recovers the current step from PostgreSQL.

**Reason:** Telegram inline buttons outlive the step that emitted them, and applying an option by index alone would answer the wrong step or advance twice. Tagging the step makes replay fail closed, while re-reading the draft and re-presenting its current prompt recovers a Customer whose transient navigation hints were lost without rewinding progress or extending expiry. The specification requires stale callbacks and invalid answers neither to discard nor advance and loss of Valkey navigation hints not to rewind drafts; the step-tagged payload and prompt fallback are inferred from the implementation and tests.

**Rejected alternative:** trust callback index alone (the previous behavior), which lets an old or duplicated button answer a later step. Also rejected: keep the current step in Valkey or process memory, which can be lost and is not authoritative, and discard the draft on a stale callback, which contradicts the requirement that mistaken or replayed input leaves the draft recoverable.

## Failed intake input re-renders the current step prompt

**Id:** 2c170b30-b7e1-453f-b155-54a4a3e8b443
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/user-requirements.md#shop-items; dev/specs/spec-02.md; dev/tickets/spec-02/ticket-04.md; dev/tickets/spec-02/ticket-05.md; src/telegram-webhook.ts; tests/tdd/spec-02-ticket-04-test-02.ts; tests/tdd/spec-02-ticket-04-test-03.ts; tests/tdd/spec-02-ticket-05-test-03.ts; tests/tdd/spec-02-ticket-05-test-04.ts; commits 963e422, ad7cebe, 83d3962
**Revisit when:** the webhook tracks per-Customer navigation state or intake prompts no longer carry inline option and skip buttons

When a current intake answer is rejected with 422 `invalid_answer` (for example a blank mandatory field, a skip on a mandatory field, an invalid option, or extra-details text over 500 words), the webhook re-sends the Persian prompt for the authoritative current step with its inline option or skip buttons instead of sending a generic invalid-answer message. When a document or photo is rejected at `extra_details`, it sends the Persian rejection message and then re-renders that same prompt with its skip button. A non-document message or invalid file upload at `source_document` likewise sends the Persian invalid-file message and re-renders the source-document prompt. The draft remains at the same step and version in all cases.

**Reason:** the next valid action is still the current step, and the prompt is the only place the Customer sees the option buttons and the explicit skip button; a bare error or rejection text leaves a Customer who sent an attachment with no visible skip action and relies on an older prompt remaining at hand. Re-rendering the authoritative prompt restores both the recovery point and the controls, matching the stale-callback recovery behavior, without advancing or discarding the draft. The requirement that bad input and attachments leave the Customer at the same step is confirmed by the specification and ticket; replacing the generic error text with prompt re-rendering, re-rendering after attachment rejection, and re-rendering after source-file rejection are inferred from the implementation and tests.

**Rejected alternative (inferred):** keep the generic reply and only acknowledge a rejected attachment in text. Rejected because the Customer would lose the visible option and skip controls for the step that is still active, especially after an attachment rejection at the optional extra-details step.

## Editing comments accept text, file, or both in one answer

**Id:** 636028b2-2637-40a9-b7ce-fcb9b91c1c2f
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/user-requirements.md#shop-items; dev/specs/spec-02.md; dev/tickets/spec-02/ticket-06.md; src/private-drf.ts; src/telegram-webhook.ts; tests/tdd/spec-02-ticket-06-test-01.ts; tests/tdd/spec-02-ticket-06-test-02.ts; tests/tdd/spec-02-ticket-06-test-03.ts; tests/tdd/spec-02-ticket-06-test-04.ts; commits 1cb7165, 48e29af, 5e137fb, 4908bee
**Revisit when:** comments can span multiple messages, or accepted answers stop carrying inline text alongside a staged file

Both editing services use `source_document`, `comments`, `extra_details`, and `price_offer` in order. At `comments`, the Customer may submit non-empty text, a PDF/DOCX upload, or an upload with caption text. The webhook forwards a Telegram document caption as `value` only when the draft is at `comments`; private DRF accepts text-only comments while still rejecting text-only answers at file-only steps, and stores an uploaded comment as `staged_id`, `content_type`, `byte_length`, plus `text` only when the supplied value is non-blank.

**Reason:** ticket-06 requires comments as non-empty text, a PDF/DOCX attachment, or both, and neither a missing comment nor an invalid attachment may satisfy the step. Keeping caption text beside the staged file preserves instructions the Customer attached to their document, while omitting a blank `text` keeps file-only and caption-bearing answers distinguishable. The allowed formats and retention are confirmed by the specification and ticket; the `comments` exemption from the file-only text rejection, caption forwarding, and optional `text` field are inferred from the implementation and tests.

**Rejected alternative (inferred):** accept comments only as a single modality (text or file, not both), or store only the staged file and discard a caption. Rejected because the ticket explicitly permits both together and discarding caption text would lose part of the Customer's comments.

## Draft discard, expiry, and replacement invalidate open Deposit attempts and release their Wallet holds

**Id:** bd6e134a-88d5-4330-8358-14b9f127b4b6
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-05.md; dev/system-design.md; src/private-drf.ts; tests/tdd/spec-03-ticket-05-test-01.ts; tests/tdd/spec-03-ticket-05-test-02.ts; commits 8f90950, 718bf2b
**Revisit when:** draft cleanup gains other attempt-backed payment resources, or stale-attempt evidence is moved out of `settlement_attempts`

`discard-intake`, the expiry sweep, and `start-intake` replacing an expired draft release active `wallet_holds` tied to the draft and mark its active `settlement_attempts` `invalidated` in the same transaction that removes the draft. Attempt rows and payment evidence remain as detached records; no intake, Quote, or Order is restored. Releasing holds restores the Customer's spendable Wallet Credit, while an invalidated attempt cannot settle a later Telegram success.

**Reason:** ticket-05 requires leaving intake or reaching the Order Draft cutoff to be safe even when Telegram reports a successful Deposit after pre-checkout approval. Active holds reduce spendable balance, so keeping them after the draft ends would lock Wallet Credit while still exposing a stale attempt to settlement; invalidating the attempt prevents that confirmation, and retaining its row with payer and amount lets a late charge be matched for compensation instead of reviving discarded intake or creating an Order. The release and invalidation requirement is confirmed by the specification, ticket, and design; the release-before-invalidate shape and retained detached evidence are inferred from the implementation and tests.

**Rejected alternatives (inferred):** delete attempt rows with the draft, or leave attempts active until a late success is rechecked against the missing draft. Deleting removes the correlation needed to compensate a verified charge, while leaving the attempt active keeps its holds locked and races with settlement instead of closing eligibility at the draft transition.

**Related:** [Expiry and discard delete intake synchronously and defer only detached cleanup work](#expiry-and-discard-delete-intake-synchronously-and-defer-only-detached-cleanup-work)
