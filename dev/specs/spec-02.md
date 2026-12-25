---
name: spec-02
---

# Specification 02: Research Service intake and locked pricing

## Problem Statement

Customers need to provide the right information for each Research Service and know what they will pay. Incomplete intake must not survive abandonment, and a catalog edit must not silently change a Quote.

## Solution

Guide the Customer through service-specific intake in a time-limited Order Draft. Show current Standard and Rush offers and lock the terms only after a current selection.

## User Stories

1. As a Customer, I want `/purchase` to show the six Research Services, so that I can begin the relevant intake.
2. As a Customer ordering thesis proposal writing, I want prompts for university, Degree, Major, title, study type, student, supervisor, and optional advisor, so that the Manager has the information needed to review it.
3. As a Customer ordering research-project proposal writing, I want prompts for university, title, study type, lead researcher, and optional other researchers, so that the proposal is associated with the right team.
4. As a Customer ordering proposal editing, I want to attach my proposal and provide comments as text, a file, or both, so that the Manager can see what needs to change.
5. As a Customer ordering thesis writing, I want to send my proposal and provide my existing findings chapter or, if I do not have one, my study data, so that the Manager can work from the material I have.
6. As a Customer without either source, I want to explicitly choose Synthetic Data, so that the Manager knows that the findings must be identified as simulated.
7. As a Customer ordering thesis editing, I want to attach my thesis and provide comments as text, a file, or both, so that the Manager can review the requested changes.
8. As a Customer ordering article writing, I want to supply the source document, so that the Manager can work from the underlying thesis or research project.
9. As a Customer in a thesis-related intake, I want any free-text Major accepted with any listed Degree where those fields are collected, so that my field does not restrict my choices.
10. As a Customer, I want to skip optional fields and see an error for invalid fields or attachments, so that I can finish intake without adding unnecessary material.
11. As a Customer, I want the Gift Code prompt wherever the service flow provides it, so that I can add credit without changing the Quote.
12. As a Customer, I want to see current prices with `/price` and compare Standard and Rush before paying, so that I can choose a delivery period and price.
13. As a Customer, I want changed offer terms shown before I choose again, so that I never select a price or duration I did not see.
14. As a Customer, I want both installments and the quoted delivery period fixed after selection, so that a later setting change does not change my commitment.
15. As a Customer, I want invalid answers and stale buttons not to discard my active Order Draft, so that I can recover from a mistaken submission.
16. As a Customer, I want leaving intake or reaching the one-hour cutoff to discard my draft, so that unused intake is not retained or revived by an old invoice.
17. As a Manager, I want independent prices for applicable Degrees and validated Standard/Rush settings, so that changing one offer does not alter unrelated prices or locked Quotes.

## Implementation Decisions

- Use the [six intake flows and Persian prompts](../user-requirements.md#shop-items) for field order, Degree and study-type choices, and optional fields. Structured draft state, not Telegram message history, owns accepted answers. Extra details wherever offered are optional, text-only, and limited to 500 words. Record exactly one findings source for thesis writing. The Manager identifies simulated work; the shop neither generates Synthetic Data nor blocks ordinary fulfilment when it is chosen.
- Validate PDF/DOCX source and editing-comment files, CSV/XLSX/SAV study data, and 20 MB per source file in private staging before accepting the step. Check actual length and type, not extension alone; reject malformed or encrypted content. No draft files are copied to the archive before Deposit settlement. Shared file handling and post-confirmation archive behavior are detailed in [Specification 04](spec-04.md).
- Enforce one live Order Draft per Customer and accept only the current step/version. Apply [ADR-001](../ADR/ADR-001.md): one hour from creation, invalid at the exact expiry instant, with no extension on Quote lock. An explicit outside command or menu action discards before that action proceeds; stale callbacks and invalid current answers do not. Revoke file use and invalidate payment attempts, release holds, and remove intake with durable physical cleanup. Retain only detached payment and cleanup references needed for reconciliation. This does not delete the original message from Telegram.
- [ADR-002](../ADR/ADR-002.md) overrides service restrictions on Gift Codes. Redemption in intake persists after draft discard or expiry. Visiting the separate Wallet menu discards first; redemption itself belongs to [Specification 03](spec-03.md).
- Seed the required five Degree prices independently for thesis proposal writing (1,000/900/800/800/700) and thesis writing (3,250/3,000/2,800/2,800/2,500), in requirements order; the other four services start at 800 Stars. Thesis writing starts with 21/7-day Standard/Rush and an 800-Star surcharge; all other services start at 7/3 days and a 150-Star surcharge, including thesis editing. Use integer prices and durations, totals of at least two Stars and within invoiceable bounds, higher Rush price, and shorter Rush period. Manager saves are audited and immediately effective.
- Store both alternatives with the presented Price Offer. Compare **both** current totals and **both** current delivery periods transactionally when either alternative is selected; any change requires redisplay and fresh selection. The Quote snapshots the selected option, total, days, catalog provenance and installment split: Deposit rounds down and Final Payment takes the remainder (801 → 400 + 401). A locked Quote alone creates no Order.
- Use the shared private DRF and Unfold interfaces from [Specification 01](spec-01.md); Valkey navigation hints can be lost without rewinding authoritative PostgreSQL progress.

## Testing Decisions

- Through private DRF and the Manager pricing action, drive each of the six flows to a Quote. Cover the thesis findings/data/Synthetic Data branches, Persian option rendering, optional skips, permitted editing comments, the text-word limit, rejected file uploads, and distinct equal-seeded Degree prices.
- Use controlled time and real local PostgreSQL for expiry, concurrent drafts, stale or duplicate callbacks, outside-action ordering, file revocation and navigation loss. Change an unselected alternative or only the delivery days and verify the offer refreshes; after lock verify both installment totals and delivery days remain fixed.
- Use TypeScript/Vitest and the shared interface-test approach in [Specification 01](spec-01.md). Payment-versus-expiry races are exercised in [Specification 03](spec-03.md).

## Out of Scope

Settlement, order review, work production, and delivery. A Gift Code is not a price adjustment.

## Further Notes

Depends on [Specification 01](spec-01.md). See the [draft lifecycle](../system-design.md#order-draft-and-quote) and [calculations](../system-design.md#6-calculations) for the governing contracts.
