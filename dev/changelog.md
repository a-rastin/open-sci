---
name: changelog
---

# CHANGELOG

All notable changes to this project are documented here.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) · Versioning: [SemVer](https://semver.org/)

> **Agent rule:** Prepend new entries under `[Unreleased]` only. Never rewrite released sections. Keep bullets to 1–2 lines, include affected paths/symbols, and document breaking changes or failed approaches under `Breaking` / `Known Issues`.

## [Unreleased]

### Added
- **[referral-rewards]** Credit the frozen referrer with exactly 100 Stars in Wallet Credit on the first successful delivery transaction of a Qualifying Purchase only when net direct XTR or consumed Wallet Top-Up credit remains positive after recorded refunds, enforcing one reward per Order across concurrent, replayed, ambiguous-resolution, and revised deliveries while exposing anonymized referral statistics and Wallet-visible earnings plus Manager Order record delivery/reward details. (`src/private-drf.ts`, `grantReferralReward`; `src/manager-dashboard.ts`, `createManagerDashboard`)
- **[revision-requests]** Workload-authenticated Customer text Revision Requests accepted after successful first delivery with server submission time and content version, exposed through Customer history and authorized Manager Order detail reads; under Order locking and partial unique indexes, timely unused requests reserve the single Free Revision before the month-end-clamped Tehran one-month cutoff while others lock a seeded 100/350-Star Paid Revision fee, Manager review/confirmation requires current-version review and Paid settlement via a separate `paid_revision:<id>` subject supporting Stars, Wallet-only, and mixed funding with replay-safe settlement, and confirmation consumes the Free Revision, locks content, and sets the due time to confirmation plus 96 hours. (`src/private-drf.ts`, `createPrivateDrfHandler`; `src/manager-dashboard.ts`, `createManagerDashboard`, `handleRevisionRequestAction`)
