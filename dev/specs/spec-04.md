---
name: spec-04
---

# Specification 04: Order review, Deliverable release, and Referral Rewards

## Problem Statement

After paying a Deposit, a Customer needs to know whether the Manager has accepted the Order and when work is due. The shop must release the correct files only after Final Payment and reward referrals only for successful, customer-funded purchases.

## Solution

Give the Manager named review and release actions, and show the Customer an Order history that distinguishes acceptance, payments, and delivery. Record Telegram evidence before treating a Deliverable as received or granting a Referral Reward.

## User Stories

1. As a Customer, I want `/subscriptions` and `سفارش‌های من` to show my Orders and their payment and fulfilment status, so that I can see what is outstanding.
2. As a Manager, I want to review confirmed intake and required attachments, so that I can decide whether to accept an Order.
3. As a Customer ordering thesis proposal writing, I want to edit the title until Manager Acceptance, so that I can correct it before work starts.
4. As a Customer, I want the quoted delivery period to start at Manager Acceptance, so that the due date reflects the start of work.
5. As a Manager, I want overdue Orders identified without changing their state automatically, so that I can prioritize work.
6. As a Customer whose Order is rejected, I want it retained in history with a full Deposit refund to its original sources, so that I can track the outcome.
7. As a Customer, I want to request cancellation through Support before delivery, so that a Manager can record a decision and any refund.
8. As a Manager, I want to register and select a validated package, so that the Customer is asked to pay only when the correct files are ready.
9. As a Customer, I want the relevant Persian readiness notice and locked Final Payment, so that I know when I can receive the files.
10. As a Customer, I want the expected PDF, DOCX and, where applicable, slides in a single ZIP, so that I receive the full Deliverable.
11. As a Customer who already paid, I want a blocked chat or missing archive file resolved without another charge, so that I can still receive what I purchased.
12. As a Customer, I want a dedicated Invitation Link and my referral statistics, so that I can invite friends and see the resulting rewards.
13. As a referrer, I want 100 Stars in Wallet Credit for each Qualifying Purchase, so that I gain credit from successful referrals.
14. As a Manager, I want delivery and reward records to distinguish an archive upload, a pending send, and a successful send, so that a job or upload never counts as fulfilment.
15. As a Manager, I want to restore the selected package if its archive copy is lost, so that recovery cannot silently substitute a different document.

## Implementation Decisions

- Only a settled Deposit creates a confirmed Order. Start in awaiting Manager Acceptance. Transfer confirmed intake attachments from restricted staging to the private Telegram archive; retain staging until registration succeeds, then remove it. Only accept when required files are available. Protect private references; expose file access through the owning Order and audit it. Use checkout and refund allocations from [Specification 03](spec-03.md).
- Manager Acceptance records its timestamp and the due instant (quoted days × 24 hours). Show overdue separately; the clock does not advance lifecycle state. Edit the thesis-proposal title only before acceptance; use versioned Manager actions so a concurrent change cannot overwrite a decision. Order Rejection is limited to awaiting acceptance and records a full Deposit refund to its original sources.
- For Customer Cancellation, record the Support request, the Manager decision, and source-valid refunds on settled installments. Check for successful, in-flight, or ambiguous delivery before closure; resolve uncertainty first. On closure invalidate open payment attempts and suppress unsent work. After delivery preserve history and handle any adjustment separately.
- Marking ready requires the Manager to select a complete, validated package and freezes that version for release. The due date is not a readiness trigger and early readiness is allowed. Use the requirements' readiness messages for proposal, thesis, and article; enqueue the required notice and enable only the locked Final Payment. Commit settlement and pending delivery together.
- Require `proposal.zip` containing `proposal.pdf`, `proposal.docx`, `slides.pdf`, `slides.html`; `thesis.zip` with the corresponding `thesis.pdf`, `thesis.docx`, `slides.pdf`, `slides.html`; or `paper.zip` with `paper.pdf` and `paper.docx` only. Validate supported types, actual and declared length (20 MB cap per source file or ZIP), and reject malformed or encrypted content, unsafe paths and links, extra members or unbounded expansion. Do not render customer uploads or serve them publicly; send HTML slides inside the ZIP only.
- Telegram's private channel is authoritative for registered bytes; PostgreSQL owns file associations, version, checksum, archive references and delivery evidence. Do not persist temporary Telegram download URLs. Send only the selected package to the active authorized private chat; retain the original destination of an in-flight attempt. Blocked destination, archive failure or ambiguous send leaves the paid Order recoverable, without additional charge. Manager repair requires the selected package checksum and an audit entry.
- Freeze `first_delivered_at` on durable successful send evidence for the intended Customer and package, not on payment, archive upload or job dispatch. Open the Free Revision window and evaluate the Referral Reward in that same transaction.
- The invitation menu displays `می‌توانید با معرفی ربات به دوستان خود از طریق لینک اختصاصی خود، اعتبار رایگان دریافت کنید`, referral statistics, and a dedicated Telegram deep link of the required `start=ref_usersID` form. Ignore invalid and self links. The last valid Invitation Link recorded before Deposit confirmation determines the Order's frozen referrer. Grant 100 Stars once on first successful delivery when both installments are settled and net direct XTR or consumed Top-Up credit remains positive. A wholly promotional Order does not qualify. Do not claw back earned rewards after a later refund or grant one on a revision.

## Testing Decisions

- Drive review and release through permissioned Manager actions, settle through the Telegram/DRF seam, and verify through Customer history, delivery evidence and Wallet reads in TypeScript/Vitest. Use controlled Telegram archive and send outcomes and a controllable clock.
- Cover required archive files before acceptance, edits racing acceptance, rejection with each original funding source, due date without automatic readiness, early readiness, unsafe or incomplete packages, and no release before Final Payment. Verify paid delivery recovery to the authorized destination and cancellation blocked by an uncertain send.
- Test invalid, self and successive Invitation Links; late attribution changes; each funding category including net refunds; first successful delivery versus queued, failed or ambiguous attempts; and duplicate evidence producing one reward. Use independent expected Stars amounts and timestamps rather than invoking production calculations for assertions.

## Out of Scope

Automated drafting, data generation, public file access, and refunding an already delivered Order by rewriting its fulfilment history.

## Further Notes

Uses [Specification 01](spec-01.md) for access, [Specification 02](spec-02.md) for quoted terms, and [Specification 03](spec-03.md) for settlement. Invitation Link capture and freezing are prerequisites for referral-aware Deposit confirmation; delivery evidence and award are the final part of that flow. See the [Order lifecycle](../system-design.md#order-and-delivery); [Specification 05](spec-05.md) owns post-delivery revisions.
