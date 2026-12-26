# 06: Recover paid delivery without charging again

**What to build:** Let a Manager resolve blocked chats, uncertain sends, and lost archive files without changing the settled Final Payment or replacing the selected Deliverable.

**Blocked by:** [05 — Release the selected Deliverable and record receipt](ticket-05.md).

**Status:** ready-for-agent

- [ ] Show paid delivery problems in the Manager view. Retry known failures through a permissioned recovery action once archive or destination access is restored. Recheck the active authorized private chat before a new send, preserve earlier attempts, and do not charge again or enable another checkout.
- [ ] Resolve ambiguous sends with Telegram evidence or audited Manager resolution before another attempt. An expired lease or timeout alone cannot prove failure. Matching success evidence uses the first-delivery transition; an operator note alone cannot establish receipt.
- [ ] Require a checksum match to restore the frozen package and audit the repair. Reject any different ZIP even if structurally valid. Preserve the selected version and previous attempts and evidence; a failed repair leaves the paid Order recoverable.
- [ ] Use TypeScript/Vitest to verify blocked-chat recovery to the authorized destination, checksum mismatch and successful repair, and ambiguity without automatic resend. Observe delivery of the same package without a second payment.
