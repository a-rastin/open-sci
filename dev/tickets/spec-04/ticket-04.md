# 04: Validate the Deliverable and settle Final Payment

**What to build:** Let a Manager make accepted work ready with a validated Deliverable, then let the Customer settle the locked Final Payment and see that delivery is pending.

**Blocked by:** [03 — Review, accept, or reject an Order](ticket-03.md).

**Status:** ready-for-agent

- [ ] Permissioned, versioned Unfold actions register a ZIP against its Order and explicitly select a registered version. The private Telegram archive owns the registered bytes; PostgreSQL records the association, version, checksum, and archive reference. Failed uploads do not register a version. Do not persist temporary Telegram download URLs.
- [ ] Require the exact package and members for the service: `proposal.zip` with `proposal.pdf`, `proposal.docx`, `slides.pdf`, `slides.html`; `thesis.zip` with `thesis.pdf`, `thesis.docx`, `slides.pdf`, `slides.html`; or `paper.zip` with `paper.pdf` and `paper.docx` only. Validate supported content and declared and actual sizes (20 MB cap per source file or ZIP). Reject missing or extra members, malformed or encrypted content, unsafe paths or links, and unbounded expansion. Do not render uploads or serve them publicly; send HTML slides only inside the ZIP.
- [ ] Mark ready only after Manager Acceptance and explicit selection of a validated, registered package. Freeze the selected version, preserve the due instant, enable only the locked Final Payment, and durably enqueue `پروپوزال شما آماده است!`, `پایان‌نامه شما آماده است!`, or `مقاله شما آماده است!` as appropriate. Readiness can be early; neither the due date nor an archive upload triggers it.
- [ ] Reuse Spec 03 checkout for XTR, Wallet-only, and mixed settlement, including eligibility, timing, deduplication, and compensation for verified stale charges. Commit Final Payment and pending delivery of the frozen version together. History shows payment settled and delivery pending, not delivered. Ticket 05 executes the send.
- [ ] Use TypeScript/Vitest through Unfold and Telegram/DRF to cover invalid and incomplete ZIPs, denied or stale actions, early readiness, notice selection, locked amounts, no checkout before readiness, no release before settlement, and one durable pending delivery after payment replay or failure to publish queue work.
