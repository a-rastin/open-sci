# 01: Manage Wallet Credit and redeem Gift Codes

**What to build:** Let a Customer view their spendable Wallet Credit and redeem a Gift Code in the Wallet or during intake. Let an authorized Manager issue a single-use Gift Code without editing a balance.

**Blocked by:** [Spec 01 ticket 03 — Route Persian shop commands and menu actions](../spec-01/ticket-03.md); [Spec 01 ticket 05 — Sign in and offboard Managers](../spec-01/ticket-05.md); [Spec 02 ticket 08 — Offer a Gift Code step without repricing](../spec-02/ticket-08.md).

**Status:** ready-for-agent

- [ ] The authenticated private DRF Wallet read backs `/wallet` and its menu equivalent. Show the Customer’s spendable balance in whole Stars and the Persian actions `افزایش موجودی` and `اعمال کد هدیه`. Ticket 03 activates Top-Ups. Opening Wallet discards any live Order Draft before Wallet behavior runs.
- [ ] A named, permissioned Unfold action issues a Gift Code with a positive whole-Star amount and optional expiry, recording a redacted audit entry. Managers and Customers cannot edit Wallet balances directly, transfer Wallet Credit, or withdraw it as Telegram Stars.
- [ ] Wallet and current-version intake submissions use the same actor-bound redemption action. Lock the code and Wallet and commit the redemption and append-only, source-aware grant together; an expired or already redeemed code grants nothing. Concurrent redemption by distinct Customers grants credit to at most one; replay does not grant again.
- [ ] An invalid code leaves intake recoverable. A valid code advances intake without repricing either alternative, the Quote, or an installment. Its unrestricted credit survives draft discard or expiry under [ADR-002](../../ADR/ADR-002.md); do not expose redemption or Customer identifiers to another Customer.
- [ ] TypeScript/Vitest exercises the Persian Wallet, intake handoff, and permissioned issuance with local PostgreSQL, including concurrent redemption, exact expiry, replay, unchanged pricing, and credited funds visible after leaving intake.
