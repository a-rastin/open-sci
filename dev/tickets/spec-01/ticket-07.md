# 07: Keep paid outcomes independent of channel membership

**What to build:** Give later payment and delivery workflows distinct access rules for pre-checkout, authenticated Telegram outcomes, and paid sends. Leaving the channel must not prevent the shop from accounting for a charge or dispatching what the Customer paid for.

**Blocked by:** 04 — Transfer access with incumbent approval.

**Status:** ready-for-agent

- [ ] Pre-checkout is a distinct synchronous path: an unverified membership check or stale payer association is ineligible, and the path fails closed within Telegram’s ten-second response budget. Invoice validation and settlement remain with the owning specifications.
- [ ] The webhook routes authenticated successful-payment and refund events to the owning ingestion seam without a membership or current-association gate. Controlled tests show these events still reach that seam after a channel departure or transfer; unauthenticated events never reach it. Later specs own durable ingestion, acknowledgement, and reconciliation.
- [ ] The private destination interface resolves receipts and paid Deliverables to the current active linked private chat without consulting membership. Re-resolving before dispatch observes a transfer; a missing destination is unavailable, not a fallback to the revoked chat. In-flight effects retain their original evidence. Later specs own sends, parking, and retries.
- [ ] TypeScript/Vitest verifies the three paths through the webhook and authenticated Django interfaces, using controlled Telegram and no live payments or delivery. Outcomes and routine logs do not expose raw charge or private archive references.
