---
name: progress-tracker-s-05-t-02
---

# Progress Tracker - Spec - 05 - Ticket - 02

**Status:** implementation complete; automated tests were run during implementation, not re-run in this documentation step; live deployment checks pending.

## Implemented
- Extended workload-authenticated `POST /private/v1/revision-requests` with action `edit-revision-request` for the owning Customer to replace an open Revision Request's text or DOCX before confirmation. Submission also accepts an optional DOCX alongside text. Private file handling reuses the shared `validateSourceFile` rules (20 MB cap checked against actual bytes and declared size, content-based type validation, DOCX-only) and rejects invalid or oversized files with 422 before changing content version or releasing holds. Validated files are stored in `revision_files` keyed by `revision_request_id`; Customer Order history and authorized Manager Order detail expose only file `id`, `content_type`, and `byte_length` without Telegram references.
- A valid edit increments `content_version`, clears `reviewed_content_version`, replaces the request's `revision_files` row when a new DOCX is supplied, and preserves `submitted_at`, the Free Revision reservation, and the locked `fee_stars`. Non-open requests and mismatched `content_version` edits return 409; prior review and confirmation against an older version or without a current-version review are rejected, and confirmation locks content against later edits.
- Edits invalidate any active `paid_revision:<revisionId>` settlement attempt and release its active Wallet holds, so stale pre-checkout requests are rejected and a settled-fee edit requires fresh Manager review without opening a new payment attempt or spending again. A later verified charge for a non-active attempt (invalidated or already settled) is routed through the shared compensation rules as a `requested` refund with a `pending` refund attempt, associated with the owning Order for `paid_revision:<revisionId>` subjects, while the revised request remains unchanged.
- Added permissioned Manager revision file retrieval at `/managers/revision-requests/:revisionRequestId/files/:fileId`, requiring a live `fulfilment` session, matching both Revision Request and file IDs, downloading from Telegram at request time, writing a `revision_file_access` audit entry, and returning 404 for mismatched owners or generic Order/public file routes.

## TDD coverage
- 3 Vitest tests in `tests/tdd/spec-05-ticket-02-test-01.ts` through `tests/tdd/spec-05-ticket-02-test-03.ts` cover: replacing a text Revision Request with a validated DOCX before confirmation, including content-version increment, preserved submission time and locked fee, review/attempt invalidation, hold release, rejection of invalid/oversized files and stale actions, late-charge compensation without applying it, and Manager file access restrictions; late verified charge for an attempt invalidated by an edit compensated through shared rules against the owning Order with Customer and authorized Manager refund visibility; and a settled Paid Revision fee retained on the same request through edit, invalidated review requiring fresh Manager review before confirmation with no new attempt or recharge, and confirmed content locked against later edits.

## Commit history
- 6 `s05-t02` red/green commits: 3 red test commits `a422159`, `0e78ad3`, and `e6b8a54`; 3 implementation commits `6b6ff11`, `561f8ec`, and `77347c5`. Rationale recorded in `a4a71b8`.

## Verification
- Not run in this documentation subagent step, per instruction; implementation commits were preceded by red/green test steps for each slice. No production source or test files were modified in this step.

## Unverified deployment checks
- Live Customer DOCX upload/download through Telegram for revision submissions and edits, live Manager revision file retrieval against session, CSRF, and `fulfilment` permission cookies, production database migration of the `revision_files` table, live Manager review/confirmation forms against edited content versions, and live Telegram Stars late-payment compensation flows have not been exercised outside tests. Tests use PGlite as the local PostgreSQL engine and stubbed Telegram boundaries with controlled time and outcomes; live deployment checks remain pending.
