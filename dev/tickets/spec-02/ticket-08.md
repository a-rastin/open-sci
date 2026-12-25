# 08: Offer a Gift Code step without repricing

**What to build:** Let a Customer skip or submit a Gift Code at the specified intake step, without turning the code into a price adjustment or tying credited funds to the Order Draft.

**Blocked by:** [04 — Quote a research-project proposal](ticket-04.md); [06 — Quote proposal and thesis editing](ticket-06.md); [07 — Quote thesis writing with one findings source](ticket-07.md).

**Status:** ready-for-agent

- [ ] Offer the optional Persian Gift Code prompt before pricing in thesis proposal writing, research-project proposal writing, proposal editing, thesis editing, and article writing. A skip proceeds to the Price Offer. Do not add the prompt to thesis writing.
- [ ] Only an authorized, current draft step can submit for redemption. Define the handoff to the same actor-bound redemption interface that [Specification 03](../../specs/spec-03.md) owns; use controlled outcomes in tests until that implementation lands. A rejected code leaves intake recoverable; a successful outcome advances to the Price Offer. Stale or repeated submissions must not initiate another redemption.
- [ ] Success represents unrestricted Wallet Credit, not an adjustment to Base Price, either Price Offer alternative, or a Quote or installment. Intake cleanup does not reverse a successful redemption. Opening the separate Wallet menu discards the draft before Wallet behavior runs, as covered in ticket 03. Do not implement code issuance, the Wallet ledger, or redemption settlement here; apply [ADR-002](../../ADR/ADR-002.md).
- [ ] TypeScript/Vitest verifies prompt placement, explicit skip, invalid and successful outcomes, replay handling, and unchanged pricing through the shared interfaces. Spec 03 verifies real credited funds persist after discard or expiry.
