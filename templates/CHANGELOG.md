---
name: CHANGELOG.md
---

# CHANGELOG

All notable changes to this project are documented here.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) · Versioning: [SemVer](https://semver.org/)

> **Agent rule:** Prepend new entries under `[Unreleased]` only. Never rewrite released sections. Keep bullets to 1–2 lines, include affected paths/symbols, and document breaking changes or failed approaches under `Breaking` / `Known Issues`.

## [Unreleased]

### Added
- **[deliverable-delivery]** Delivery work claims each paid Order's frozen selected Deliverable ZIP, persists an in-flight `delivery_attempts` record before Telegram `sendDocument`, rechecks settled Deposit and Final Payment plus the active authorized private destination immediately before send, blocks unavailable destinations or archive bytes without sending, records confirmed rejection as failure and timeout/mismatched evidence as review without resend, and only on matched Telegram evidence marks the Order delivered, freezes `first_delivered_at`, and opens the exclusive one-Tehran-calendar-month Free Revision window with month-end clamping; Customer Order history exposes both delivery timestamps. (`src/private-drf.ts`, `createPrivateDrfHandler`, `addOneTehranMonth`; `src/manager-dashboard.ts`)
- **[deliverable-release]** Validated per-service Deliverable ZIP registration in the private Telegram archive with immutable versions, SHA-256 checksums, failed-upload rollback, and Manager readiness that freezes an explicitly selected version, preserves the due instant, and durably enqueues the Persian proposal/thesis/paper readiness notice; Final Payment reuses checkout across XTR, Wallet-only, and mixed funding, atomically commits settlement with one pending delivery of the frozen version, is refused before readiness, survives queue publish failure for sweep recovery, and compensates verified stale Final Payment charges to the original payer. (`src/manager-dashboard.ts`, `createManagerDashboard`, `validateDeliverablePackage`, `handleRegisterDeliverable`, `handleReadyOrder`; `src/private-drf.ts`, `createPrivateDrfHandler`, `settleFinalPayment`, `enqueueWork`)
- **[order-review]** Confirmed intake snapshot and retryable staging-to-private-archive transfer after Deposit settlement; permissioned, audited, Order-scoped Manager intake and on-demand file access without public links or stored temporary URLs; owning-Customer thesis-proposal title editing and version-guarded Manager accept/reject with fixed acceptance due instant and read-time overdue; and rejection with fresh-MFA refund permission durably refunding full Deposits across XTR, promotional/Top-Up Wallet Credit, and mixed funding in Spec 03 allocations with replay-safe history outcomes. (`src/private-drf.ts`, `createPrivateDrfHandler`; `src/manager-dashboard.ts`, `createManagerDashboard`)
- **[invitation-links]** Persian `کد دعوت` invitation menu with required message, identity-free referral statistics, and dedicated `start=ref_usersID` Invitation Link; private-chat `/start` capture of the latest valid non-self candidate deferred until verified association creation or transfer approval; and frozen per-Order `referrer_customer_id` on every Deposit-confirming settlement path without exposing invitee identities or letting stale/replayed payments alter attribution. (`src/private-drf.ts`, `createPrivateDrfHandler`, `resolveReferrerCustomerId`; `src/telegram-webhook.ts`, `createTelegramWebhookHandler`)
- **[order-history]** Authorized Customer Order history through `/subscriptions` and Persian `سفارش‌های من`, backed by workload-authenticated `POST /private/v1/orders/history` list/detail reads scoped to active associated Customers and settled-Deposit Orders, with 10-Order newest-first pagination, previous/next navigation, Persian Research Service/Quote/both Installment Payments/fulfilment display, membership and active-association rechecks on callbacks, safe empty/not-found fallbacks, and no unconfirmed-intake, stale-Deposit, foreign-Customer, payer/charge, or archive data. (`src/private-drf.ts`, `createPrivateDrfHandler`; `src/telegram-webhook.ts`, `createTelegramWebhookHandler`)
- **[payment-reconciliation]** Permissioned Manager GET/POST `/managers/payment-reconciliation` paging Telegram Star Transactions to replay matched missed XTR charges through existing ingestion and charge-ID deduplication rules, rechecking transition-time eligibility so stale charges are compensated to the original payer instead of backdated, confirming in-review refunds from matched outgoing evidence without resend or duplicate Wallet Credit, and surfacing unconfirmed charges, payment/refund mismatches, and ambiguous refunds for review while keeping raw identifiers out of Customer responses and routine logs. (`src/manager-dashboard.ts`, `handlePaymentReconciliation`; `src/private-drf.ts`, `createPrivateDrfHandler`)
- **[stale-deposit-compensation]** Discard, expiry, and both transfer approvals atomically invalidate open Deposit attempts and release their Wallet holds while retaining detached charge evidence; approved Deposit replacement is rejected during its settlement window; settlement uses post-lock transition time at the exact draft cutoff and records original-payer full XTR compensation refund requests for matched stale or revoked-association charges, review outcomes for mismatches, and replay-safe compensation without consuming holds, spending Wallet Credit, creating an Order, or reviving discarded intake. (`src/private-drf.ts`, `createPrivateDrfHandler`; `src/manager-dashboard.ts`, `handleRecovery`)
- **[refunds]** Permissioned Manager refund decisions with fresh TOTP, CSRF, expected Order version, and redacted audit; full original-payer XTR refunds via persisted pre-Telegram requests and attempts with failed retry, ambiguous `in_review` review, and audited resolution without automatic resend; independent partial Wallet refunds in reverse spend order as source-preserving append-only compensating credits; and permissioned Manager plus redacted customer status reads keeping refund outcomes separate from Order state. (`src/manager-dashboard.ts`, `handleRefundDecision`, `handleRefundsRead`; `src/private-drf.ts`, `createPrivateDrfHandler`, `/private/v1/orders/status`)
- **[wallet-topup-checkout]** Persian Wallet `افزایش موجودی` amount prompt and separate XTR-only Top-Up attempts within configured/Telegram bounds granting equal Wallet Credit only on a settled charge with charge-ID replay safety, shared 15-minute approval plus 5-minute approved settlement grace for non-Deposit subjects with Top-Up replacement guarding, exact XTR/Wallet checkout split proposals with refreshed-split re-confirmation, promotional-first source-aware spends, full-Wallet Deposit settlement without a Telegram invoice, and mixed Wallet holds with XTR-remainder settlement and discard release. (`src/private-drf.ts`, `createPrivateDrfHandler`, `allocateWalletCredit`, `/private/v1/payments/checkout`; `src/telegram-webhook.ts`, `createTelegramWebhookHandler`)
- **[wallet-gift-codes]** Authenticated Persian Wallet read/actions with draft discard, permissioned Manager Gift Code issuance with redacted audit, and shared actor-bound atomic Wallet/intake Gift Code redemption with source-aware append-only grants, exact expiry, concurrency and durable replay idempotency, unchanged pricing, and persistent unrestricted credited balance. (`src/private-drf.ts`, `createPrivateDrfHandler`, `redeemGiftCodeInTransaction`; `src/telegram-webhook.ts`, `createTelegramWebhookHandler`; `src/manager-dashboard.ts`, `handleGiftCodes`)
- **[deposit-settlement]** Native XTR Deposit invoice from a locked Quote with a single active attempt per charge subject, persisted and replayed pre-checkout decisions approving one query per attempt within 15 minutes capped by draft expiry, membership- and transfer-independent success/refund ingestion with retryable PostgreSQL failure and charge-ID deduplication, and atomic settlement into one Order awaiting Manager Acceptance with a settled Deposit and outstanding Final Payment plus pending archive work. (`src/private-drf.ts`, `createPrivateDrfHandler`, `/private/v1/payments/start-settlement`, `/private/v1/payments/events`; `src/telegram-webhook.ts`, `createTelegramWebhookHandler`)
- **[gift-code]** Optional pre-pricing Persian Gift Code step in thesis proposal writing, research-project proposal writing, proposal editing, thesis editing, and article writing (not thesis writing), with explicit skip, fail-closed injected actor-bound redemption handoff, durable rejection replay without duplicate redemptions, recoverable rejected codes, and unchanged Price Offers and Quotes while successful credit stays unrestricted Wallet Credit. (`src/private-drf.ts`, `createPrivateDrfHandler`, `redeemGiftCode`; `src/telegram-webhook.ts`, `createTelegramWebhookHandler`)
- **[thesis-writing]** `/purchase` thesis writing intake collecting university, one of five listed Degrees, free-text Major, and PDF/DOCX proposal, then requiring one findings source (findings chapter PDF/DOCX, validated CSV/XLSX/SAV study data, or affirmative Synthetic Data preserved for Manager handoff) with shared staging validation/cleanup and Degree-based Quote locking. (`src/private-drf.ts`, `createPrivateDrfHandler`, `isValidSav`; `src/telegram-webhook.ts`, `createTelegramWebhookHandler`)
- **[editing-intake]** Proposal and thesis editing intake from required PDF/DOCX source documents with comments accepted as non-empty text, a PDF/DOCX attachment, or both (including Telegram caption text), rejecting invalid attachments without advancing, optional text-only extra details, editing-specific Standard 800/7 and Rush 950/3 terms with locked Quotes split 400/400 or 475/475 independent of thesis writing, and staged source/comment cleanup when replacing an expired draft. (`src/private-drf.ts`, `createPrivateDrfHandler`; `src/telegram-webhook.ts`, `createTelegramWebhookHandler`)
- **[article-writing-source]** Article-writing intake from PDF or DOCX source uploads validated from bytes under the 20 MB cap against actual and declared length, rejecting spoofed, malformed, encrypted, unsafe-entry, and over-expanding files, rechecking draft state after download, revoking staged files on discard/expiry, and sweeping orphans with durable cleanup work while keeping the source step active on invalid uploads and locking Standard/Rush Quotes after optional extra details. (`src/private-drf.ts`, `createPrivateDrfHandler`, `validateSourceFile`; `src/telegram-webhook.ts`, `createTelegramWebhookHandler`)
- **[research-project-intake]** Research-project proposal selection with ordered Persian prompts for study-location university, research title, ten study types, lead researcher, optional other researchers, optional extra details, no Degree or Major, mandatory/skip and 500-word validation, prompt re-rendering after invalid input or attachment rejection, flat 800/950 Standard/Rush offers, and shared Rush Quote locking split 475/475 without creating an Order. (`src/private-drf.ts`, `createPrivateDrfHandler`; `src/telegram-webhook.ts`, `createTelegramWebhookHandler`)
- **[draft-lifecycle]** One live Order Draft per Customer with unique-index conflict guarding, exact one-hour expiry unaffected by Quote lock, discard on outside commands/menus including `/price` and Wallet before destination, stale/duplicate callback rejection with authoritative Persian step recovery, and synchronous intake/Quote removal with detached `work_items` cleanup plus periodic sweep surviving queue failure. (`src/private-drf.ts`, `createPrivateDrfHandler`, `/private/v1/work/sweep`; `src/telegram-webhook.ts`, `createTelegramWebhookHandler`)
- **[thesis-intake]** `/purchase` and menu listing of six Research Services plus Persian thesis proposal intake with ordered prompts, Degree/study-type choices, optional skips, attachment rejection, both offer alternatives refreshed on Manager price changes, stale-offer rejection, and immutable locked Quotes with catalog provenance and floor/remainder installment split. (`src/telegram-webhook.ts`, `createTelegramWebhookHandler`; `src/private-drf.ts`, `createPrivateDrfHandler`; `src/price-catalog.ts`, `STUDY_TYPES`)
- **[pricing-catalog]** Seeded Persian `/price` display of six Research Services with independent Degree prices for thesis proposal writing and thesis writing, flat 800-Star prices for the other four, and validated audited Manager pricing saves rejecting unauthorized, stale, non-integer, out-of-bounds, and inconsistent Rush terms. (`src/price-catalog.ts`, `ensurePriceCatalog`, `readCatalog`; `src/manager-dashboard.ts`, `createManagerDashboard`; `src/private-drf.ts`, `createPrivateDrfHandler`; `src/telegram-webhook.ts`, `createTelegramWebhookHandler`)
- **[paid-outcomes]** Membership-independent authenticated successful-payment and refund routing to ingestion, fail-closed synchronous pre-checkout eligibility bound to an active payer, and private destination resolution for receipts and paid Deliverables without channel membership. (`src/telegram-webhook.ts`, `createTelegramWebhookHandler`; `src/private-drf.ts`, `createPrivateDrfHandler`)
- **[manager-recovery]** Manager access recovery via `POST /managers/customer-access-recovery` requiring the `customer-access-recovery` permission, fresh TOTP, exact pending association and expected version, reason, and non-blank independent Support corroboration, reusing the atomic transfer transition with sibling/attempt invalidation and a redacted audit entry. (`src/manager-dashboard.ts`, `handleRecovery`)
- **[transfer-access]** Customer access transfer through incumbent-private-chat approval with 15-minute single-use opaque tokens, atomic association swap, sibling-token invalidation, non-disclosing pending replies, and commerce attempts bound to access with preserved payer/destination evidence and ineligible unpaid attempts on transfer. (`src/private-drf.ts`, `createPrivateDrfHandler`; `src/telegram-webhook.ts`, `createTelegramWebhookHandler`)
- **[shop-routing]** Persian shop command and menu routing with per-action channel membership rechecks, active-association gating for Customer-specific destinations, fail-closed private DRF authorization, and archive-retention terms without archive references. (`src/telegram-webhook.ts`, `createTelegramWebhookHandler`)
- **[manager-auth]** Password+TOTP Manager sign-in with secure cookies, permissions, CSRF, 30-minute idle/8-hour absolute session expiry, sign-in rate limiting, operator-assisted MFA recovery, offboarding session revocation, and file access scoped to owning Order/Revision Request routes. (`src/manager-dashboard.ts`, `createManagerDashboard`, `offboardManager`, `recoverManagerMfa`)
- **[shop-entry]** Public Telegram webhook with secret validation, membership-gated Persian shop menu, membership-independent Support commands, and fail-closed membership checks. (`src/telegram-webhook.ts`, `createTelegramWebhookHandler`)
- **[customer-verification]** Private-chat own-contact verification via workload-authenticated private DRF with E.164 normalization, PostgreSQL uniqueness/active-association constraints, durable update/action idempotency, per-actor ingress limits, and public ingress exposing only webhook and Manager routes. (`src/private-drf.ts`, `createPrivateDrfHandler`; `src/public-ingress.ts`, `createPublicIngress`; `src/telegram-webhook.ts`, `createTelegramWebhookHandler`)
- **[scope]** Short description of new capability. (`path/to/file.ext`, `SymbolName`)

### Changed
- **[scope]** Behavior or architecture change and *why* it changed. (`path/to/file.ext`)

### Fixed
- **[stale-final-payment]** Reconciled the legacy Spec 03 non-Deposit past-grace Final Payment expectation from `not_applicable` to `compensation_recorded` while past-grace Paid Revision remains `not_applicable`. (`tests/tdd/spec-03-ticket-03-test-04.ts`, `tests/tdd/spec-04-ticket-04-test-05.ts`)
- **[stale-deposit-compensation]** Reconciled legacy Spec 03 ticket-03 revoked-association non-Deposit test expectations to `compensation_recorded`, full XTR compensation refund requests, and transfer-invalidated attempts; the full Spec 03 suite passes (33 tests). (`tests/tdd/spec-03-ticket-03-test-03.ts`, `tests/tdd/spec-03-ticket-03-test-04.ts`)
- **[scope]** Root cause → fix. (`path/to/file.ext`)

### Removed
- **[scope]** What was removed and its replacement, if any.

### Security
- **[scope]** Vulnerability class mitigated or dependency bumped.

### Breaking
- **[scope]** Contract/API/schema/env change. **Migration:** exact step or new key/flag.

### Known Issues / Reverted
- **[scope]** What failed or was rolled back (prevents agents from retrying the same dead end).

---

## [1.2.0] - 2026-12-23

### Added
- **[auth]** Token refresh endpoint with rotating refresh tokens. (`src/auth/refresh.ts`, `rotateRefreshToken`)
- **[cli]** `--dry-run` flag to preview config migrations without writing files. (`src/cli/migrate.ts`)

### Changed
- **[db]** Switched session store from in-memory map to Redis TTL keys to survive restarts. (`src/store/session.ts`)

### Fixed
- **[parser]** Crash on empty frontmatter blocks by guarding null YAML output before key lookup. (`src/parser/meta.ts`)

### Breaking
- **[env]** Renamed `API_KEY` → `SERVICE_API_KEY`. **Migration:** update `.env` and container secrets.

### Verified
- `pytest tests/auth` (pass), `npm run build` (pass)

---

## [1.1.0] - 2026-12-01

### Added
- **[core]** Initial release baseline.
