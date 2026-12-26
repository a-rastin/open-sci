# Private staging

## Source uploads are validated from bytes under a bounded DOCX expansion limit

**Id:** 6e217531-0e0f-4885-b34c-f688dfb8e957
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-02.md; dev/system-design.md §5; dev/tickets/spec-02/ticket-05.md; src/private-drf.ts; src/telegram-webhook.ts; tests/tdd/spec-02-ticket-05-test-01.ts; tests/tdd/spec-02-ticket-05-test-02.ts; tests/tdd/spec-02-ticket-05-test-03.ts; tests/tdd/spec-02-ticket-05-test-04.ts; tests/tdd/spec-02-ticket-05-test-05.ts; tests/tdd/spec-02-ticket-05-test-09.ts; tests/tdd/spec-02-ticket-05-test-10.ts; commits 83d3962, 11829ae, a71e6c8, 2186b2b
**Revisit when:** accepted source formats, size limits, or validation checks change, or a real document parser replaces the signature checks

The webhook forwards only the Telegram document descriptor, and private DRF downloads the file with the bot token, stopping the stream at 20 MB. At the `source_document` step it rejects empty or over-cap bytes, any message or `getFile` declared `file_size` above 20 MB, and content that is not a valid PDF or DOCX despite its name or MIME type. PDF requires `%PDF-`, no `/Encrypt`, and a valid xref/trailer/object layout. DOCX requires a ZIP central directory containing `[Content_Types].xml` and `word/document.xml`, rejects encrypted entries, names that are absolute, contain `..`, backslashes, or NUL, compression methods other than store/deflate, and bounds total expanded bytes at 4 × 20 MB. Accepted draft answers store only `staged_id`, `content_type`, and `byte_length`.

**Reason:** ticket and design require the cap against actual bytes and available declared length, content validation rather than trusting extension or MIME, and rejection of malformed, encrypted, or unsafe packages including unbounded expansion. The specific signature checks, required package entries, and 4× expanded-size bound are inferred from the implementation and tests; rejecting even a small file whose Telegram metadata declares more than 20 MB follows the explicit "actual bytes as well as available declared length" requirement.

**Rejected alternative (inferred):** trust the Telegram MIME type and filename, or accept the upload before unzipping. Rejected because a spoofed type would otherwise pass, and an encrypted, malformed, path-traversing, or zip-bomb DOCX would be staged instead of rejected.

## Source downloads happen outside the transaction and the draft is rechecked before staging

**Id:** ce16ba2a-4ae4-4bdf-8cd4-8f951cca489c
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-02.md; dev/tickets/spec-02/ticket-05.md; src/private-drf.ts; tests/tdd/spec-02-ticket-05-test-07.ts; commit 83d3962
**Revisit when:** file downloads become asynchronous or offloaded, or draft state checks move

Before downloading, private DRF checks active association, draft ownership, expiry, version, and that the step is `source_document`. After download and validation, it opens the answer transaction, reserves the idempotency key whose request hash includes the file descriptor metadata, rechecks the same association, draft, expiry, version, and step, and only then inserts the staged file row and advances the draft. An upload whose draft expires while Telegram is serving the file leaves the stale draft unadvanced and nothing staged; a clean retry on a fresh draft succeeds.

**Reason:** ticket requires file acceptance to recheck actor, step/version, and deadline after staging. Downloading outside the transaction avoids holding a database transaction and locks across network I/O, and the transactional recheck closes the race where the draft expires, changes version or step, or is discarded during the download. The pre-download/outside split and inclusion of file metadata in the request hash are inferred; the post-staging recheck is confirmed by the ticket.

**Rejected alternative (inferred):** wrap the Telegram download in the answer transaction, or trust the pre-download snapshot. The first holds database locks across external network latency; the second would advance an expired draft, as the expiry-during-download test demonstrates.

## Discard and expiry delete staged bytes in the transaction and the sweep handles orphans

**Id:** 427cb096-b451-4e4a-be5a-d75c12451eb5
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-02.md; dev/system-design.md §5, §8; dev/tickets/spec-02/ticket-05.md; dev/tickets/spec-02/ticket-06.md; src/private-drf.ts; tests/tdd/spec-02-ticket-05-test-01.ts; tests/tdd/spec-02-ticket-05-test-06.ts; tests/tdd/spec-02-ticket-06-test-05.ts; tests/tdd/spec-02-ticket-05-test-08.ts; commits 83d3962, f78d86a, 4b5bba2, 684caef
**Revisit when:** staged files move to external object or filesystem storage, or cleanup workers take over deletion

