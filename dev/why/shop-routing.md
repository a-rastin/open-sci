# Shop routing

## Active association gates only Customer-specific shop destinations

**Id:** cb1c54fd-90c7-4b1c-bf0f-2846eb9f5e88
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/tickets/spec-01/ticket-03.md; dev/specs/spec-01.md; tests/tdd/spec-01-ticket-03-test-01.ts; tests/tdd/spec-01-ticket-03-test-02.ts; commits 14ee3c6, e8e29e8
**Revisit when:** the shop destination set or Customer authorization rules change

Commands and menu callbacks resolve to the same destination. `/start`, `/purchase`, and the `shop` callback show the shop menu; `/price`/`prices` and `/terms` are available to any verified public-channel member; `/subscriptions`/`orders`, `/wallet`/`wallet`, and `referral` require an active Customer association checked through private DRF `/private/v1/customer-identity/authorize`. Every interactive action rechecks public-channel membership using the acting Telegram user, including callbacks, and a non-member or unassociated actor receives Persian join or verification instructions without Customer data.

**Reason:** the ticket requires a verified member to still need an active association for Customer-specific destinations, while the shop menu, prices, and terms are public shop information that should not require phone verification. Rechecking membership on every action prevents a callback or a returning Customer whose membership was revoked from bypassing the gate. The ticket states the association requirement; the exact destination split and callback recheck are inferred from the implementation and tests.

**Rejected alternative (inferred):** require an active association for every shop destination, or check membership only on the initial `/start`. Rejected because gating public prices and terms would block verified members who have not shared a phone, and a one-time check would let callbacks or later membership loss bypass the gate.

## Association check fails closed when configured but unauthenticated

**Id:** 3a550395-cfcf-47b4-9466-10e9d84f5921
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** commit 6e8c58a; src/telegram-webhook.ts; tests/tdd/spec-01-ticket-03-test-03.ts
**Revisit when:** private DRF configuration becomes mandatory or the bot gains another authorization path

When `privateDrfBaseUrl` is configured, the bot calls the authorize endpoint with the workload credential; a missing credential, failed request, non-200 response, or outcome other than `customer_active` denies Customer-specific destinations. When `privateDrfBaseUrl` is not configured, the association check is skipped and returns true, matching the existing verify-contact guard that only calls private DRF when the base URL is present.

**Reason:** a configured association check that cannot authenticate must not grant access to Customer-specific destinations, so a missing credential or failed call fails closed. Skipping the check when private DRF is not configured preserves the webhook configuration used by earlier tickets and tests; the asymmetry is inferred from commit 6e8c58a and the implementation.

**Rejected alternative:** return true when either the base URL or the credential is missing (the initial implementation). Rejected because a configured base URL with no credential cannot authenticate the check, so it must deny rather than treat the actor as associated.
