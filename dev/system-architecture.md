# System Architecture

Open Science is a Persian-language Telegram shop for research writing and editing. A Customer orders, pays, receives files, and requests revisions through the bot. A Manager reviews and fulfils Orders through the dashboard. Django owns the shop's decisions and records; Telegram provides Customer interaction, native Stars payments, and the private file archive.

## 1. Purpose and vocabulary

This document defines runtime structure, module responsibilities, information ownership, and recovery behavior. See the [requirements](user-requirements.md) for the six Research Services, their intake flows, and initial commercial settings. Use the [glossary](glossary.md): a **Price Offer** is not a **Quote**, an **Order Draft** is not an **Order**, and **Wallet Credit** is not **Telegram Stars**.

## 2. System boundary and governing decisions

- The shop runs on one VPS under Docker Compose. Caddy terminates HTTPS and exposes the Aiogram 3 webhook and Django Unfold dashboard. Django REST Framework (DRF) provides a private, authenticated interface to Aiogram; it is not a public storefront. PostgreSQL and Valkey are private to the deployment.
- The public Telegram channel gates Customer use of the bot. The private Telegram channel is the file archive, not a Customer interface. The Telegram Support Account and email are human-operated channels. The bot Support menu points to `@open_science_admin`; payment support also handles Telegram's required `/paysupport` command.
- [ADR-001](ADR/ADR-001.md) governs the one-hour Order Draft, immediate discard on leaving its flow, and refund of stale successful payments. [ADR-002](ADR/ADR-002.md) makes every Gift Code redemption unrestricted Wallet Credit, including a code entered during intake. It overrides service-restricted discount wording in the requirements.
- A verified phone number identifies a Customer. Telegram accounts and chats are access and delivery channels, not ownership keys. Managers authenticate independently through Django accounts and permissions.
- The Manager performs the work and prepares Deliverables outside the application. The application captures the Synthetic Data choice where relevant; the Manager is responsible for identifying simulated data in the work. No automated research or drafting engine is in scope.

## 3. Subsystem decomposition

```text
Customer ── Telegram webhook ── Caddy ── Aiogram ── private DRF ─┐
Manager ── browser / HTTPS ──── Caddy ── Django Unfold ──────────┤
                                                                v
                                                        Django modules
                                                         |           |
                                                   PostgreSQL      Valkey
                                                 durable records   Celery queue
                                                                   + bot navigation
                                                                      |
                                                              Celery workers
                                                                      |
                                                        Telegram Bot API / archive
```

Aiogram adapts Telegram updates, checks channel membership, and renders Persian messages and menus. It calls the Telegram Bot API for interaction and synchronous pre-checkout responses. Django owns authorization and business transitions, whether invoked from DRF, Unfold, or a worker. Unfold does not bypass domain rules. Celery workers use the same Django modules to execute background actions, including document sends and refunds through the Bot API.

## 4. Subsystems and modules

| Subsystem | Django modules | Interface and responsibility |
| --- | --- | --- |
| Identity and access | `users`, `support` | Verify Customer identity by Telegram contact sharing, map authorized Telegram identities to Customers, and direct support requests. Django authorizes Manager actions; support-mediated Order decisions are recorded by `orders`. |
| Intake and pricing | `catalog`, `orders`, `quotes` | Validate service-specific Order Drafts, present both totals, lock Quotes only from a current Price Offer, and enforce Order transitions and deadlines. Catalog edits do not alter existing Quotes. |
| Commerce | `payments`, `wallet`, `discounts`, `referrals` | Settle charges, deduplicate Telegram payment events, maintain source-aware Wallet entries, redeem Gift Codes, and award Referral Rewards. Bot and dashboard callers cannot edit balances or successful payment records directly. |
| Fulfilment | `deliverables`, `revisions` | Register private file references, gate release, record successful sends, and manage Revision Requests and Free Revision entitlement. Callers request delivery without knowing Telegram file identifiers or retry rules. |
| Operations | `notifications`, `audit` | Track automated notices and Manager actions. Dashboard revenue statistics use recorded payments, refunds, and Wallet entries, not current prices or issued invoices. |

