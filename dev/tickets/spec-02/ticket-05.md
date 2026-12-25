# 05: Quote article writing from a private source upload

**What to build:** Let a Customer supply a thesis or research-project source document, complete the Persian article-writing intake, and lock a Quote without retaining abandoned uploads.

**Blocked by:** [03 — Keep one live Order Draft and discard it on exit or expiry](ticket-03.md).

**Status:** ready-for-agent

- [ ] Require a PDF or DOCX source document and allow optional, text-only extra details of at most 500 words, in the [requirements’ order](../../user-requirements.md#shop-items). An invalid upload leaves the same step active; a valid source and completed intake permit a current selection to lock a Quote. Ticket 08 adds the Gift Code prompt.
- [ ] Validate files in restricted VPS staging before accepting the step. Enforce the 20 MB cap per file against actual bytes as well as available declared length; verify content rather than trusting extension or MIME labels. Reject malformed or encrypted documents and unsafe DOCX package entries, including unbounded expansion, per the [system design](../../system-design.md#5-persistent-records-and-invariants). File acceptance must still recheck actor, step/version, and deadline after staging.
- [ ] Never copy an unconfirmed draft file to the private Telegram archive or expose it on a public URL. Post-Deposit archive transfer belongs to [Specification 04](../../specs/spec-04.md).
- [ ] Discard or expiry immediately revokes file use and durably schedules physical cleanup in the same transaction. Retry deletion and sweep abandoned staging files, including uploads orphaned by a failed or stale transition. Queue loss cannot make the file usable or prevent eventual cleanup. A Customer’s original Telegram message is not deleted.
- [ ] TypeScript/Vitest drives article writing through private DRF with controlled Telegram file outcomes. Cover a valid upload to Quote, oversize bytes despite smaller metadata, spoofed type, malformed and encrypted input, file revocation, and cleanup recovery after queue interruption.
