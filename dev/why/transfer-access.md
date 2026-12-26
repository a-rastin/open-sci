# Transfer access

## Pending transfer replies are indistinguishable from fresh phone verification

**Id:** d677ab87-af37-48f3-a8c3-264cbfc35acb
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** dev/specs/spec-01.md; dev/tickets/spec-01/ticket-04.md; tests/tdd/spec-01-ticket-04-test-01.ts; tests/tdd/spec-01-ticket-04-test-07.ts; src/telegram-webhook.ts; commits 5671be6, c911fc4
**Revisit when:** ownership-disclosure rules or the transfer-request flow change

When an unlinked Telegram account shares a phone already owned by a Customer, the bot sends the same Persian success text as for an unowned phone and creates a pending transfer. The private DRF response remains 202 `transfer_pending` with an opaque approval token available only to the bot, and discloses no prior account, Customer ID, phone, or credential.

**Reason:** a distinct "transfer pending" message would reveal that a prior account exists for the shared phone, violating the ticket requirement that responses to the new chat disclose neither prior account existence nor Customer data. The status code and outcome still let the bot and backend route the transfer while the claiming user sees only ordinary verification success.

**Rejected alternative:** tell the new chat that a transfer awaits incumbent approval (the initial implementation). Rejected because it discloses the existence of an incumbent account and contradicts the non-disclosure requirement.

## Transfer approval revalidates the target and supersedes sibling tokens atomically

**Id:** cc9d0674-deda-482f-84d8-020e60a0141b
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/tickets/spec-01/ticket-04.md; src/private-drf.ts; tests/tdd/spec-01-ticket-04-test-04.ts; tests/tdd/spec-01-ticket-04-test-05.ts; commits c2d8780, 07b3d70
**Revisit when:** transfer approval rules or association history change

In one transaction, approval verifies that the pending token matches the actor's current active association, is unexpired, and targets an account not actively linked to another Customer; it then revokes the incumbent association, activates the new one, invalidates other pending tokens for the same Customer and incumbent, and marks the approval token used. A token retired this way stays rejected even if the original incumbent later re-links, and an account already linked elsewhere is never reassigned.

**Reason:** a pending approval is created against a snapshot of associations; before approval the target can become linked to another Customer and the incumbent can transfer away and back. Revalidating at commit time and retiring sibling tokens atomically ensures only the exact currently authorized pending association can move access and that an old request cannot be revived later. The ticket specifies the exact association, single use, and atomic transition; the target conflict and sibling invalidation are inferred from the implementation and tests.

**Rejected alternative:** validate only when the pending transfer is requested, or leave sibling tokens pending until they expire. Rejected because account linking can change before approval and a token issued before a transfer could be reused once the original actor re-links, bypassing fresh approval from the current incumbent.

## Commerce attempts snapshot access evidence and become ineligible on transfer

**Id:** 7011e91d-4979-4bdd-9485-c75fba8b7a86
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** dev/specs/spec-01.md; dev/tickets/spec-01/ticket-04.md; src/private-drf.ts; tests/tdd/spec-01-ticket-04-test-08.ts; commit d6a26cb
**Revisit when:** settlement, attempt lifecycle, or transfer revocation rules change

Opening a commerce attempt requires an active Customer association and records the Customer, payer Telegram ID, and destination chat ID on the attempt when it is opened. Approving a transfer marks unpaid attempts of the revoked association ineligible while leaving their recorded payer and destination untouched; later attempts bind to the new association with fresh evidence, and already-paid effects are not reclassified to the new Telegram account.

**Reason:** the ticket requires transfer to invalidate unpaid attempts and callbacks while preserving original payer and destination evidence for effects already in flight instead of reinterpreting them as effects for the new account. Snapshotting the evidence when the attempt opens makes that preservation explicit rather than deriving payer and destination from whichever association is active later.

**Rejected alternative:** resolve payer and destination from the Customer's currently active association at settlement time, or rewrite attempt ownership on transfer. Rejected because it would attribute an in-flight effect to the new Telegram account and lose the evidence needed to settle or audit it.

## Transfer approval invalidates open settlement attempts and releases their holds

**Id:** cec787b8-ba68-410e-af27-3d211f1c3a85
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-05.md; dev/system-design.md; src/private-drf.ts; src/manager-dashboard.ts; tests/tdd/spec-03-ticket-05-test-01.ts; commits 8f90950, 718bf2b
**Revisit when:** transfer approval stops revoking the incumbent association atomically, or other payment resources become bound to the old payer

Both transfer approval paths—Customer incumbent approval and Manager approval—revoke the incumbent association and, in the same transaction, invalidate active `settlement_attempts` for the Customer and revoked payer Telegram ID while releasing their active `wallet_holds`. Attempt rows stay with their original payer and amount for later compensation; a pending transfer approval is still atomic with superseding sibling tokens.

**Reason:** ticket-05 requires account transfers to be safe when Telegram later reports a successful Deposit approved under the revoked payer. Once the association is gone that payer cannot settle, so invalidating the attempt and releasing its hold frees the Customer's held Wallet Credit and closes settlement eligibility; retaining the attempt preserves the original payer evidence so a late matched charge can be refunded instead of creating an Order or attributing the charge to the new account. The invalidation and release requirement is confirmed by the ticket and design; covering both approval paths and releasing holds before marking attempts invalidated is inferred from the implementation and tests.

**Rejected alternatives (inferred):** rely only on the settlement-time association recheck, delete the attempt, or re-attribute it to the new Telegram account. Waiting for settlement leaves held Wallet Credit locked after the transfer, deletion loses the payer and charge correlation needed for compensation, and re-attribution charges the new account for the old payer's approval.

**Related:** [Commerce attempts snapshot access evidence and become ineligible on transfer](#commerce-attempts-snapshot-access-evidence-and-become-ineligible-on-transfer)
