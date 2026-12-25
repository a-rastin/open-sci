# Pricing

## Flat-price services use a single sentinel `all` Degree row

**Id:** da2366e3-d2e8-4fb3-9d69-6367667adbf5
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/specs/spec-02.md; dev/tickets/spec-02/ticket-01.md; src/price-catalog.ts; src/manager-dashboard.ts; src/telegram-webhook.ts; tests/tdd/spec-02-ticket-01-test-01.ts; tests/tdd/spec-02-ticket-01-test-02.ts; commit 2859692
**Revisit when:** the Degree list or which services collect a Degree changes

The two Degree-priced services (thesis proposal writing and thesis writing) store one independent `catalog_prices` row per Degree. The other four services store a single row with the sentinel Degree `all` at 800 Stars instead of five equal rows. Pricing display renders a single `all` row as one flat Standard/Rush total, and a Manager save without a `degree` field updates that `all` row.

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
