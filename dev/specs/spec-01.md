---
name: spec-01
---

# Specification 01: Shop access and Customer identity

## Problem Statement

Customers need a Persian Telegram shop that recognizes them without exposing their Orders or files when they change Telegram accounts. Managers need separate, accountable access to operate the shop.

## Solution

Provide the Persian bot entry points, verify channel membership and Customer identity, and establish the authenticated interfaces used by later specifications.

## User Stories

1. As a Customer, I want Persian commands and a two-column menu with emoji, so that I can navigate the shop in Telegram.
2. As a Customer, I want a join prompt when the channel check fails, so that I know how to regain access.
3. As a returning Customer, I want the channel check applied after purchase too, so that access rules are consistent.
4. As a Customer, I want to verify my own number through a private Telegram chat, so that the shop can find my account without relying on my username.
5. As a Customer, I want to read the terms and find the human Support contact, so that I understand the shop's policies and know where to ask for help.
6. As a Customer who needs payment help, I want `/paysupport` to remain available if I leave the channel, so that I can get help with an existing charge.
7. As a Customer using a new Telegram account, I want the incumbent account to approve a transfer, so that my history is not handed over on the strength of a shared phone number alone.
8. As a Customer who lost access to the incumbent account, I want Support to review independent evidence, so that I have a recovery path without weakening ownership checks.
9. As a Customer who transfers access, I want previous callbacks and unpaid attempts invalidated, so that the old account cannot act on my behalf.
10. As a Customer, I want receipts and paid Deliverables sent to my active private chat even if I leave the channel, so that membership does not take away what I paid for.
11. As a Manager, I want named sign-in with MFA and operation-level permissions, so that each privileged action has an accountable actor.
12. As an operator, I want private bot-to-Django calls isolated from the public site, so that a browser session or supplied Customer ID cannot impersonate the bot.
13. As a Customer, I want my phone number, document contents, and payment references excluded from public responses and routine logs, so that using the shop does not expose those details.

## Implementation Decisions

- Use the [Bot Commands and Bot Items](../user-requirements.md#bot-commands) as the Persian-facing contract: `/start`, `/purchase`, `/subscriptions`, `/wallet`, `/support`, `/terms`, and `/price`, plus the invitation menu and `/paysupport`. `/support` only shows `کاربر گرامی، برای ارتباط با پشتیبانی با آی‌دی زیر در تماس باشید: @open_science_admin`. Support account and email are human-operated. Destination behavior is defined by the owning specifications; Invitation Link handling is in [Specification 04](spec-04.md).
- Aiogram checks membership for every interactive shop action using administrator access on the public channel; inability to verify fails closed. Keep the join instructions, Support contact, and `/paysupport` available without exposing Customer data. `/terms` must describe confirmed-document retention in the private archive. Preserve the distinction between an interactive gate, pre-checkout eligibility, and unconditional ingestion of authenticated successful-payment and refund events.
- `users` accepts only a private-chat contact whose `contact.user_id` matches the Telegram actor. Normalize parseable mobile numbers to E.164, allowing the Telegram form without `+` only when unambiguous. Enforce unique normalized phone ownership and at most one active association per Telegram user. Intake names, typed numbers, forwarded contacts, and usernames are not ownership evidence.
- A matching phone on an unlinked account opens a pending transfer without disclosing account existence or Customer data. Incumbent approval is bound to the exact pending association, expires after 15 minutes, and is single use. Alternatively, an authorized Manager with fresh MFA may approve after Support independently corroborates the claim; insufficient evidence leaves access unchanged. Transfer revokes the old association, callbacks, and unpaid attempts atomically. In-flight effects keep their original payer or destination evidence; workers recheck destination before dispatch.
- Managers authenticate independently using named Django accounts with password and TOTP; sessions expire after 30 minutes idle or eight hours total. Use secure HTTP-only cookies, CSRF protection, rate limits, and operator-assisted MFA recovery. Require fresh MFA for access recovery and refund decisions. Offboarding deactivates the account and revokes sessions. File access is permissioned through the owning Order or Revision Request.
- Establish the shared [application interface contracts](../system-design.md#9-application-interfaces): verify the Telegram webhook secret before acting, use an isolated credential for private versioned DRF, resolve authorization from the actor/chat context, and return stable outcome codes. Mutations carry idempotency keys and expected versions where applicable; identical replay returns the durable outcome, while reuse with different input fails. Bound list reads and mask resources outside the actor's view. Apply the design's status codes and per-Customer ingress limits.

## Testing Decisions

- Use TypeScript/Vitest through the Telegram-facing webhook and authenticated Django interfaces, with controlled Telegram membership and a real local PostgreSQL database for identity invariants. Test observable responses, visibility, and persisted access through those interfaces, not Aiogram handlers or Django model internals.
- Verify Persian menu and command routing, no data disclosure on failed checks or transfer, rejection of mismatched contacts, normalized-number collisions, exact expiry and replay of approvals, revocation on transfer and Manager offboarding, and public/private ingress separation. Later specs verify settlement and delivery across an account transfer or membership change.
- The repository has a naming scaffold but no existing executable behavioral tests to reuse. Follow the design's controlled Telegram seam; do not call live Telegram in automated tests.

## Out of Scope

A public storefront, an automated Support inbox, external payment providers, and granting control of a Customer account based solely on a newly shared phone number.

## Further Notes

Sources: [Requirements](../user-requirements.md), [identity and privacy design](../system-design.md#3-identity-privacy-and-access), and [architecture](../system-architecture.md). This specification has no specification prerequisites.
