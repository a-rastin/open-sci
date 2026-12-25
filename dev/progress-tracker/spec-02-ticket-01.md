---
name: progress-tracker-s-02-t-01
---

# Progress Tracker - Spec - 02 - Ticket - 01

**Status:** implementation complete; automated checks pass, live deployment checks pending.

## Implemented
- `src/price-catalog.ts` adds `ensurePriceCatalog` and `readCatalog`: a lazy, idempotent PostgreSQL seed (`catalog_services`, `catalog_prices`, `audit_entries`) for the six Research Services in requirements order. Thesis proposal writing seeds 1,000/900/800/800/700 Stars across the five Degrees, thesis writing seeds 3,250/3,000/2,800/2,800/2,500, and the other four services seed one flat 800-Star row with sentinel Degree `all`. Thesis writing starts at 21/7 days with an 800-Star Rush surcharge; the other five, including thesis editing, start at 7/3 days with a 150-Star surcharge.
- `createPrivateDrfHandler` in `src/private-drf.ts` exposes `POST /private/v1/catalog/prices` behind the workload credential: `read-prices` returns `prices_read` with all services and base prices, malformed or unknown actions return 422 `invalid_request`, and catalog read failures return 503 `dependency_unavailable`.
- `createTelegramWebhookHandler` in `src/telegram-webhook.ts` handles the `prices` destination (for `/price` and its menu equivalent) through the private DRF interface and renders Persian service and Degree labels with Standard/Rush totals and delivery periods; each listed Degree shows its own Standard and Rush totals, while flat services render one Standard/Rush pair. A private DRF failure falls back to the safe generic response.
- `createManagerDashboard` in `src/manager-dashboard.ts` provides the Manager pricing read and the Unfold pricing action as a private DRF-style GET/POST pair: session, CSRF, and `prices` permission are required; non-form bodies return 400, missing permission returns 403, stale `version` returns 409, unknown service or Degree returns 404, and non-integer terms, durations at or below zero, totals below two Stars or above the invoiceable ceiling, non-positive surcharges, or a Rush alternative that is not both more expensive and faster return 422 while leaving stored terms unchanged. A successful save updates only the named service and Degree (or the single `all` row, or only delivery terms when `basePrice` is omitted), increments the service version, appends one audit entry, returns 204, and is immediately visible on `/price`.

## TDD coverage
- 2 Vitest tests in `tests/tdd/spec-02-ticket-01-test-01.ts` and `tests/tdd/spec-02-ticket-01-test-02.ts` cover the seeded Degree and flat price tables, Persian `/price` output for all six services and both options, equal-seeded Degrees remaining independently editable, unauthorized and stale-form rejection, non-integer/non-positive/out-of-bounds/inconsistent-Rush rejection with unchanged effective terms, exactly one audit entry per successful save, immediate reflection on `/price`, and delivery-term-only and single-price saves leaving every other service and price untouched.

## Commit history
- 4 `s02-t01` commits (2 red test commits `68813ba` and `0d5829a`, 2 green feature commits `d8531e7` and `2859692`); catalog seeding rationale recorded in `dev/why/pricing.md` (`c8f6e0d`).

## Verification
- `npx vitest run tests/tdd/spec-02-ticket-01-test-*.ts --testTimeout=30000`: 2 files, 2 tests passed.
- `npm test`: 54 files, 54 tests passed.
- `npx tsc --noEmit`: reports only existing missing Node types (`node:crypto`, `Buffer` in `src/manager-dashboard.ts`, `src/private-drf.ts`, and ticket-05/06 tests) and `session` possibly-undefined errors in `src/manager-dashboard.ts` (lines 341, 382, 505); no errors from `src/price-catalog.ts` or the ticket-01 tests.

## Unverified deployment checks
- A live Django/Unfold admin action, production PostgreSQL seeding and concurrent pricing saves, deployed private DRF price reads, and real Telegram `/price` command and menu delivery with Persian glyph rendering have not been exercised against live infrastructure; tests use PGlite as the real local PostgreSQL engine and stubbed Telegram and private DRF boundaries.
