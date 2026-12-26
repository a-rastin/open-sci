# 04: Keep required notices on and manage optional reminders

**What to build:** Let authorized Managers configure optional reminders and inspect and recover notice attempts while required payment, readiness, and delivery notices stay enabled.

**Blocked by:** [03 — Resume durable work and resolve uncertain Telegram outcomes](ticket-03.md); [Spec 01 ticket 07 — Keep paid outcomes independent of channel membership](../spec-01/ticket-07.md).

**Status:** ready-for-agent

- [ ] Keep required payment, readiness, and delivery notices enabled even when optional reminders are turned off. Permit authorized Managers to change optional reminder settings through a named action and audit the change.
- [ ] Suppress optional reminders when channel membership cannot be verified. Required paid outcomes remain independent of channel membership, and notices go only to an authorized private destination.
- [ ] Use durable work and deduplication keys where possible. Show notice outcomes and attempts in Unfold, and let authorized Managers retry confirmed failures via the recovery rules. A notice outcome never establishes Deliverable release.
- [ ] Use TypeScript/Vitest through Manager settings and notice recovery with controlled Telegram outcomes. Verify denied settings changes, required notices remaining enabled, optional suppression, a confirmed failure and retry, and a notice success leaving the Deliverable's release status unchanged.
