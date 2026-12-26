---
name: progress-tracker-s-02-t-06
---

# Progress Tracker - Spec - 02 - Ticket - 06

**Status:** implementation complete; automated checks pass, live deployment checks pending.

## Implemented
- `src/private-drf.ts` registers `proposal-editing` and `thesis-editing` with the ordered steps `source_document`, `comments`, `extra_details`, and `price_offer`, starting both services at `source_document` with the Persian proposal or thesis source prompt and requiring a valid PDF/DOCX source document. At `comments` either service accepts non-empty text, a validated PDF/DOCX attachment staged through the same private staging rules as the source, or both: a staged answer stores `staged_id`, `content_type`, and `byte_length` plus `text` when the supplied text is non-blank, while text-only answers are accepted only at `comments` and still rejected at file-only steps. The next `extra_details` step stays optional and text-only up to 500 words.
- `createTelegramWebhookHandler` in `src/telegram-webhook.ts` routes both editing services from the shop selection and `start-intake`, presents the service-specific Persian source prompt, forwards PDF/DOCX documents at `source_document` and `comments`, passes a non-empty Telegram caption as the comments value so text and an attachment are retained together, and rejects invalid comment attachments in Persian by re-rendering the comments prompt without advancing or storing an answer. After `extra_details` the bot presents the editing service's own Standard 800 Stars/7 days and Rush 950 Stars/3 days offers; selecting either locks an immutable Quote split 400/400 for Standard or 475/475 for Rush without creating an Order or payment attempt.
- `thesis-editing` locks Quotes from its own seeded catalog rates and periods, independent of `thesis-writing` settings. Starting a service when the Customer already has an expired editing draft records `draft_cleanup` work and deletes that draft's staged source and comment rows in the same start transaction before replacing the draft, and the orphan sweep keeps staged rows referenced by either an accepted `source_document` or `comments` answer.

## TDD coverage
- 5 Vitest tests in `tests/tdd/spec-02-ticket-06-test-01.ts` through `tests/tdd/spec-02-ticket-06-test-05.ts` cover: proposal editing from PDF source through rejected invalid comments attachment, text-only comments, optional extra-details skip, Standard 800/7 offer, and locked 400/400 Quote with no Order, payment attempt, archive copy, or Telegram deletion; thesis editing retaining comment text alongside an attached PDF in the draft; thesis editing accepting caption text with a PDF comment document in one Telegram message and retaining both while advancing; thesis editing locking Standard 800/7 and Rush 950/3 Quotes split 400/400 and 475/475 from its own terms rather than thesis writing settings; and replacing an expired editing draft revoking staged source and file-only comment files with detached cleanup work.

## Commit history
- 5 red test commits `7488358`, `9bf32d8`, `24bc3a5`, `7d44198`, and `afba4a5`; 5 green feature commits `1cb7165`, `48e29af`, `5e137fb`, `4908bee`, and `684caef`; editing-comments and expired-draft staging cleanup rationale recorded in `dev/why/order-intake.md`, `dev/why/private-staging.md`, and `dev/why/index.md` (`76ad91c`).

## Verification
- `npx vitest run tests/tdd/spec-02-ticket-06-test-*.ts --testTimeout=30000`: 5 files, 5 tests passed.

## Unverified deployment checks
- Live Telegram proposal and thesis document download with the bot token, real 20 MB PDF/DOCX validation for editing sources and comments, live Persian prompt and caption-forwarding behavior, deployed queue worker cleanup of staged editing files on expired-draft replacement, and production VPS or PostgreSQL storage for staged bytes have not been exercised; tests use PGlite as the real local PostgreSQL engine, controlled time, and stubbed Telegram and private DRF boundaries.
