---
name: progress-tracker-s-02-t-04
---

# Progress Tracker - Spec - 02 - Ticket - 04

**Status:** implementation complete; automated checks pass, live deployment checks pending.

## Implemented
- `src/telegram-webhook.ts` starts a research-project proposal Order Draft from the shop `research-project-proposal-writing` selection, passes the service into the Persian intake prompts, and prompts in the required order: study-location university (`نام دانشگاه محل انجام مطالعه را وارد کنید`), research title (`عنوان طرح تحقیقاتی را وارد کنید`), study type with the ten `STUDY_TYPES` choices, lead researcher, optional other researchers with an explicit skip button, and optional extra details with an explicit skip button. This flow never prompts for Degree or Major. A 422 `invalid_answer` response re-renders the authoritative current-step Persian prompt with its inline option or skip buttons instead of a generic error, and a document or photo at `extra_details` is rejected in Persian and then re-renders that step prompt with its skip button, leaving the draft at the same step and version.
- `src/private-drf.ts` adds service-specific step sequences, mapping `research-project-proposal-writing` to `university`, `title`, `study_type`, `lead_researcher`, `other_researchers`, `extra_details`, and `price_offer`, and treats `other_researchers` as optional. `readOfferTerms` resolves a draft without a Degree to the flat `all` catalog row, so the research-project path presents Standard 800 Stars/7 days and Rush 950 Stars/3 days without a Degree adjustment. Mandatory-field blanks and skips, invalid study types, and extra-details text over 500 words are rejected without advancing, optional explicit skips store `null` on the versioned draft, and selecting the current Rush offer locks the shared immutable Quote snapshot with a 475/475 split and delivery of 3 days without creating an Order, Installment Payment, or payment attempt.

## TDD coverage
- 3 Vitest tests in `tests/tdd/spec-02-ticket-04-test-01.ts` through `tests/tdd/spec-02-ticket-04-test-03.ts` cover: ordered Persian research-project prompts with all ten study-type choices, optional other-researcher and extra-details skips, and no Degree/Major prompts, buttons, or answers; mandatory-field blanks and skips, invalid option rejection, explicit optional skips stored as `null`, 501-word rejection and 500-word acceptance, and same-prompt re-rendering at unchanged step/version after invalid input; and Persian rejection of extra-details documents and photos with prompt re-rendering, Standard 800/7 and Rush 950/3 offers without a Degree adjustment, and Rush selection locking a 950-Star Quote split 475/475 with 3-day delivery and no Order or Installment Payment records.

## Commit history
- 6 `s02-t04` commits (3 red test commits `2257ea5`, `611ff8d`, and `74eedbf`; 3 green feature commits `50e415e`, `963e422`, and `ad7cebe`); prompt re-rendering and flat-Degree offer rationale recorded in `dev/why/order-intake.md`, `dev/why/pricing.md`, and `dev/why/index.md` (`6bc53ec`).

## Verification
- `npx vitest run tests/tdd/spec-02-ticket-04-test-*.ts --testTimeout=30000`: 3 files, 3 tests passed.
- `npm test`: 68 files, 68 tests passed on 2026-12-26.
- `npx tsc --noEmit`: reports only the pre-existing missing Node types (`node:crypto`, `Buffer` in `src/manager-dashboard.ts`, `src/private-drf.ts`, and ticket-05/06 tests) and `session` possibly-undefined errors in `src/manager-dashboard.ts` (lines 341, 382, 505); no errors from ticket-04 source or tests.

## Unverified deployment checks
- Live Telegram rendering of the research-project Persian prompts and ten study-type buttons, invalid-answer and attachment prompt re-renders, live Rush callback locking and Persian receipt display, production PostgreSQL persistence of research-project answers and Quotes, and absence of downstream Order/Installment Payment records against live infrastructure have not been exercised; tests use PGlite as the real local PostgreSQL engine, controlled time, and stubbed Telegram and private DRF boundaries.
