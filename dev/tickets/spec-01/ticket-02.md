# 02: Verify a Customer’s phone

**What to build:** Let a channel member share their own phone in the bot’s private chat and establish Customer access through Django. The bot must not trust a supplied Customer ID or Telegram username as identity.

**Blocked by:** 01 — Enter the Persian shop.

**Status:** ready-for-agent

- [ ] A private-chat, non-forwarded contact whose `contact.user_id` matches the Telegram actor establishes or returns the active Customer association. Reject group submissions, forwarded or mismatched contacts, typed numbers, usernames, and intake names as ownership evidence.
- [ ] Normalize parseable mobile numbers to E.164; accept Telegram's `+`-less form only when unambiguous. Real local PostgreSQL enforces one Customer per normalized phone and at most one active association per Telegram user, even for concurrent submissions. Until ticket 04, a competing account gets no association or Customer data.
- [ ] Aiogram uses an isolated workload credential on the private versioned DRF interface. Caddy does not publish the private routes. An absent or invalid credential, a Manager cookie, or a supplied Customer ID cannot authorize the call; Django derives access from the authenticated actor/chat context.
- [ ] Verification returns stable outcome codes. A bot mutation uses the update ID plus action as its idempotency key: identical replay returns the durable outcome without repeating the change, while use of the same key with different input returns a conflict. Apply per-Customer ingress limits and the [interface status codes](../../system-design.md#9-application-interfaces) where applicable.
- [ ] TypeScript/Vitest covers the webhook and authenticated Django interface, with a controlled Telegram adapter and real local PostgreSQL. Phone numbers, secrets, private file references, document contents, and direct charge references are absent from public responses and routine logs.
