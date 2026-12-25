---
name: spec-03
---

# Specification 03: Telegram Stars settlement, Wallet, and refunds

## Problem Statement

Customers need to pay with Telegram Stars, Wallet Credit, or both without losing credit or paying twice. Managers must be able to account for all charges and refunds, even when callbacks repeat or arrive after a draft expires.

## Solution

Use a common settlement interface for the two Quote installments, Wallet Top-Ups, and Paid Revisions. Preserve the funding source of each spend, and reconcile every verified Telegram charge that cannot be applied.

## User Stories

1. As a Customer, I want `/wallet` to show my balance and options `افزایش موجودی` and `اعمال کد هدیه`, so that I can manage Wallet Credit.
2. As a Customer, I want to buy an allowed whole number of Stars in Wallet Credit, so that I can fund later purchases.
3. As a Customer, I want a valid Gift Code to grant unrestricted credit wherever I redeem it, so that I can spend it on a later charge even if I leave intake.
4. As a Manager, I want to generate single-use Gift Codes with a credit amount and optional expiry, so that I can grant promotional credit without editing balances directly.
5. As a Customer, I want to choose XTR alone or apply the maximum spendable Wallet Credit, so that I can see the external charge before committing.
6. As a Customer, I want the proposed split refreshed when my spendable balance changes, so that I do not unexpectedly pay more XTR.
7. As a Customer with enough Wallet Credit, I want to settle without a Telegram invoice, so that I do not need to pay externally.
8. As a Customer, I want credit held for a mixed payment to be unavailable to other charges and released when the attempt is invalidated, so that the same credit is not spent twice.
9. As a Customer, I want one Order after a valid Deposit and two separate installment records for its Quote, so that I can tell what is paid and what is outstanding.
10. As a Customer, I want a charge against a discarded or expired Order Draft refunded in full, so that an old invoice cannot confirm an Order I no longer want.
11. As a Customer, I want replayed or delayed payment events handled without duplicate charges, credits, or Orders, so that temporary service failure does not change what I bought.
12. As a Customer who receives a refund, I want my Wallet Credit returned to its original funding categories and any selected Telegram charge refunded to its original payer, so that the refund matches the payment.
13. As a Manager, I want to distinguish a refund requested, confirmed, failed, or in review from the Order state, so that I do not mistake a decision for money returned.
14. As an operator, I want recorded payment and refund outcomes reconciled against Telegram, so that a lost webhook or timeout can be investigated without issuing another charge or refund blindly.

## Implementation Decisions

- `payments` owns charge subjects, attempts and refunds; `wallet` owns append-only source-aware grants, holds, spends and compensating credits. Each confirmed Quote has one Deposit and one Final Payment; Top-Ups and Paid Revisions have separate charge subjects. Use one active attempt per charge; enforce one application per Telegram charge ID. Top-Up grants credit equal to a settled XTR payment, within positive integer configured and Telegram limits; no Wallet funding of a Top-Up.
- `discounts` validates and grants Gift Code Redemption with a lock on code and Wallet, atomically, once globally. An expired or already redeemed code grants nothing. Do not scope codes to Research Services or reprice Quotes ([ADR-002](../ADR/ADR-002.md)).
- Wallet Credit is non-withdrawable, non-transferable internal credit denominated in Stars. Apply up to the amount due, spending Gift Code and Referral Reward credit before Top-Up credit; oldest within each group, stable ID for ties. A mixed attempt holds exact allocations; commit them only on settlement. Confirming the Deposit moves confirmed intake and commits the Order, locked Quote, two Installment Payment records and any necessary pending archive work atomically. [Specification 04](spec-04.md) owns readiness guards for the Final Payment and freezes referral attribution at Deposit confirmation.
- An XTR invoice uses one price line, an empty provider token, and an opaque payer-bound correlation token without intake or phone data. Awaiting pre-checkout approval does not count as settlement. Record and replay the query decision; a different query cannot reuse an approved attempt. Check membership, association, payer, currency, amount, subject state, token and time; fail closed with a shorter internal timeout than Telegram's ten-second response deadline.
- Allow new approval for 15 minutes from issuance, capped by draft expiry as applicable. An approved Final Payment, Paid Revision, or Top-Up may settle through the additional five-minute window only if still eligible. Never extend a Deposit past the draft cutoff or replace an approved attempt during its settlement window. At settlement, recheck the attempt, payer, expected XTR, Wallet holds and subject under locks. Use database transition time after acquiring the locks to determine whether the draft is live, not webhook time. Wallet-only settlement also requires an eligible subject.
- Ingest authenticated success/refund events regardless of membership or transfer, and acknowledge only after durable ingestion/outcome. Verified charges that cannot settle enter reconciliation/refund against the original payer, without Wallet consumption, duplicate credit, or revival of discarded intake. When PostgreSQL cannot durably record a success, return retryable failure.
- Refund an individual XTR charge in full or not at all. Independently refund Wallet Credit up to that charge subject's remaining settled Wallet portion, preserving its original funding categories. For an aggregate partial Wallet refund reverse spend allocations in reverse order. Never convert Wallet Credit to XTR. Persist attempts before external calls and retain evidence. Use Telegram transaction and charge/refund evidence for correlation; send unresolved mismatches or ambiguous effects to review, not automatic resend. [Specification 06](spec-06.md) owns background scheduling and recovery.

## Testing Decisions

- Exercise private DRF settlement, native webhook events, and permissioned Manager decisions in TypeScript/Vitest with PostgreSQL and controlled Telegram outcomes; never use live payments. Check charge, credit, refund and Order history at the same interfaces customers and operators use.
- Cover XTR-only, Wallet-only and mixed settlement; changed splits, competing holds, promotional-first allocation, Top-Up replay, concurrent or expired Gift Code redemption, and source-preserving partial refunds.
- Race Deposit against discard and exact expiry, including successful payment after a pre-checkout approval; verify refund without Order resurrection. Test an account transfer, changed membership, wrong invoice fields, duplicate query/charge, missing DB, grace period edges and confirmed versus ambiguous refund outcomes. A simulated Telegram timeout is not refund evidence.

## Out of Scope

External currencies, withdrawals, partial XTR refunds, manual balance edits, and treating issued invoices or pre-checkout approval as proof of payment.

## Further Notes

Depends on [Specification 01](spec-01.md) and [Specification 02](spec-02.md). See the [payment protocol](../system-design.md#7-payment-protocol-and-failure-handling) for matching and reconciliation. Final Payment and Paid Revision subject eligibility is exercised by their respective lifecycle specs.
