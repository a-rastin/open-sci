# Delivery recovery

## Manager delivery recovery is a fresh-TOTP audited action that never recharges

**Id:** da46b84c-4278-40c7-b276-25cba60d7dd2
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/tickets/spec-04/ticket-06.md; dev/specs/spec-04.md; dev/system-design.md; src/manager-dashboard.ts; tests/tdd/spec-04-ticket-06-test-01.ts; tests/tdd/spec-04-ticket-06-test-03.ts; commits e35e6b1, 1dbfdb0, 3020fcb
**Revisit when:** Manager recovery authorization, fulfilment permissions, or paid delivery actions change

`POST /managers/orders/:id/delivery-recovery` requires a live Manager session, CSRF token, the `fulfilment` permission, the Manager's current TOTP, a non-blank reason, the expected Order version, and one action: `retry`, `repair-archive`, or `resolve-ambiguous`. Accepted actions bump the Order version and write an audit entry naming the Manager, `fulfilment` role, Order, action, and reason. Recovery never creates a payment attempt, enables another checkout, or changes `selected_deliverable_version`.

**Reason:** ticket 06 requires a permissioned recovery action that resolves blocked chats, uncertain sends, and lost archive files without changing the settled Final Payment or replacing the selected Deliverable, and the system design requires fresh MFA for Manager recovery decisions. The fresh TOTP, permission gate, reason, version check, and audit trail are confirmed by the ticket and design; the single endpoint, action set, and response outcomes are inferred from the implementation and tests.

**Rejected alternative (inferred):** let a normal authenticated Manager session edit Order, deliverable, or payment rows directly. Rejected because a long-lived session does not prove the present second factor, and direct edits would bypass version guards, audit entries, and attempt preservation.

## Retry schedules fresh delivery work only when known blockers are cleared

**Id:** 230608a7-ab17-46e8-807c-9a1ec30c1082
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/tickets/spec-04/ticket-06.md; dev/specs/spec-04.md; src/manager-dashboard.ts; src/private-drf.ts; tests/tdd/spec-04-ticket-06-test-01.ts; tests/tdd/spec-04-ticket-06-test-03.ts; tests/tdd/spec-04-ticket-06-test-06.ts; commits e35e6b1, 1dbfdb0, 3020fcb, b74a710
**Revisit when:** Paid delivery retry guards, work-item statuses, or archive reference storage change

`retry` locks the Order and schedules a new pending `delivery` work item only when the expected version matches, the Order is `awaiting_delivery` with a selected Deliverable version, Deposit and Final Payment are both settled, the selected Deliverable has a nonblank `archive_file_id`, an active association supplies a safe-integer Telegram destination, and no delivery work item is already `pending`, `in_progress`, or `review`. It inserts the work item, bumps the Order version, and audits `delivery_retry_scheduled:<reason>`; otherwise it returns 409 without sending. When the processor rejects delivery as blocked by missing archive bytes, destination, or eligibility, it marks the work item `failed` rather than leaving it `pending` or `in_progress`.

**Reason:** ticket 06 requires retrying known failures once archive or destination access is restored, rechecking the active authorized private chat before a new send, preserving earlier attempts, and never charging again or enabling another checkout. Leaving blocked work `pending`/`in_progress` would make the retry guard reject the very recovery it exists to allow, while blocking on unresolved `review` work prevents a second send while an earlier attempt might have reached the Customer. The no-recharge, restored-access, and recheck requirements are confirmed; the exact guard set, empty-string check, and status transition are inferred from the implementation and tests.

**Rejected alternative (inferred):** automatically re-enqueue blocked delivery work when the destination or archive returns, or allow retry while an ambiguous or in-flight work item remains. Rejected because automatic retry could duplicate an already-delivered paid package and an ambiguous send must be resolved and audited before another attempt.

## Ambiguous sends require Telegram evidence or audited Manager resolution

**Id:** 160e9e21-a9a9-422a-b325-4b19236b635f
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/tickets/spec-04/ticket-06.md; dev/specs/spec-04.md; dev/system-design.md; src/private-drf.ts; src/manager-dashboard.ts; tests/tdd/spec-04-ticket-06-test-02.ts; tests/tdd/spec-04-ticket-06-test-04.ts; tests/tdd/spec-04-ticket-06-test-05.ts; commits 1dbfdb0, 52e3c46, aa59910
**Revisit when:** Ambiguous delivery classification, Telegram evidence shape, or delivery-resolution transitions change

A delivery send becomes `review`/`delivery_review` (503) when Telegram times out, returns HTTP 408 or 504, or returns a non-OK response that is not a confirmed `ok:false`; only a confirmed Telegram `ok:false` records `failed`/`delivery_failed` (502). Retry returns 409 while review work exists. `resolve-ambiguous` requires `resolution` `delivered` or `not_delivered`, a reason, TOTP, and the expected version under an Order lock, and audits `ambiguous_delivery_resolved:<resolution>:<reason>`. `delivered` requires Telegram evidence (safe-integer message ID, private chat type, integer chat ID, nonblank document file ID) whose chat ID and file ID match an existing `review`/`in_flight` attempt's recorded destination and frozen archive file; then attempts become `succeeded`, work becomes `completed`, and the Order uses the same first-delivery transition (status `delivered`, coalesced `first_delivered_at` and `free_revision_closes_at` via the shared `addOneTehranMonth`). `not_delivered` marks attempts and work `failed` and bumps the version without marking the Order delivered, leaving a later retry possible. An operator note alone cannot establish receipt, and resolution never resends automatically.

