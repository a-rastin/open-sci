# 05: Release the selected Deliverable and record receipt

**What to build:** Release the frozen ZIP after Final Payment and mark the Order delivered only on durable successful Telegram send evidence.

**Blocked by:** [04 — Validate the Deliverable and settle Final Payment](ticket-04.md).

**Status:** ready-for-agent

- [ ] Claim durable delivery work and persist the attempt before external I/O. Immediately before sending, recheck the paid Order, frozen package, and active authorized private chat. Send only that ZIP. Membership loss alone does not suppress a paid Deliverable. If the association changes in flight, preserve the original destination for reconciliation.
- [ ] Accept successful evidence only when it matches the intended Customer, attempt destination, and frozen package. Atomically freeze `first_delivered_at` and open the Free Revision window on first success. Calculate the exclusive close one calendar month later in `Asia/Tehran`, preserving local time and clamping month-end. Spec 05 owns Revision Requests.
- [ ] Keep archive registration, pending or in-flight delivery, failure or review, and successful delivery distinct. Blocked destinations, missing archive bytes, failures, and ambiguous sends leave the Order paid but not delivered; do not blindly resend an ambiguous attempt. Duplicate evidence never changes the first delivery instant. Ticket 06 adds Manager recovery.
- [ ] Use TypeScript/Vitest with controlled Telegram outcomes and time to verify the payment gate, correct package and destination, transfers before and during dispatch, unsuccessful and mismatched evidence, duplicates, and month-end timing. Release this flow with ticket 08 so first delivery cannot bypass Referral Reward evaluation.
