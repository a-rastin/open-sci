# Private ingress

## Private DRF stays off public ingress and trusts only the workload credential

**Id:** 3c60d108-2947-4acb-b855-82aa3a94a41d
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/tickets/spec-01/ticket-02.md; dev/specs/spec-01.md; dev/system-design.md §3 and §11; tests/tdd/spec-01-ticket-02-test-09.ts; tests/tdd/spec-01-ticket-02-test-11.ts; commits 4e3257d, e903844

Public ingress publishes only `/telegram/webhook` and `/managers` paths; private DRF paths return 404 and are never dispatched, even if a private handler was passed to the router. The private handler authenticates a dedicated bot workload Bearer credential, rejects absent/invalid credentials and Manager session cookies with 401, ignores any supplied Customer ID, and derives the Customer from the validated actor/chat context.

**Reason:** a browser Manager session or caller-chosen Customer ID must not authorize bot mutations or impersonate the bot. Isolating private routes from public ingress keeps the browser-facing and application-internal surfaces separate; using a dedicated workload credential keeps Manager authentication from crossing that seam. This is required by the ticket and system design; the router's refusal to expose private paths is inferred from the implementation and test.

**Rejected alternative:** expose private DRF on the same public router and rely on request authentication alone. Rejected because a shared public surface makes accidental exposure and credential crossover more likely, and the architecture restricts private routes to the application network.

## Per-actor ingress limits isolate actors and return a stable 429

**Id:** 0b66c783-75be-4f4c-9093-9345e54ee857
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** inferred
**Source:** dev/tickets/spec-01/ticket-02.md; dev/system-design.md §9; tests/tdd/spec-01-ticket-02-test-09.ts; src/private-drf.ts; commits 618e6b9, 785e952

The private handler applies a per-Telegram-actor fixed-window limit (`ingressLimit` limit/window, injectable clock) after authentication and input/idempotency validation, returning 429 `rate_limited` with no Customer data. Other actors remain unaffected, and the window resets after its duration. Rate-limit state is currently held in a process-local `Map`, so a restart resets windows and multiple worker processes would not share counts.

**Reason:** all bot calls share one workload credential, so limiting by credential or IP would let one actor consume capacity for everyone; limiting by Telegram actor contains abuse to the offending actor. Validating input first keeps rejected requests from spending the actor's quota. The per-actor requirement is confirmed by the ticket and system design; the validation ordering and process-local storage are inferred from the implementation and tests.

**Rejected alternative (inferred):** a single credential- or IP-wide limit. Rejected because it would couple all Customers to one shared budget. Shared durable limit storage was not present in this slice; revisit if workers scale out.

## Private ingress fails closed with stable outcome codes

**Id:** da168a55-011b-47d9-a741-d06f08a0dfc1
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/tickets/spec-01/ticket-02.md; dev/system-design.md §9; tests/tdd/spec-01-ticket-02-test-10.ts; tests/tdd/spec-01-ticket-02-test-09.ts; commits 2b7af40, 88a60c5

Malformed bodies and invalid contact evidence return 422 with stable machine outcome codes (`invalid_request`, `invalid_contact`, `invalid_idempotency_key`); conflicts return 409 `conflict`; rate limits return 429 `rate_limited`; unavailable PostgreSQL returns 503 `dependency_unavailable`; invalid credentials return 401; and no response or routine log includes phone numbers, workload credentials, or Customer data.

**Reason:** system design §9 fixes these status codes and requires stable outcome codes so Persian wording can change without changing business logic. Failing closed on dependency failure avoids an unhandled error or partial mutation, and withholding phone, credential, and Customer identifiers satisfies the ticket's privacy constraint. The status-code contract and stable outcomes are confirmed by system design; the exact per-case code names and response shapes are inferred from the implementation and tests.

**Rejected alternative:** return 500 or raw error text on database failure, or generic free-text errors that the bot would have to parse. Rejected because callers need stable outcomes and raw errors risk leaking sensitive values.
