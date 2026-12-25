# 03: Route Persian shop commands and menu actions

**What to build:** Make each Persian entry point route to its intended shop destination after the appropriate checks. Publish the terms without implementing the downstream shop features.

**Blocked by:** 02 — Verify a Customer’s phone.

**Status:** ready-for-agent

- [ ] `/purchase`, `/subscriptions`, `/wallet`, `/price`, and the Invitation Link menu item route to their matching destinations. Command and menu equivalents resolve to the same destination; `/support` and `/paysupport` retain ticket 01’s behavior.
- [ ] `/terms` explains in Persian that confirmed documents are retained in the private archive while the shop operates, without promising indefinite Telegram retention or exposing an archive reference.
- [ ] Every interactive shop action rechecks membership, including callbacks and actions by a returning Customer with a purchase. Failed verification shows join instructions without Customer data. A verified member still needs an active association to access Customer-specific destinations.
- [ ] TypeScript/Vitest checks routing and denials through the webhook with controlled Telegram outcomes. Implement routing only: intake, prices, Order history, Wallet behavior, and Invitation Link attribution remain with their owning specifications.
