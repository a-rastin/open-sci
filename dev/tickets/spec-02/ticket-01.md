# 01: Publish and manage Research Service prices

**What to build:** Let a Customer see current Standard and Rush terms in Persian through `/price` or its menu equivalent, and let an authorized Manager change those terms through Unfold.

**Blocked by:** [Spec 01 ticket 03 — Route Persian shop commands and menu actions](../spec-01/ticket-03.md); [Spec 01 ticket 05 — Sign in and offboard Managers](../spec-01/ticket-05.md).

**Status:** ready-for-agent

- [ ] `/price` uses the private DRF interface to show the six Research Services and both options’ totals and delivery periods, including all listed Degree rates where applicable.
- [ ] Initial Base Prices, in the requirements’ Degree order, are 1,000/900/800/800/700 Stars for thesis proposal writing and 3,250/3,000/2,800/2,800/2,500 Stars for thesis writing. The other four Research Services each start at 800 Stars. Thesis writing starts at 21/7 days with an 800-Star Rush surcharge; the other five services, including thesis editing, start at 7/3 days with a 150-Star surcharge.
- [ ] The named Unfold action rejects unauthorized Managers, stale forms, non-integer terms, non-positive durations, totals below two Stars or outside invoiceable bounds, and a Rush option that is not both more expensive and faster than Standard. Rejected saves leave effective terms unchanged.
- [ ] A successful save is audited and immediately reflected on `/price`. Updating a Degree Base Price does not change another Degree’s price, even when the two started equal, or another Research Service’s terms.
- [ ] TypeScript/Vitest checks the seed table, Persian price display, and successful and rejected Manager saves through the shared interfaces.
