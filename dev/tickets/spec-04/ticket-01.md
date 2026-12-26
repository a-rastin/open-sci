# 01: Share Invitation Links and freeze attribution

**What to build:** Give each Customer a dedicated Invitation Link and referral statistics in the Persian bot. Freeze attribution when a Deposit confirms the Order; ticket 08 issues rewards.

**Blocked by:** [Spec 01 ticket 03 — Route Persian shop commands and menu actions](../spec-01/ticket-03.md); [Spec 03 ticket 05 — Reverse stale Deposits without reviving intake](../spec-03/ticket-05.md).

**Status:** ready-for-agent

- [ ] `کد دعوت` shows `می‌توانید با معرفی ربات به دوستان خود از طریق لینک اختصاصی خود، اعتبار رایگان دریافت کنید`, the authorized Customer’s referral statistics, and their dedicated Telegram link in the `start=ref_usersID` form. Do not expose invitee identities; ticket 08 connects earned statistics to recorded rewards.
- [ ] Attribute a `/start` invitation only to the verified Customer using the active association. If verification is required, apply the candidate only after verified access. Invalid or self links do not replace a prior valid candidate.
- [ ] Freeze the latest valid candidate in the Deposit confirmation transaction for all funding paths, including Wallet-only. A later link affects future Orders only; stale and replayed payments cannot create or change an Order’s attribution.
- [ ] Use TypeScript/Vitest at the Telegram/DRF seam to test the Persian menu, authorization, verification, invalid/self/successive links, and attribution changes on either side of Deposit confirmation.