Staged source and comment bytes live in `staged_files` rows keyed by draft and customer with content type, byte length, and bytes. Discard and expiry delete those rows in the same transaction that removes the draft and records `draft_cleanup` work. Replacing an expired draft during `start-intake` follows the same rule: within the start transaction it records `draft_cleanup` for the replaced draft and deletes that draft's `staged_files` rows before deleting the draft. The periodic `sweep-due-work` also deletes staged rows of expired drafts, finds remaining rows whose draft is gone or that no accepted file answer (`source_document`, `comments`, and the other file-answer steps) references by `staged_id`, deletes them, and records `staged_file_cleanup` work carrying only work, draft, and customer IDs. Files referenced by an active draft's accepted file answer remain, so a retry stays usable; the Customer's original Telegram message is never deleted.

**Reason:** ticket requires immediate revocation with physical cleanup durably scheduled in the same transaction and insists queue loss cannot make a file usable or prevent eventual cleanup. Deleting the bytes at discard/expiry time closes the usability window immediately while leaving pending work for workers; the orphan sweep recovers staged rows left by a failed or stale transition that never reached an accepted answer. Replacing an expired draft is another expiry removal, so it cleans staged source and comment uploads in the start transaction as ticket-06 requires editing uploads to share the same staging and cleanup rules. The database storage, orphan predicate, and separate work kind are inferred; immediate revocation, queue-outage independence, and no archive copy before Deposit are confirmed by the ticket and design.

**Rejected alternative (inferred):** leave staged bytes until a queued worker deletes them, or rely on the orphan sweep to delete staged rows after an expired draft is replaced. Queue failure or a delayed sweep would keep a revoked file usable or retained, and replacement would omit the durable cleanup work item; deleting every staged row for a draft during the sweep without checking the accepted answer would instead remove a retried file that the current answer references.

## Staging storage differs from the VPS staging design

**Id:** 9f735f2c-236a-48a1-abab-c12436100d65
**Type:** undefined — storage-location decision not recorded
**Status:** open
**Evidence:** unknown
**Source:** dev/tickets/spec-02/ticket-05.md; dev/system-design.md §5, §8, §11; src/private-drf.ts; tests/tdd/spec-02-ticket-05-test-01.ts; tests/tdd/spec-02-ticket-05-test-06.ts
**Revisit when:** staging storage is confirmed or production storage diverges from the local seam

Ticket 05 and the system design describe restricted VPS staging with streamed I/O, disk-use caps, and off-host backup of pending file staging separately from PostgreSQL. The current TypeScript implementation stores staged bytes in PostgreSQL `staged_files` rows (PGlite locally), and its tests assert on those rows.

**Reason:** no source records whether this table is the TypeScript seam's local stand-in for restricted VPS staging, as PGlite stands in for PostgreSQL, or whether production storage is expected to hold staged bytes in the database. The difference is open rather than resolved.

**Rejected alternative:** unknown. Next step: confirm the intended production staging storage and reconcile the system design or implementation.

## SAV study-data validation accepts standard dictionary metadata records

**Id:** 737cc958-3df3-4643-88a1-564d168ac979
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-02.md; dev/tickets/spec-02/ticket-07.md; src/private-drf.ts; tests/tdd/spec-02-ticket-07-test-07.ts; tests/tdd/spec-02-ticket-07-test-09.ts; commits ce1d0fb, 4be760b, 3b4e7e9, 9c05c01
**Revisit when:** accepted study-data formats change, the SAV contract gains compression/encoding handling beyond the dictionary walk, or a real SAV parser replaces the signature checks

Study-data validation recognizes a SAV file by its `$FL2` header, confirms a valid little- or big-endian layout, positive nominal case size, and compression 0–3, then walks the dictionary records from offset 176 to the type 999 terminator. Type 2 variable records keep their type, label, and missing-value bounds; standard type 7 extension records (such as the subtype 20 UTF-8 character-encoding record) are skipped after checking non-negative size/count and staying within the bytes; standard type 6 document records are skipped after checking a non-negative line count and staying within the bytes. A terminator with no variables or a truncated trailing case block is rejected.

**Reason:** the specification and ticket-07 require CSV/XLSX/SAV study data to be validated from bytes and reject malformed or spoofed files, while real SPSS SAV exports carry standard extension and document metadata records before the dictionary terminator. Skipping those records lets valid SPSS files through, and validating their declared sizes before skipping keeps a truncated or negative-length record from advancing the draft. The format checks, record skipping, and bounds are inferred from the implementation and tests; requiring valid CSV/XLSX/SAV study data and rejecting malformed content are confirmed by the specification and ticket.

**Rejected alternative (inferred):** accept only type 2 variable records and type 999, the previous behavior, or trust the `$FL2` header and accept any remaining records. The first rejects valid SPSS files that include character-encoding or document records; the second would let malformed, truncated, or spoofed payloads pass as study data.
