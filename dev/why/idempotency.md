# Idempotency

## Bot mutations derive durable idempotency keys from update ID and action

**Id:** 91bddf80-b2b0-421f-a560-f53d21210b5b
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/system-design.md §9; dev/tickets/spec-01/ticket-02.md; tests/tdd/spec-01-ticket-02-test-04.ts; tests/tdd/spec-01-ticket-02-test-05.ts; tests/tdd/spec-01-ticket-02-test-07.ts; commits 1b9f490, 4dcb3b7, 8d7bb8f

Each bot mutation requires an `Idempotency-Key` header equal to `${update_id}:${action}`. Missing, malformed, or mismatched keys fail with 422 `invalid_idempotency_key` before any idempotency row or Customer state is written. Accepted requests reserve the key and request hash, apply the mutation, and store the status, outcome, and Customer ID in one transaction; identical replay returns the durable outcome from PostgreSQL, including across handler instances, while reuse with different input returns 409 `conflict`.

**Reason:** Telegram can redeliver an update, and deriving the key from the update plus action gives every retry the same stable key without trusting a caller-generated value. Reserving the key and mutation atomically prevents a mutation from committing without its recorded outcome or a recorded outcome from existing without the mutation. Rejecting bad keys before opening the idempotency record keeps an invalid attempt from blocking a later valid retry. The key derivation and replay/conflict outcomes are specified in the ticket and system design; the transaction layout and pre-reservation rejection are inferred from the implementation and tests.

**Rejected alternatives:** trust an arbitrary caller-supplied key (a retry could choose a different key and repeat the mutation), or apply the mutation before recording the key (a crash or concurrent replay could duplicate the change). Both are inconsistent with the required durable replay/conflict behavior.