Keep Telegram integration at a seam: production calls the Bot API; tests provide controlled Telegram outcomes through the same interface. Keep pricing, eligibility, and settlement behind domain interfaces used by the bot, dashboard, and workers instead of duplicating rules in the adapters.

## 5. Information ownership

| Information | Authoritative owner and storage |
| --- | --- |
| Customer identity and access | `users` in PostgreSQL owns the verified normalized phone number and authorized Telegram association. A Telegram username or chat alone cannot transfer ownership. Original payer and charge identifiers remain attached to the payment if the Customer changes Telegram accounts. |
| Intake and history | `orders` owns Order Draft data and expiration, Order state, and Manager decisions in PostgreSQL. Valkey holds transient bot navigation; it cannot extend a draft, revive a discarded draft, or confirm an Order. Temporary draft files are removed with the draft. |
| Prices and commitments | `catalog` owns current rates and Standard/Rush settings, with independent Base Prices by Degree where applicable. `quotes` owns each locked total, installments, and delivery terms. |
| Money and promotions | `payments` owns separate Deposit and Final Payment records for a Quote, payment attempts, external charge references, and refund outcomes. `wallet` owns source-aware credit entries; `discounts` owns Gift Code eligibility and redemption; `referrals` owns attribution and rewards. Telegram is authoritative for XTR charges and refunds. |
| Files and revisions | The private Telegram channel is authoritative for registered file bytes. PostgreSQL owns their association with an Order or Revision Request, authorized use, archive references, delivery evidence, and revision entitlement. Private VPS storage stages uploads, downloads, and draft files temporarily; it is not a second archive or a public file server. |
| Jobs and audit | Persistent Valkey is Celery's execution queue. PostgreSQL owns business deadlines, pending actions reflected in domain state, recorded outcomes, and Manager audit history. Queue state does not establish that a business action completed. |

## 6. End-to-end behavior

1. **Enter the shop.** The bot checks public-channel membership on every Customer action, including after purchase. It must be a channel administrator to check other users reliably. Actions that access shop data are bound to the verified Customer. The latest valid Invitation Link before the Deposit confirms the Order determines its referral attribution; later invitations do not change that Order.
2. **Build and price an Order Draft.** Validate the service-specific fields, text limits, and permitted attachments. The one-hour limit starts when the draft is created. A Customer action outside the flow discards the draft before that action proceeds. Recalculate both totals at selection: if either changed, show the updated Price Offer and ask the Customer to choose again. Selecting a current offer locks the Quote without extending the draft lifetime. Gift Code Redemption grants Wallet Credit independently of the draft.
3. **Settle the Deposit.** A Customer can use Wallet Credit, Telegram Stars, or both. Spend Gift Code and Referral Reward credit before customer-funded Wallet Top-Up credit. For mixed settlement, reserve the Wallet portion against concurrent spending and invoice only the XTR remainder. Pre-checkout approval is not proof of payment. A valid successful charge, or settlement entirely from Wallet Credit, consumes the Wallet portion and confirms the Order exactly once against a live draft. Expiration or discard releases any reservation. A successful XTR charge for a stale draft triggers a full refund without recreating the Order or retaining discarded intake data.
4. **Review and fulfil.** A confirmed Order awaits Manager Acceptance. Acceptance starts the quoted delivery period; the thesis-proposal title remains editable until then. Order Rejection retains the Order in history and refunds the entire Deposit to its original sources. Customer Cancellation goes through Support and a recorded Manager decision. An XTR charge can be refunded in full or not at all; the Wallet portion can be refunded separately, including in part, and is never paid out as XTR. Wallet refunds preserve funding provenance.
5. **Collect Final Payment and deliver.** Track the due date separately from readiness. When the work is ready for release and the Manager has registered its package, the bot notifies the Customer and collects the locked Final Payment. Workers release the registered Deliverable only after settlement and only to the authorized Customer destination. A successful Telegram send, not an invoice, a queued job, or archive upload, establishes delivery and starts the one-month Free Revision window. A fully paid, successfully delivered Order earns its referrer one 100-Star Referral Reward only if the Order used direct XTR or spent Wallet Top-Up credit; gifts and rewards alone do not qualify.
6. **Handle revisions and top-ups.** A Revision Request accepts text or a DOCX file and remains editable until Manager confirmation. Assess the single Free Revision at submission against the first successful delivery; concurrent requests cannot each consume it. The Manager reviews Paid Revisions before the Customer pays; confirmation follows settlement and starts the four-day revision period. Wallet Top-Ups issue customer-funded Wallet Credit only after a successful XTR payment.

