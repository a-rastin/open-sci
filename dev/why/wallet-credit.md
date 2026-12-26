# Wallet credit

## Wallet Top-Up is a separate XTR-only charge subject that grants equal credit only on settlement

**Id:** 505535e2-b3a1-4d40-8b61-10132b3d0f04
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-03.md; src/private-drf.ts; src/telegram-webhook.ts; tests/tdd/spec-03-ticket-03-test-01.ts; tests/tdd/spec-03-ticket-03-test-02.ts; tests/tdd/spec-03-ticket-03-test-03.ts; commits b63d0f1, 45a9d9d, 7ef621b
**Revisit when:** Top-Up funding sources, amount bounds, or the shared settlement interface change

The Persian `افزایش موجودی` flow prompts for a whole number of Stars and submits `start-topup` with `<update_id>:start-topup`. Private DRF accepts only a positive safe integer within the configured minimum (at least 1) and maximum (capped at Telegram's 10,000), rejects invalid amounts without creating an attempt, and creates a separate active attempt with subject `topup:<attemptId>`, no draft, and a one-line XTR invoice with an empty provider token. A settled successful payment for that subject marks the attempt settled, inserts one `wallet_grants` row with source `top_up` equal to the paid amount, and marks the payment event settled; it creates no Order or Installment Payment, and duplicate or delayed charge updates grant no additional credit because they deduplicate by Telegram charge ID.

**Reason:** spec-03 and ticket-03 require each Wallet Top-Up to be a separate XTR-only charge subject rather than an installment, with only a valid settled charge granting equal credit and no double grant on replay. The specification explicitly forbids funding a Top-Up from Wallet Credit; the reason is not recorded beyond external payment backing for new credit (inferred). The configured-bound clamping, prompt flow, and attempt shape are inferred from the implementation and tests.

**Rejected alternatives (inferred):** model a Top-Up as an Order installment, grant credit when the invoice is issued or pre-checkout is approved, or permit Wallet-funded Top-Ups. An installment would couple a credit purchase to an unknown Order, issuing or approving is not payment proof, and funding credit with credit would create no externally backed value and contradicts the specification.

## Wallet Credit spends promotional sources first and mixed payments hold exact allocations

**Id:** 5aa882ac-8e41-4653-a7a1-7a4cf6572ceb
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/ADR/ADR-002.md; dev/specs/spec-03.md; dev/tickets/spec-03/ticket-03.md; src/private-drf.ts; tests/tdd/spec-03-ticket-03-test-08.ts; tests/tdd/spec-03-ticket-03-test-09.ts; commits 81b93db, 67d9c22, dd86826, 7fe9965
**Revisit when:** refund allocation, Wallet holds, or draft cutoff and transfer integration (Ticket 05) change

Spendable balance subtracts both `wallet_spends` and active `wallet_holds` from grants. Allocation locks Customer grants and orders Gift Code and Referral Reward credit before Top-Up credit, then oldest `created_at`, then stable grant ID. A full-Wallet Deposit immediately records exact source-aware `wallet_spends`; a mixed Deposit records active `wallet_holds` tied to its settlement attempt and invoices only the XTR remainder. On valid settlement, holds become `wallet_spends` and the locked Quote must equal the XTR remainder plus held total; discarding the draft releases its active holds without creating an Order.

**Reason:** spec-03 and ticket-03 require spending Gift Code and Referral Reward credit before Top-Up, oldest first with stable ID ties, and holding exact allocations so competing charges cannot reuse credit and abandoned attempts do not consume it. Because holds count against spendable balance from commitment time, two concurrent checkouts cannot both spend the same grant; committing them only on settlement preserves the original funding categories for later refunds.

**Rejected alternatives (inferred):** allocate only at settlement or deduct Wallet Credit when the split is proposed. Allocating at settlement would let two invoices both assume the same spendable credit and fail one payer late; deducting at proposal would consume credit for an unconfirmed or abandoned split.

## Checkout split is proposed, then revalidated against the displayed split before commitment

**Id:** ae951ab7-d5b7-4c3e-8fc1-fdcb20b7167b
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-03.md; src/private-drf.ts; src/telegram-webhook.ts; tests/tdd/spec-03-ticket-03-test-05.ts; tests/tdd/spec-03-ticket-03-test-06.ts; tests/tdd/spec-03-ticket-03-test-07.ts; tests/tdd/spec-03-ticket-03-test-10.ts; commits 11521a3, cc6facb, 63b142a, 00008f5
**Revisit when:** checkout funding choices or the callback confirmation flow change

`POST /private/v1/payments/checkout` has `propose-checkout` and `commit-checkout` actions for `xtr` or `wallet` funding. A wallet proposal caps the Wallet portion at the Deposit due (XTR funding uses zero Wallet Credit), shows the exact split, and creates no attempt, hold, spend, invoice, or Order. A commit carries the displayed `expected_split`; if the recomputed split differs, private DRF returns `checkout_split_changed` with the fresh split and releases the commit idempotency key so the Persian bot displays it for re-confirmation without invoicing, holding, spending, or ordering. A confirmed split with zero XTR commits the Order directly from Wallet Credit, while a split with XTR invoices only the remainder.

**Reason:** ticket-03 requires showing the exact split and returning a changed split for confirmation instead of invoicing or spending against the old one, so a Customer never pays more XTR than displayed or commits to a stale balance. Wallet-only settlement skips the Telegram invoice because no external charge is needed, while mixed settlement charges only the external remainder.

**Rejected alternatives (inferred):** trust the displayed split at commit time, or always issue a Telegram invoice for the full Deposit and rely on later credit. Trusting a stale split could charge the old XTR amount after spendable credit changed, and invoicing the full Deposit would charge externally for credit the Customer chose to spend.

## Wallet refunds issue append-only compensating credits in reverse spend order without converting to XTR

**Id:** 6a64b732-6b56-4a2b-a9d4-60d273bcd877
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-03.md; dev/tickets/spec-03/ticket-04.md; dev/system-architecture.md; dev/system-design.md; src/manager-dashboard.ts; tests/tdd/spec-03-ticket-04-test-02.ts; tests/tdd/spec-03-ticket-04-test-04.ts; commits 5cba8dd, aa26eb1
**Revisit when:** refund allocation, Wallet grant categories, or XTR and Wallet refund coupling changes

`refund-wallet` refunds up to the Order's original settled `wallet_spends` minus prior `wallet_refund_allocations`, independently of whether an XTR charge is refunded. It writes append-only compensating `wallet_grants` rows carrying each original grant's source and links them through `wallet_refund_allocations` to the original spend; original spends are never deleted or reduced. Refund allocations reverse the original spend order: Top-Up allocations before Gift Code and Referral Reward, newest `created_at` first with descending stable ID ties. Wallet refunds settle locally, create no refund attempt, and make no Telegram call; an amount above the remaining settled Wallet portion returns 409, and concurrent or replayed requests are additionally guarded by the expected Order version.

**Reason:** spec-03 and ticket-04 require source-preserving append-only compensating credits, independent partial Wallet refunds up to the remaining settled Wallet portion, reverse spend order for an aggregate partial refund, and never converting Wallet Credit to XTR. Append-only entries preserve the original funding categories and spend history, and local settlement reflects that Wallet Credit is internal rather than an external charge. The specification does not record why reverse spend order was chosen rather than forward order; mirroring the spend sequence and unwinding the most recently consumed allocations first is inferred from the implementation and tests.

**Rejected alternatives (inferred):** mutate or delete original spends, refund in forward spend order, or pay Wallet Credit out as XTR or as a generic or Top-Up grant. Mutating original spends loses funding provenance, converting internal credit to XTR creates external value from non-withdrawable credit, and replacing the source category destroys the funding distinction the ticket requires preserved.

