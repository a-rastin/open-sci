# 04: Deliver the revised package privately

**What to build:** Let an authorized Manager register and release a revised Deliverable for a confirmed Revision Request. Deliver it privately and close the request only once Telegram success is recorded.

**Blocked by:** [03 — Decline or withdraw before confirmation](ticket-03.md); [Spec 04 ticket 06 — Recover paid delivery without charging again](../spec-04/ticket-06.md); [Spec 04 ticket 08 — Grant one Referral Reward on a Qualifying Purchase](../spec-04/ticket-08.md).

**Status:** ready-for-agent

- [ ] Accept only the service's validated package under the [Spec 04 delivery rules](../../specs/spec-04.md). Register the version in the private archive, bind it to the confirmed Revision Request, and dispatch only that version to the authorized Customer destination.
- [ ] Apply the existing durable dispatch, retry, and recovery rules. Keep the request open if registration or send fails or the result is ambiguous; do not blindly resend or charge again. Require successful send evidence for the intended package and destination before closing the request.
- [ ] Close idempotently on successful send. Leave `first_delivered_at`, the original Free Revision window, and Referral Rewards unchanged.
- [ ] Use TypeScript/Vitest through Manager release and recovery and Customer delivery and history interfaces with controlled Telegram outcomes. Cover an invalid or mismatched package, unauthorized destination, recoverable failure, ambiguous send, and duplicate success. Verify that a successful revised delivery neither extends eligibility nor grants another reward.
