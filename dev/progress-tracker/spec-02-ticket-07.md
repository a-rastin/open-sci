---
name: progress-tracker-s-02-t-07
---

# Progress Tracker - Spec - 02 - Ticket - 07

**Status:** implementation complete; automated checks pass, live deployment checks pending.

## Implemented
- `src/private-drf.ts` registers `thesis-writing` with the ordered steps `university`, `degree`, `major`, `proposal`, `findings_chapter`, `findings_chapter_file`, `study_data_available`, `study_data_file`, `synthetic_data`, and `price_offer`. Intake accepts only an affirmative `yes` or `no` at the findings/study-data availability questions and only `yes` at `synthetic_data`, transitions branches after the answer is validated, and sends every findings branch to `price_offer` so the selected Degree's independent Base Price and thesis-writing delivery settings present Standard/Rush offers and lock the immutable Quote.
- The findings branch requires a valid PDF/DOCX findings-chapter file and bypasses the study-data and Synthetic Data questions; without a chapter, an available study-data branch requires valid CSV/XLSX/SAV bytes on the same bounded download and post-download recheck path, while declining both requires the affirmative Synthetic Data choice. `proposal`, `findings_chapter_file`, and `study_data_file` join `source_document` and `comments` as validated file-answer steps sharing the 20 MB cap, content validation, draft recheck, transactional staging, discard/expiry deletion, and orphan-sweep preservation by `staged_id`; rejected or stale submissions leave the current step and answers unchanged so they cannot switch branches or record a second findings source. The affirmative choice is stored in `answers.synthetic_data` for Manager handoff after settlement; the shop does not generate data or block the normal Quote path.
- Study-data content validation accepts strict UTF-8 CSV with a header and consistent multi-column rows, XLSX ZIP packages containing `[Content_Types].xml` and `xl/workbook.xml` under the DOCX entry/expansion checks, and SAV files by `$FL2` header, endian layout, nominal case size, compression 0–3, and dictionary walk to the type 999 terminator with bounded type 2 variable, type 7 extension (including UTF-8 encoding), and type 6 document records plus a required variable dictionary. Disallowed, spoofed, oversized, or malformed uploads return 422 `invalid_answer` without staging. Degree validation uses own-property lookup so only the five listed Degrees, not prototype keys, can advance.
- `createTelegramWebhookHandler` in `src/telegram-webhook.ts` routes `thesis-writing` from the shop selection and `start-intake`, renders the Persian proposal, findings-chapter, study-data, and Synthetic Data prompts and inline options, forwards document descriptors at `proposal`, `findings_chapter_file`, and `study_data_file`, and re-renders prompts on rejection without advancing.

## TDD coverage
- 9 Vitest tests in `tests/tdd/spec-02-ticket-07-test-01.ts` through `tests/tdd/spec-02-ticket-07-test-09.ts` cover: the findings-chapter PDF branch collecting university, Degree, free-text Major, and proposal, bypassing study-data and Synthetic Data, and locking the Degree Standard Quote at 3000/21 split 1500/1500; rejecting disallowed, spoofed, oversized, and malformed study-data uploads before accepting valid CSV and locking the PhD Quote at 2800/21 split 1400/1400; malformed, header-only, and truncated-dictionary SAV rejection without staging; non-listed Degree rejection; valid UTF-8 SAV with character-encoding extension reaching the Price Offer and locking a Masters Quote; the Synthetic Data branch advancing only on affirmative `yes`, rejecting stale submissions, preserving the choice for Manager handoff, and locking the Degree Quote; and valid SAV with a standard document record reaching the Price Offer and locking the PhD Quote.

## Commit history
- 18 `s02-t07` commits: 9 red test commits `2f0c85f`, `ca2ce38`, `8156efa`, `0f48732`, `4f7f4a4`, `9b336ba`, `ce1d0fb`, `ffab724`, and `3b4e7e9`; 9 green/fix feature commits `74dbeff`, `919bd98`, `a8d3078`, `538ba86`, `63342e8`, `6e01099`, `4be760b`, `bead87b`, and `9c05c01`; SAV study-data validation rationale recorded in `dev/why/private-staging.md` and `dev/why/index.md` (`a06bb97`).

## Verification
- `npx vitest run tests/tdd/spec-02-ticket-07-test-*.ts --testTimeout=30000`: 9 files, 9 tests passed.

## Unverified deployment checks
- Live Telegram thesis-writing flows for Persian prompts, document download with the bot token, real 20 MB PDF/DOCX and CSV/XLSX/SAV validation against production files, deployed queue worker cleanup of proposal/findings/study-data attachments on discard or expiry, and production VPS or PostgreSQL storage for staged bytes have not been exercised; tests use PGlite as the real local PostgreSQL engine, controlled time, and stubbed Telegram and private DRF boundaries.
