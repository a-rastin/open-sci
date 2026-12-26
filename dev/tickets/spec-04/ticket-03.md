# 03: Review, accept, or reject an Order

**What to build:** Let a Manager review confirmed intake and either start the quoted delivery period by accepting the Order or reject it and refund the Deposit. Let a Customer correct a thesis-proposal title before acceptance.

**Blocked by:** [02 — Show confirmed Orders in Customer history](ticket-02.md); [Spec 02 ticket 06 — Quote proposal and thesis editing](../spec-02/ticket-06.md); [Spec 02 ticket 07 — Quote thesis writing with one findings source](../spec-02/ticket-07.md).

**Status:** ready-for-agent

- [ ] After Deposit settlement, transfer confirmed attachments from restricted staging to the private Telegram archive. Retry failures without losing staging; remove staging only after durable registration. Managers access intake and files through the owning Order under permission and audit, without public links or stored temporary Telegram download URLs.
- [ ] Named Unfold actions require the expected Order version and appropriate permissions. Accept only an Order awaiting Manager Acceptance with its required intake files available. Record acceptance and fix the due instant at acceptance plus quoted days × 24 hours. Show overdue separately; advancing the clock never marks work ready or changes Order state.
- [ ] The owning Customer can edit the validated title only on thesis-proposal-writing Orders awaiting acceptance. The edit advances the version; a race cannot overwrite the accepted title or let a Manager decide against stale intake.
- [ ] Reject only while awaiting acceptance. With the required refund permission and fresh MFA, record the decision and durably request a full Deposit refund to original sources using Spec 03 allocations. Keep the rejected Order and distinct refund outcome in history. Replays cannot refund twice.
- [ ] Use TypeScript/Vitest through Manager actions and Customer history with a controlled clock and Telegram adapter. Verify failed archive registration and retry, audited file access, edit/acceptance races, exact due time and overdue without readiness, and rejection with direct XTR, promotional and Top-Up Wallet Credit, and mixed funding.
