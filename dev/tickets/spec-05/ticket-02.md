# 02: Submit DOCX and edit before confirmation

**What to build:** Let a Customer submit a private DOCX or replace a Revision Request's text or file before confirmation. Keep Manager review and settlement tied to the right content.

**Blocked by:** [01 — Request and confirm Free and Paid Revisions](ticket-01.md); [Spec 03 ticket 06 — Reconcile payment and refund outcomes with Telegram](../spec-03/ticket-06.md).

**Status:** ready-for-agent

- [ ] Accept either text or a DOCX at submission and on replacement. Apply the [private file rules](../../specs/spec-04.md), including a 20 MB cap and validation of actual size and document type. Restrict file access to the owning Customer and authorized Managers; never expose private archive references.
- [ ] A valid edit increments the content version without changing the original submission time, Free Revision reservation, or locked fee. Invalidate prior review and reject stale Manager actions. If confirmation wins a concurrent edit, keep confirmed content unchanged.
- [ ] Invalidate any unsettled attempt on edit and release its Wallet hold. Reject stale pre-checkout and route a later verified charge through the shared compensation rules without applying it to the revised request.
- [ ] If the fee already settled, retain it on the same Revision Request. Require fresh Manager review before confirmation without opening a new payment attempt or spending again.
- [ ] Use TypeScript/Vitest at Customer edit, Manager review and confirmation, and settlement interfaces to cover text and DOCX replacement, invalid and oversized files, stale actions, edits before and after payment, late charges on invalidated attempts, and no recharge after re-review.