## 7. Failure and availability boundaries

- **Telegram ingress and payments.** Verify the webhook secret and deduplicate updates and external charges. Answer pre-checkout on the synchronous path within Telegram's ten-second window; do not approve if the invoice or eligibility cannot be validated in time. Once Telegram has charged the Customer, account for the outcome even if channel membership changed. A membership gate must not drop successful-payment events.
- **Database and queue.** Without PostgreSQL the shop cannot accept state changes or approve payments safely. Valkey outages interrupt bot navigation and jobs, not the recorded Order and payment history. Reconcile due or stuck work from business state when the queue returns, including changes committed before a failed enqueue. Workers tolerate redelivery. Long-term deadlines do not live only in delayed messages.
- **External side effects.** A timeout is not proof a call failed. Record attempts and reconcile with available Telegram evidence. Retry confirmed failures without charging again; surface ambiguous sends or refunds for Manager review rather than promising exactly-once Telegram sends or issuing untracked refunds. An uncertain send does not start a revision window or earn a reward.
- **File archive.** A failed upload does not register a file. If the archive or Customer chat is unavailable after Final Payment, preserve the paid Order and allow recovery without a second charge. If the archive copy is lost, a Manager can restore the intended package before another delivery attempt. A database backup restores references, not missing Telegram bytes.
- **Single VPS.** A host outage can take the bot, dashboard, database, and workers offline together. The dashboard can still review persisted records during Telegram-only outages. Restore from tested off-host PostgreSQL backups and reconcile with Telegram and the archive before resuming financial and delivery jobs.

## 8. System-wide constraints

- Keep the Customer interface Persian and right-to-left where Telegram supports it. Preserve the required commands, two-column menu with emoji, and service-specific intake steps.
- Prices and payments use whole Stars. XTR is the only external payment currency; Wallet Credit is non-withdrawable. Do not expose payment identifiers, private archive references, phone numbers, or document contents in public responses or routine logs.
- Restrict the archive, temporary storage, PostgreSQL, DRF, and Valkey to authorized actors. Authenticate Managers and audit their changes. Delete expired or discarded Order Draft data while retaining only the financial trace needed to reconcile a stale payment.
- Validate file types and sizes at ingress and account for differing Bot API send and download limits. Never publicly serve uploaded HTML or Customer files. Validate Deliverable contents against the required proposal, thesis, or article package.
- Keep the specified application stack. Repository TDD uses TypeScript and Vitest to exercise observable outcomes through application interfaces.

## 9. Requirements responsibility map

| Requirements | Responsible subsystem |
| --- | --- |
| Commands, menus, price display, membership, and support | Aiogram, identity and access, intake and pricing |
| Six intake paths, Degree pricing, Standard/Rush, and locked installments | Intake and pricing |
| Telegram Stars, Wallet Top-Ups, Gift Codes, referrals, payment tracking, and refunds | Commerce |
| Manager review, deadline start, and Order history | Intake and pricing, exposed through Unfold |
| Package release, successful delivery, and free and paid revisions | Fulfilment with commerce |
| Customer management, pricing settings, automated notices, revenue, and Manager activity | Unfold with the owning modules; operations for notification and audit records |

## 10. Rationale and evolution

One Django application keeps Order and money changes in PostgreSQL transactions without independently deploying commerce modules. Private DRF keeps Telegram interaction outside Django without giving Aiogram direct database access. Valkey separates slow background work from time-sensitive bot responses; reconciliation covers the gap between a committed change and queue publication. Keeping file authority in the private Telegram channel avoids permanent VPS document storage but makes archive retention and permissions operational requirements.

[System design](system-design.md) should define account recovery and sessions, payment allocation and rounding, interface contracts and state transitions, file limits and retention, retry and reconciliation schedules, and recovery targets. Split deployment or add another file store only when measured load or recovery requirements justify it.

Platform references: [Telegram Bot API](https://core.telegram.org/bots/api) and [Telegram Stars payments](https://core.telegram.org/bots/payments-stars).
