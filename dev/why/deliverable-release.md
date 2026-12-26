# Deliverable release

## Deliverable packages are validated in-process and registered as immutable archive versions

**Id:** 1706f0d1-bb34-41bd-b42c-f0646e48441a
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-04.md; dev/tickets/spec-04/ticket-04.md; dev/system-design.md; src/manager-dashboard.ts; src/private-drf.ts; tests/tdd/spec-04-ticket-04-test-01.ts; tests/tdd/spec-04-ticket-04-test-06.ts; commits 40462a6, 0bc26e9, 50fd15b, fa0cc6b
**Revisit when:** Supported service packages, archive upload transport, or Deliverable validation limits change

`POST /managers/orders/:id/deliverables` requires an active Manager session, CSRF token, the `fulfilment` permission, and an expected Order version. It derives the exact required package and member set from the Order's service (`proposal.zip`, `thesis.zip`, or `paper.zip` with only the matching PDF, DOCX, and slide members), parses the ZIP central directory in-process within the 20 MB cap, and rejects missing or extra members, unsafe or duplicate names, symlinks, encrypted flags, non-store/deflate compression, truncated structures, wrong member content signatures, and total expansion beyond four times the file cap. It uploads the validated bytes to the configured private archive chat with Telegram `sendDocument` and accepts the upload only when the response confirms that chat ID and returns message and file IDs; then, under an Order row lock that rechecks status and version, it assigns the next version and stores the package name, SHA-256 checksum, archive reference, and audit row. Failed uploads or uploads accepted into another chat return 503 and register no version.

**Reason:** specification 04, its ticket, and the design require exact per-service package names and member sets, declared and actual size caps, rejection of malformed or encrypted content, unsafe paths and links, and unbounded expansion, no server rendering, the private archive as authority for registered bytes, no stored temporary download URLs, and no version for a failed upload. Parsing in-process with explicit limits checks structure before trusting lengths or extracting anything, reusing existing source validation keeps inner PDF and DOCX checks consistent with intake, and confirming the returned chat ID prevents recording an archive reference for bytes that landed elsewhere; rechecking the version after the network call prevents a concurrent Manager action from racing registration. Package rules, archive authority, no-temp-URL rule, and failed-upload behavior are confirmed by the specification, design, and ticket; parser limits, chat confirmation, and locking placement are inferred from the implementation and tests.

**Rejected alternatives (inferred):** extract with a shell utility or accept file extensions and member names without content checks, store Telegram's temporary download URL, or register a version before confirming upload. Unbounded extraction exposes archive traversal and expansion attacks, name-only checks accept corrupt or encrypted members, temporary URLs expire and the design forbids persisting them, and early registration would leave a package version whose bytes are not in the private archive.

## Readiness freezes an explicitly selected Deliverable version and enqueues the Persian notice

**Id:** 8075af75-6957-490f-af0e-dc7558d4ac3c
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-04.md; dev/tickets/spec-04/ticket-04.md; dev/system-design.md; src/manager-dashboard.ts; src/private-drf.ts; tests/tdd/spec-04-ticket-04-test-02.ts; tests/tdd/spec-04-ticket-04-test-06.ts; commits bb0a212, 59bc112, 50fd15b
**Revisit when:** Order fulfilment states, readiness notice wording, or Deliverable selection rules change

`POST /managers/orders/:id/ready` requires a live Manager session, CSRF token, `fulfilment` permission, expected Order version, and an explicit registered Deliverable version. Under the Order lock it accepts only an `in_progress` Order at the expected version, freezes `selected_deliverable_version`, moves to `awaiting_final_payment`, increments the version, records an `order_ready:<package>:v<version>` audit row, and enqueues a durable `readiness_notice` work item carrying the Customer and Order. The private work endpoint resolves the selected package to `پروپوزال شما آماده است!`, `پایان‌نامه شما آماده است!`, or `مقاله شما آماده است!`, sends it to the Customer's active linked private chat, and marks the work completed only after Telegram accepts; a missing token or send failure returns 503 with the work still pending. Neither the due instant nor an archive upload marks an Order ready.

**Reason:** specification 04, its ticket, and the design require readiness only after Manager Acceptance and explicit selection of a validated registered package, freezing that version, preserving the due instant, allowing early readiness, enqueueing the required Persian notice, and enabling only the locked Final Payment. Storing the notice as durable work means a failure or restart does not lose it, and completing only after a successful send keeps retry safe; tying readiness to the explicit action avoids due-date or upload side effects. The selection, freeze, notice, and trigger requirements are confirmed by the specification, design, and ticket; the work-item shape and completion-after-send behavior are inferred from the implementation and tests.

**Rejected alternatives (inferred):** derive readiness from `due_at` or archive registration, auto-select the newest registered version, or send the notice inline before returning from the Manager request. Automatic readiness would violate the design and enable payment without an explicit selection, latest-version selection would silently replace a Manager's choice, and inline sending couples the Manager action to Telegram latency and can lose the required notice on failure.