**Reason:** ticket 06 requires resolving ambiguous sends with Telegram evidence or audited Manager resolution before another attempt, treating timeout or an expired lease as insufficient proof of failure, requiring more than an operator note to establish receipt, and using the first-delivery transition for matching success. Classifying gateway errors as `review` avoids recording failure when delivery may have occurred or resending without proof, reusing the automatic transition and shared Tehran month calculation keeps the Free Revision window identical to a confirmed direct send, and locking by Order version preserves attempt evidence and prevents racing with another transition. The ambiguity rules, evidence-or-resolution requirement, and first-delivery transition are confirmed; the exact HTTP status mapping, evidence JSON shape, and SQL transitions are inferred from the implementation and tests.

**Rejected alternative (inferred):** mark timeouts or gateway errors `failed` and let retry resend immediately, or accept a Manager note as proof of delivery. Rejected because an uncertain send may already have reached the Customer, making automatic or premature resend a duplicate paid package, and a note alone cannot establish receipt without matching Telegram evidence.

## Archive repair restores only the checksum-matched frozen package

**Id:** a37cb6f5-b083-4235-982e-ac4fdb6edcd6
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/tickets/spec-04/ticket-06.md; dev/specs/spec-04.md; src/manager-dashboard.ts; tests/tdd/spec-04-ticket-06-test-01.ts; tests/tdd/spec-04-ticket-06-test-06.ts; commits e35e6b1, 1dbfdb0
**Revisit when:** Deliverable archive references, package checksums, or archive upload transport change

`repair-archive` accepts only a file upload whose SHA-256 equals the selected Deliverable version's stored `checksum_sha256`; a different ZIP is rejected 422 before any upload even if structurally valid, and no repair audit entry is written. A matching upload goes to the configured private archive chat with Telegram `sendDocument` and is accepted only when the response confirms the archive chat ID and returns a message ID and nonblank file ID. Under the Order lock with the expected version it updates the archive file, message, and chat references only for the selected version, bumps the Order version, and audits `deliverable_repaired:<package>:v<version>:<reason>`; a validation or upload failure leaves the archive reference unchanged so the paid Order stays recoverable.

**Reason:** ticket 06 requires a checksum match to restore the frozen package and audit the repair, rejection of any different ZIP even if structurally valid, preservation of the selected version and previous attempts and evidence, and recoverability after a failed repair. The stored checksum is the only content identity of the already validated frozen version, so structure alone could substitute a different valid package; checking before upload and updating reference only after archive confirmation avoids pointing the frozen version at unconfirmed bytes. The checksum rule, rejection, preservation, and failed-repair recovery are confirmed; the upload response checks, lock placement, and audit format are inferred from the implementation and tests.

**Rejected alternative (inferred):** re-run structural ZIP validation and accept any valid package, register a replacement version, or update the archive reference before Telegram confirms the upload. Rejected because ticket 06 forbids substituting a different document, the selected version and prior attempts must remain attached to the paid Order, and an early update could record bytes that never landed in the archive.

## Manager Order detail derives delivery problems from current eligibility

**Id:** cfb590ca-8ba2-48c7-879a-57232dc24fa7
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/tickets/spec-04/ticket-06.md; src/manager-dashboard.ts; tests/tdd/spec-04-ticket-06-test-01.ts; tests/tdd/spec-04-ticket-06-test-03.ts; tests/tdd/spec-04-ticket-06-test-04.ts; tests/tdd/spec-04-ticket-06-test-06.ts; commits 3020fcb
**Revisit when:** Manager Order detail projection, delivery problem reasons, or delivery eligibility rules change

Manager Order detail returns every delivery attempt for the Order in creation order and a `delivery_problems` list computed on read: only for an `awaiting_delivery` Order with a selected version and both installments settled does it report `archive_unavailable` for a missing archive reference or `destination_unavailable` for no active association.

**Reason:** ticket 06 requires showing paid delivery problems in the Manager view so a Manager can see why recovery is blocked. Deriving the list from current deliverable and association rows means it clears as soon as repair or access restoration succeeds and avoids storing a separate problem record that could drift from the actual retry guards; attempts expose in-flight, failed, or review evidence for resolution. The Manager-view requirement is confirmed; the derived shape, conditions, and reason names are inferred from the implementation and tests.

**Rejected alternative (inferred):** persist problem rows or report problems for Orders whose installments are not both settled. Rejected because persisted flags can become stale relative to restored access or repaired archives, and unpaid Orders are not yet in paid delivery recovery.
