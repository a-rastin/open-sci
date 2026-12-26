# Referral rewards

## Referral Reward is awarded at first successful delivery from net customer funding

**Id:** 500591da-20d9-449c-9e2c-1991da53c7c5
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-04.md; dev/tickets/spec-04/ticket-08.md; dev/system-design.md; src/private-drf.ts; src/manager-dashboard.ts; tests/tdd/spec-04-ticket-08-test-01.ts; tests/tdd/spec-04-ticket-08-test-02.ts; tests/tdd/spec-04-ticket-08-test-04.ts; tests/tdd/spec-04-ticket-08-test-05.ts; commits 213e635, 58fb5cb, 6db23e1, e58f301, 34da38c, 789f4da
**Revisit when:** delivery evidence, refund accounting, funding categories, or reward eligibility changes

Referral Reward evaluation runs inside the same transaction that records first successful delivery for the Order, after setting status `delivered` and freezing `first_delivered_at`, from both the normal delivery work completion and Manager resolution of an ambiguous delivery with matching Telegram evidence. It requires a frozen non-self referrer and both Deposit and Final Payment installments settled, and qualifies only when net direct XTR after confirmed refunds or consumed Wallet Top-Up credit after confirmed Wallet refunds remains positive. Gift Code or other promotional credit does not count as customer funding; a missing referrer or wholly promotional funding grants nothing. Archive upload, a pending or failed send, an unresolved ambiguous send, and revised Delivery do not invoke the grant.

**Reason:** spec-04 and ticket-08 require evaluating both settled installments and the frozen referrer in the transaction that records successful delivery and opens the Free Revision window, granting 100 Stars only when net direct XTR or consumed Top-Up credit remains positive, excluding wholly promotional Orders, and granting nothing for uploads, pending jobs, failures, or revisions. Placing evaluation in the delivery transaction ties reward eligibility to the same durable evidence that constitutes receipt, so a job or upload can never earn credit; netting confirmed refunds prevents rewarding money already returned and excluding promotional grants keeps the reward tied to customer-funded purchases. Counting both installments ensures the Order was fully paid, and granting on matched ambiguous-delivery evidence follows because that resolution establishes the same successful delivery. The transaction timing, funding tests, no-reward cases, and no-revision rule are confirmed by the specification and ticket; the shared helper, funding queries, and refund subtraction are inferred from the implementation and tests.

**Rejected alternatives (inferred):** grant when payment settles, when readiness is declared, or when any delivery job is queued; count gross XTR or all Wallet Credit including promotional grants; or claw back a granted reward after a later refund. Earlier or non-evidence triggers would reward unpaid or undelivered Orders, gross or promotional counting would reward non-customer funding, and clawback contradicts the ticket's rule that earned rewards survive later refunds.

## Each Order earns at most one 100-Star Referral Reward exposed without invitee identity

**Id:** a6819c04-81a8-495c-9a53-a83af1616a35
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-04.md; dev/tickets/spec-04/ticket-08.md; dev/system-design.md; src/private-drf.ts; src/manager-dashboard.ts; tests/tdd/spec-04-ticket-08-test-01.ts; tests/tdd/spec-04-ticket-08-test-02.ts; tests/tdd/spec-04-ticket-08-test-03.ts; commits d94b1eb, d949042, 58fb5cb, e58f301
**Revisit when:** Referral Reward amount, Wallet grant source categories, referral statistics shape, or Manager order-record fields change

A qualifying delivery inserts one `wallet_grants` row with source `referral_reward` and amount 100 for the frozen referrer Customer, plus one `referral_rewards` row keyed by `order_id` storing the referrer, referred Customer, amount, grant, and delivery time. Existing reward lookup and the Order-keyed row prevent a second grant on concurrent or replayed evidence, and later refunds leave the grant and reward untouched. Referral statistics count the referrer's recorded reward rows and sum their amount without exposing invitee identities. Manager Order detail exposes `referral_reward` beside `deliverables` and `delivery_attempts`, so archive upload, pending send, and successful delivery remain distinguishable.

**Reason:** ticket-08 requires exactly 100 Stars of Referral Reward credit once per Order on first successful delivery, at most one reward despite concurrent or replayed evidence, no clawback after a later refund, no reward on a revision, earnings visible through referral and Wallet reads without revealing invited Customers, and Manager records that distinguish upload, pending send, and delivery. Keying the reward by Order makes the database enforce the one-award rule independently of retries, while storing its Wallet grant under a dedicated source keeps earned credit distinguishable from Top-Up, Gift Code, and refund compensation. The amount, once-only rule, privacy constraint, and Manager distinction are confirmed by the specification and ticket; the row shape, source value, and statistics queries are inferred from the implementation and tests.

**Rejected alternatives (inferred):** create the grant without an Order-keyed reward record, derive rewards by scanning grants repeatedly, or include invitee identity in statistics. A bare grant cannot reliably prevent duplicate awards on replay, scanning grants blurs referral rewards with other credit sources, and exposing invitee identity violates the ticket's privacy requirement.
