# 01: Enter the Persian shop

**What to build:** Let a Customer open the bot and see the Persian shop menu after a successful public-channel membership check, or see how to join if access cannot be verified.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] The public Telegram webhook checks the configured secret before parsing or acting on updates. Missing or wrong secrets cause no Telegram calls or shop state changes.
- [ ] For a private `/start`, Aiogram checks membership using the bot's public-channel administrator access. A verified member sees the six [Bot Items](../../user-requirements.md#bot-items) in the specified order, with two columns and an emoji per item. A nonmember, timeout, lookup error, or inability to verify gets Persian join instructions and no Customer data.
- [ ] `/support` responds only with `کاربر گرامی، برای ارتباط با پشتیبانی با آی‌دی زیر در تماس باشید: @open_science_admin`. The Support menu and `/paysupport` remain available without membership and expose no Customer or payment data. Support stays human-operated.
- [ ] TypeScript/Vitest exercises the public webhook with controlled Telegram outcomes, including leave-and-rejoin checks without caching a previous allow decision. Routine logs do not include the webhook secret or raw updates.
