# Local PostgreSQL

## Use PGlite as the real local PostgreSQL engine for TypeScript interfaces

**Id:** d3887a09-7373-4f32-9500-11111d5ac550
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/tickets/spec-01/ticket-02.md; dev/specs/spec-01.md testing decisions; dev/system-design.md §2; src/private-drf.ts; tests/tdd/spec-01-ticket-02-test-04.ts; commits aa133c8, 4dcb3b7

The TypeScript implementation and Vitest seams use `@electric-sql/pglite` as an in-process real PostgreSQL database, with actual tables, unique constraints, transactions, and `ON CONFLICT` handling rather than a mocked or in-memory store.

**Reason:** the ticket and specification require real local PostgreSQL for identity uniqueness and concurrent submissions, and the design requires tests at observable interfaces against the required application stack. PGlite exercises PostgreSQL constraint and transaction semantics inside the TypeScript test process, which a fake repository could not. The requirement for real local PostgreSQL is confirmed in the ticket and spec; choosing PGlite specifically is inferred from the source, dependency, and tests.

**Rejected alternative (inferred):** an in-memory or mocked persistence adapter. Rejected because it would not exercise actual uniqueness constraints or concurrent transaction conflicts.

**Revisit when:** the runtime moves to a separately managed PostgreSQL or Django migration stack; production authority remains Django/PostgreSQL per the system design.
