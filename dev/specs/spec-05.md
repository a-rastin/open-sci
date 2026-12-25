---
name: spec-05
---

# Specification 05: Free and Paid Revisions

## Problem Statement

A Customer needs a way to ask for changes after receiving a Deliverable, without losing their Free Revision because Manager review took time. The Manager needs to review the right version and collect any required fee before starting.

## Solution

Assess eligibility at submission, keep the Revision Request editable until Manager confirmation, and deliver the revised package under the same evidence and access rules as the original.

## User Stories

1. As a Customer, I want to request a revision from a delivered Order, so that I can identify what should change.
2. As a Customer, I want to submit text or a DOCX file, so that I can describe the changes in the format that suits me.
3. As a Customer, I want one Free Revision based on when I submit, so that slow Manager review does not make my request paid.
4. As a Customer, I want to know the fee at submission if the request is paid, so that later price changes do not affect it.
5. As a Customer, I want to replace my text or file until confirmation, so that I can correct my instructions.
6. As a Manager, I want an edit to invalidate review of the old version, so that I never confirm work against outdated instructions.
7. As a Customer with a Paid Revision, I want to pay after Manager review and keep an already settled fee if I edit the same request, so that I am not charged twice.
8. As a Customer, I want a declined or withdrawn request before confirmation to release my Free Revision or refund a paid fee, so that it does not consume my entitlement or payment.
9. As a Manager, I want the four-day deadline to start at confirmation, so that my turnaround is measured from when the work is agreed.
10. As a Customer, I want a revised Deliverable sent under the same private delivery rules, so that I can receive the updated files securely.
11. As a Manager, I want revised delivery not to reset the original revision window or grant an additional Referral Reward, so that repeat delivery does not create additional benefits.

## Implementation Decisions

- Allow at most one open Revision Request per delivered Order. Accept text or a validated DOCX (20 MB cap, with the [private file rules](spec-04.md)). Record original submission time and current content version. Scope access to the Customer and authorized Manager.
- Compute the eligibility cutoff by adding one calendar month to `first_delivered_at` in `Asia/Tehran`, keeping local time and clamping month-end. The interval includes first delivery and excludes the cutoff. An eligible request reserves the single Free Revision; consume only at confirmation. Decline or withdrawal releases it; a new request is assessed using its own submission time against the original window. Protect allocation with PostgreSQL locking and constraints.
- A Paid Revision locks the effective service fee at submission. Initial fees: 100 Stars for the three proposal services, 350 for thesis writing, thesis editing, and article writing. Allow the settlement choice defined in [Specification 03](spec-03.md) only after Manager review of the current version.
- Edits increment the content version, preserve submission time and fee, and invalidate review. Invalidate and release any unpaid attempt that now requires re-review; if already settled, keep the fee on the same request and require review again, not another payment. Decline or withdrawal before confirmation closes the request and returns a settled fee to its original sources.
- Confirmation requires current-version review and, for Paid Revision, settlement. It locks content and starts the four-day deadline (96 hours). Register and send the revised package with the archive, authorization, validation, retry and evidence rules of [Specification 04](spec-04.md); successful send closes the request without changing `first_delivered_at` or awarding referral credit.

## Testing Decisions

- Use TypeScript/Vitest at Customer submission/edit, Manager review/confirmation, settlement and delivery interfaces. Use controlled time and a real local PostgreSQL database for concurrency; observe outcomes through Customer and Manager reads.
- Cover month-end clamping, exact cutoff, later confirmation of a timely submission, and concurrent requests competing for one entitlement. Verify withdrawal before confirmation versus consumption at confirmation.
- Exercise edits before and after payment, including stale review, invalidated unpaid attempts, no recharge after a settled edit, and source-preserving refund. Assert the deadline from confirmation and that successful revised delivery neither resets the original eligibility window nor earns another reward.

## Out of Scope

Revision before successful initial delivery, a second Free Revision, and changing confirmed content in place.

## Further Notes

Depends on [Specification 03](spec-03.md) for payment and [Specification 04](spec-04.md) for original and revised delivery. See the [Revision Request lifecycle](../system-design.md#revision-request) and [time calculation](../system-design.md#6-calculations).
