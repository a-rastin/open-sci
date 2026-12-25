# Order intake

## Starting a service replaces the Customer's live Order Draft

**Id:** 83ee28db-4807-47c4-bf06-efb2b9ecff6a
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-02.md; dev/tickets/spec-02/ticket-02.md; dev/system-design.md §4; src/private-drf.ts; tests/tdd/spec-02-ticket-02-test-01.ts; tests/tdd/spec-02-ticket-02-test-02.ts; commits 4e1fc5a, 0c1601b
**Revisit when:** Customers need multiple concurrent drafts, or discarded drafts gain retention or history requirements

The specification and system design enforce one live Order Draft per Customer. On `start-intake`, the private DRF deletes any existing `order_drafts` rows for the Customer and inserts a new draft at version 1 in the same transaction; `read-intake` joins the active Customer association and assumes a single draft row. Starting intake from another service therefore replaces the previous draft rather than rejecting the request.

**Reason:** selecting a Research Service on `/purchase` is an explicit Customer action, so a leftover draft from an abandoned or mistaken intake must not block starting a new one. Replacing it in the start transaction preserves the one-live-draft invariant and keeps the single-row draft read unambiguous. The one-live-draft rule is confirmed by the specification; the delete-then-insert replacement mechanism is inferred from the implementation and tests.

**Rejected alternative (inferred):** reject a new start while an older draft exists, or retain multiple drafts and select the newest. Rejecting traps the Customer unless they first leave the flow through another command, and multiple drafts make the current intake ambiguous and conflict with the one-live-draft rule.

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
