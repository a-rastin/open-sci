---
name: changelog
---

# CHANGELOG

All notable changes to this project are documented here.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) · Versioning: [SemVer](https://semver.org/)

> **Agent rule:** Prepend new entries under `[Unreleased]` only. Never rewrite released sections. Keep bullets to 1–2 lines, include affected paths/symbols, and document breaking changes or failed approaches under `Breaking` / `Known Issues`.

## [Unreleased]

### Added
- **[revision-closure]** Let the owning Customer withdraw or an authorized Manager decline an open Revision Request before confirmation with audited reasons, releasing an unconsumed Free Revision reservation assessed against the original delivery window, invalidating active Paid Revision attempts and releasing Wallet holds, routing late charges through compensation, and arranging full source-preserving Wallet Credit and Telegram Stars refunds for settled fees with refund status kept distinct from closure and replay-safe external refunds. (`src/private-drf.ts`, `createPrivateDrfHandler`, `prepareRevisionClosureRefund`, `completeXtrRefund`; `src/manager-dashboard.ts`, `handleRevisionRequestAction`)
- **[revision-edits]** Allow the owning Customer to submit or replace a text or validated DOCX Revision Request before confirmation with 20 MB Docx-only private file rules, versioned content that preserves submission time, Free Revision reservation, and locked fee while invalidating prior review and active checkout attempts, releasing Wallet holds, and routing late charges through shared compensation against the owning Order; settled fees stay on the same request requiring fresh Manager review without recharge, confirmed content stays locked, and authorized Managers retrieve revision files with audited access. (`src/private-drf.ts`, `createPrivateDrfHandler`; `src/manager-dashboard.ts`, `createManagerDashboard`)
- **[referral-rewards]** Credit the frozen referrer with exactly 100 Stars in Wallet Credit on the first successful delivery transaction of a Qualifying Purchase only when net direct XTR or consumed Wallet Top-Up credit remains positive after recorded refunds, enforcing one reward per Order across concurrent, replayed, ambiguous-resolution, and revised deliveries while exposing anonymized referral statistics and Wallet-visible earnings plus Manager Order record delivery/reward details. (`src/private-drf.ts`, `grantReferralReward`; `src/manager-dashboard.ts`, `createManagerDashboard`)
- **[revision-requests]** Workload-authenticated Customer text Revision Requests accepted after successful first delivery with server submission time and content version, exposed through Customer history and authorized Manager Order detail reads; under Order locking and partial unique indexes, timely unused requests reserve the single Free Revision before the month-end-clamped Tehran one-month cutoff while others lock a seeded 100/350-Star Paid Revision fee, Manager review/confirmation requires current-version review and Paid settlement via a separate `paid_revision:<id>` subject supporting Stars, Wallet-only, and mixed funding with replay-safe settlement, and confirmation consumes the Free Revision, locks content, and sets the due time to confirmation plus 96 hours. (`src/private-drf.ts`, `createPrivateDrfHandler`; `src/manager-dashboard.ts`, `createManagerDashboard`, `handleRevisionRequestAction`)
