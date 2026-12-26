# Order history

## Only Orders with a settled Deposit appear in Customer history

**Id:** 0e0178f9-58f4-4e25-9a92-9d6927489cbd
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-04.md; dev/tickets/spec-04/ticket-02.md; dev/system-design.md §9; src/private-drf.ts; tests/tdd/spec-04-ticket-02-test-01.ts; tests/tdd/spec-04-ticket-02-test-04.ts; tests/tdd/spec-04-ticket-02-test-05.ts; commits 6feb72b, bcd4d6d, f02d5b5
**Revisit when:** Order confirmation derives from another record, or Customer history must show unconfirmed intake attempts

`POST /private/v1/orders/history` serves both `read-order-history` and `read-order-detail` only for an active associated Customer in a private chat matching the acting Telegram ID. Both reads require an `orders` row owned by that Customer with an existing `installment_payments` row for kind `deposit` and status `settled`; unconfirmed intake, stale or compensated Deposits, and other Customers' Orders are absent from list pages, and a direct detail request returns 404 `not_found`. The Order projection includes service, status, locked Quote, and ordered Installments, but no Customer ID, phone, payer or charge identifier, payment evidence, or archive reference. If private DRF is unconfigured, unreachable, or rejects the read, the bot keeps the safe Persian empty-history or not-found reply.

**Reason:** spec-04 and ticket-02 define a confirmed Order as one created by a settled Deposit and require history to show the Research Service, locked Quote, both Installment Payments, and fulfilment status separately while never exposing unconfirmed drafts, stale Deposits, other Customers' Orders, or raw payment/archive references. Deriving confirmation from the settled Deposit record rather than Order row existence or a status allow-list keeps rejected, cancelled, and future lifecycle states visible in history while excluding any Order whose Deposit did not settle; scoping detail reads by both Customer ownership and the same settled-Deposit predicate, and answering 404 for foreign or unconfirmed IDs, prevents the detail endpoint from confirming that another Customer's or unconfirmed Order exists. The empty/not-found fallback avoids surfacing partial or unauthorized data when the read fails. The confirmation rule, field separation, exclusions, and redaction are confirmed by the specification, design, and ticket; the query filter, response shape, and fail-safe bot text are inferred from the implementation and tests.

**Rejected alternative (inferred):** rely only on Order rows already being created after settlement, or filter history by active lifecycle statuses, and return 403 or distinct errors for foreign/unconfirmed detail IDs. Relying on row creation fails if legacy or unconfirmed rows exist, and status filtering would hide Rejected or Cancelled Orders that spec-04 requires retained in history; distinguishing 403/404 or foreign/unconfirmed leaks existence that the design's 404-for-outside-view and ticket privacy rules avoid.

## Order history pages and callbacks are bounded and revalidated server-side

**Id:** bc74a9b4-171f-41eb-988b-dbbcb0a6f20e
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/tickets/spec-04/ticket-02.md; dev/system-design.md §9; src/private-drf.ts; src/telegram-webhook.ts; tests/tdd/spec-04-ticket-02-test-01.ts; tests/tdd/spec-04-ticket-02-test-02.ts; tests/tdd/spec-04-ticket-02-test-03.ts; tests/tdd/spec-04-ticket-02-test-05.ts; commits 6feb72b, 73c096a, 2e5ce5e
**Revisit when:** Order history needs cursor paging, configurable page size, or additional callback actions

The history read returns 10 Orders per page, newest first by `created_at` then `id`, with `page`, `page_size`, `total`, and `has_next`; a page that is missing, non-positive, or not a safe integer defaults to 1, and the bot renders `بعدی` only when `has_next` and `قبلی` when the returned page is greater than 1. `سفارش‌های من` is normalized to `/subscriptions` before the private-chat command gate, so both entry points share the same membership and association checks and destination. `orders:page:<n>` and `orders:detail:<orderId>` callbacks first repeat public-channel membership and active-association checks, then use the private DRF read; detail callbacks look up the Order by ID on the server rather than trusting the callback payload.

**Reason:** the design requires an authorized actor and bounded cursor for Order history, and ticket-02 requires pagination that works from both entry points and membership/association rechecks on navigation and detail callbacks. Bounded pages keep large histories from becoming one Telegram message, a stable `created_at`/`id` ordering plus server-computed `has_next` keeps page boundaries deterministic, and normalizing the Persian label at the command gate prevents a separate branch from skipping the access checks. Rechecking gates and re-reading the Order under the actor's Customer scope on callbacks prevents forged or replayed callback data from bypassing membership loss or reading another Customer's Order. Pagination, callback rechecks, and entry-point parity are confirmed by the design and ticket; page size 10, page-number callbacks, ordering, and invalid-page default are inferred from the implementation and tests.

**Rejected alternative (inferred):** return all Orders in one message or trust the callback's order/page values without rechecking access, and handle سفارش‌های من in a separate branch. Unbounded lists exceed message limits and the bounded-list contract, trusting callback data or a separate branch risks bypassing membership, association, or ownership checks.
