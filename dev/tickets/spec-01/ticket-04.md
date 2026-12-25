# 04: Transfer access with incumbent approval

**What to build:** Let a Customer switch Telegram accounts with approval from the incumbent private chat. Sharing a matching phone on a new account must not grant access by itself.

**Blocked by:** 02 — Verify a Customer’s phone.

**Status:** ready-for-agent

- [ ] A valid self-contact with a matching normalized phone on an unlinked account opens a pending transfer. Responses to the new chat disclose neither prior account existence nor Customer data; the incumbent keeps access until approval commits.
- [ ] Only the incumbent linked private chat can approve the exact pending association. The opaque approval expires at 15 minutes, is single-use, and cannot be reused for a different association. Identical mutation replay returns the recorded outcome without a second transfer.
- [ ] Approval activates the new association, revokes the old association, and makes its callbacks and unpaid attempts ineligible in one atomic transition. Old actor requests and stale callbacks cannot authorize an action after commit. Bind later commerce attempts to this access contract rather than implementing settlement in this ticket.
- [ ] Preserve original payer and destination evidence for effects already in flight. Do not reinterpret them as effects for the new Telegram account.
- [ ] TypeScript/Vitest exercises the webhook and private interface against local PostgreSQL: wrong approver or chat, wrong pending association, approval just before and exactly at expiry, concurrent or replayed approval, and old/new access after commit.
