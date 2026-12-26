---
name: progress-tracker-s-01-t-02
---

# Progress Tracker - Spec - 01 - Ticket - 02

**Status:** implementation complete; automated checks pass, live deployment checks pending.

## Implemented
- `createPrivateDrfHandler` in `src/private-drf.ts` exposes `POST /private/v1/customer-identity/verify-contact` only with a matching Bearer workload credential (timing-safe comparison), rejecting absent/invalid credentials with 401 and hiding Manager cookies and supplied Customer IDs as identity evidence.
- Verification accepts only private-chat, non-forwarded own contact whose `contact.user_id` matches the Telegram actor, and rejects group chats, forwarded metadata, mismatched contacts, typed numbers, usernames, and intake names with 422 `invalid_contact`. Phone numbers are normalized to E.164 (including unambiguous Telegram `+`-less form); conflicting accounts receive 409 `conflict` with no association or Customer data.
- Real local PostgreSQL via PGlite enforces one Customer per normalized phone and at most one active association per Telegram user transactionally, including concurrent submissions; existing active associations return `customer_active` and the same Customer ID.
- Bot mutations require `Idempotency-Key` equal to `<update_id>:<action>`; identical replay returns the stored durable outcome (including across handler instances), while key reuse with different input conflicts, and missing/malformed/mismatched keys return 422 without blocking valid retries.
- Per-actor private ingress rate limits return 429 `rate_limited`; malformed bodies return 422 `invalid_request`; PostgreSQL unavailability returns 503 `dependency_unavailable`; responses and routine logs omit phones, secrets, and Customer data. `createTelegramWebhookHandler` in `src/telegram-webhook.ts` forwards private own-contact updates with the workload credential and update/action idempotency key and replies with safe Persian messages.
- `createPublicIngress` in `src/public-ingress.ts` routes publicly only `/telegram/webhook` and `/managers/**`, returning 404 and never exposing private DRF routes.

## TDD coverage
- 11 Vitest tests in `tests/tdd/spec-01-ticket-02-test-01.ts` through `-11.ts` cover: private own-contact verification and repeat lookup; rejection of group/forwarded/mismatched/typed/username/intake evidence; E.164 and unambiguous +-less normalization with phone uniqueness; concurrent phone and actor races; durable idempotent replay and key-reuse conflict across handlers; webhook-to-private-DRF forwarding with derived idempotency key; missing/malformed/mismatched idempotency key rejection; webhook rejection of forwarded contacts without logging leakage; credential isolation, supplied Customer ID/cookie rejection, per-actor 429 limits, and log hygiene; malformed body 422 and PostgreSQL unavailable 503 outcomes; and public ingress route isolation excluding private DRF routes.

## Commit history
- 22 `s01-t02` commits (11 red test commits and 11 green feature commits) from `aa133c8` through `4e3257d`; rationale recorded in `dev/why/customer-identity.md`, `dev/why/idempotency.md`, `dev/why/private-ingress.md`, and `dev/why/local-postgresql.md` (`04e3ab1`).

## Verification
- `npm test`: 34 files, 34 tests passed.
- `npx tsc --noEmit`: fails only on missing Node types (`node:crypto`/`Buffer` in `src/manager-dashboard.ts`, `src/private-drf.ts`, `tests/tdd/spec-01-ticket-05-test-08.ts`) and existing `session` possibly-undefined errors in `src/manager-dashboard.ts`.

## Unverified deployment checks
- Actual Caddy, Docker, VPS, and separate Django DRF process deployment has not been exercised; tests use PGlite as the real local PostgreSQL engine rather than a live PostgreSQL server. Real Telegram forwarding/contact updates, production workload credential provisioning/rotation, Caddy private-route non-publication, live concurrency/rate-limit persistence across processes, and deployed log retention have not been verified against live infrastructure.
