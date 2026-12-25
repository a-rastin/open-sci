# Pricing

## Flat-price services use a single sentinel `all` Degree row

**Id:** da2366e3-d2e8-4fb3-9d69-6367667adbf5
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-02.md; dev/tickets/spec-02/ticket-01.md; dev/tickets/spec-02/ticket-04.md; src/price-catalog.ts; src/manager-dashboard.ts; src/private-drf.ts; src/telegram-webhook.ts; tests/tdd/spec-02-ticket-01-test-01.ts; tests/tdd/spec-02-ticket-01-test-02.ts; tests/tdd/spec-02-ticket-04-test-02.ts; commits 2859692, 50e415e
**Revisit when:** the Degree list or which services collect a Degree changes

The two Degree-priced services (thesis proposal writing and thesis writing) store one independent `catalog_prices` row per Degree. The other four services store a single row with the sentinel Degree `all` at 800 Stars instead of five equal rows. Pricing display renders a single `all` row as one flat Standard/Rush total, a Manager save without a `degree` field updates that `all` row, and private DRF resolves a draft without a Degree to `all` when building its Price Offer.

**Reason:** only thesis proposal writing and thesis writing make Degree part of intake and pricing; the remaining services have one price regardless of Degree. A sentinel keeps a flat service priced and updated in one place so its price cannot drift across five duplicate rows, and it keeps Degree out of services whose intake does not collect it. The specification and ticket confirm the initial 800-Star flat prices and independent Degree prices; the `all` sentinel representation is inferred from the implementation and tests.

**Rejected alternative (inferred):** seed five Degree rows at 800 Stars for every service. Rejected because a Manager editing a flat service would have to update five rows atomically and any partial or missed update would make an unrelated price differ by Degree.

## Catalog seeds lazily with idempotent inserts on first access

**Id:** 2a9b88fd-3d0d-421c-a4e8-763deb7cf4a9
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-02.md; dev/tickets/spec-02/ticket-01.md; src/price-catalog.ts; src/private-drf.ts; src/manager-dashboard.ts; tests/tdd/spec-02-ticket-01-test-01.ts; commit 2859692
**Revisit when:** the project adopts explicit database migrations or a separate seed/startup step

`ensurePriceCatalog` creates the catalog tables when absent and inserts the six services and their initial Degree prices with `on conflict do nothing` on the first private DRF price read or Manager pricing request, memoized per PGlite instance. Existing rows are never overwritten by the seed.

**Reason:** the specification fixes the initial catalog terms, and the bot and Manager dashboard must share the same effective catalog without a separate migration or seed command in this slice. `on conflict do nothing` lets both entry points establish the catalog independently while preserving audited Manager saves across restarts. The specification confirms only the initial terms and immediate Manager-save effect; the lazy, conflict-ignoring seeding mechanism is inferred from the implementation.

**Rejected alternative (inferred):** reseed or replace catalog values whenever the seed runs. Rejected because it would silently erase Manager-saved terms and violate immediate effective changes.

## Price Offer is snapshotted and revalidated as a whole before locking a Quote

**Id:** 783206da-1ba8-45bc-b557-b907ccbd84c0
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-02.md; dev/tickets/spec-02/ticket-02.md; dev/system-design.md §4 and §6; src/private-drf.ts; tests/tdd/spec-02-ticket-02-test-03.ts; commits 37ca91b, 0587477
**Revisit when:** the offer presentation gains more alternatives or the callback payload changes

Entering `price_offer` stores both Standard and Rush totals and delivery days on the draft with the draft version. On selection, the private DRF re-reads current catalog terms in the transaction that would lock the Quote and compares all four displayed values, including the unselected alternative and its duration. Any mismatch bumps the draft version, replaces the stored offer, leaves the Quote unset, and returns 409 `stale_offer` with the refreshed offer; because offer buttons carry the old draft version, replaying an old selection callback fails as `stale_version`.

**Reason:** a Customer must never lock terms they did not see, so the whole presented offer—not only the selected option—must still match current terms. Incrementing the existing draft version invalidates every old offer button using the same optimistic-version rule as other draft steps, without adding a separate offer version. The comparison rule and redisplay requirement are confirmed by the specification and ticket; the stored snapshot, version bump, and callback encoding are inferred from the implementation and tests.

**Rejected alternative (inferred):** compare only the selected option, or lock the Quote from current terms without comparing the displayed offer. Both could commit a price or delivery period the Customer never saw, and a changed unselected option would leave a stale presentation active.

## Locked Quote is an immutable snapshot returned unchanged on replay and later Manager edits

**Id:** ac9bc18f-836f-4652-bc52-22f4d7791593
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-02.md; dev/tickets/spec-02/ticket-02.md; dev/system-design.md §4 to §6; src/private-drf.ts; tests/tdd/spec-02-ticket-02-test-03.ts; tests/tdd/spec-02-ticket-02-test-04.ts; commits 37ca91b, 79efc83
**Revisit when:** Quote acceptance, expiry, or Order creation moves the locked Quote into another record

Selecting a current offer writes one `quote` snapshot on the draft with the selected option, total, delivery days, catalog version, and installment split (`deposit = floor(total / 2)`, `final = total - deposit`). A selection request against a draft that already has a Quote returns the existing `quote_locked` outcome before comparing current terms, so later Manager edits and replayed callbacks neither reprice nor clear it. Locking a Quote creates no Order or Installment Payment records.

**Reason:** the Quote is the Customer's fixed commitment; later catalog edits change only future offers, and repeated or stale selections must be idempotent rather than repricing or deleting the commitment. The immutability, split rule, and no-Order rule are confirmed by the specification, ticket, and calculation contract; the early return of the stored quote and its placement on `order_drafts` are inferred from the implementation and tests.

**Rejected alternative (inferred):** reprice the Quote from current catalog terms at each selection or at payment time. Rejected because a Manager edit would silently change an already accepted customer commitment; the Quote's catalog version records provenance instead.
