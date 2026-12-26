# Manager recovery

## Access recovery requires fresh TOTP for each action

**Id:** 08df0057-adf7-4ecd-920d-8a28c9c64030
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** dev/specs/spec-01.md; dev/tickets/spec-01/ticket-06.md; src/manager-dashboard.ts; tests/tdd/spec-01-ticket-06-test-01.ts; commit 16b48bf
**Revisit when:** Manager session or MFA policy changes

The Manager recovery endpoint requires the acting Manager's current TOTP in addition to an authenticated session and the `customer-access-recovery` permission; a missing or wrong TOTP returns 403 and leaves both associations unchanged.

**Reason:** Manager sessions last up to eight hours and have already passed TOTP at sign-in, so a stolen or left-open session could otherwise approve access recovery without a present second factor. Requiring fresh TOTP binds the high-risk transfer action to a current proof of possession.

**Rejected alternative:** treat the TOTP check performed during Manager sign-in as sufficient for the session. Rejected because a long-lived session would allow access transfer without fresh MFA, contrary to the spec's fresh-MFA requirement for access recovery.

## Manager recovery reuses the incumbent transfer transition and its guards

**Id:** 7cb88cf6-b61f-4e1c-aa0b-c16c31a3e7c5
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** dev/specs/spec-01.md; dev/tickets/spec-01/ticket-06.md; src/manager-dashboard.ts; tests/tdd/spec-01-ticket-06-test-01.ts; tests/tdd/spec-01-ticket-06-test-02.ts; commits 16b48bf, 943f25e
**Revisit when:** transfer lifecycle or Manager recovery rules change

Manager recovery approves the exact pending association through the same transactional transition as incumbent approval: it checks pending status, 15-minute expiry, expected version, and that the target account is not linked to another Customer, then swaps associations, invalidates siblings and unpaid attempts, records the audit entry, and marks the pending token used.

**Reason:** recovery is an alternative approver for the same pending transfer, not a separate reassignment path. Reusing the transition keeps expiry, optimistic-version, stale-association, and concurrent-approval guards identical so a recovered or changed association cannot be redirected or replayed.

**Rejected alternative (inferred):** let a Manager directly reassign a Customer to a Telegram account outside the pending transfer. Rejected because it would bypass the after-the-fact association checks, expiry window, sibling token invalidation, and attempt-preservation rules.

## Recovery audit records reason but not corroborating evidence

**Id:** 91f071a4-ea0b-4cb2-9b5c-8fd5891c4b1f
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** dev/tickets/spec-01/ticket-06.md; dev/specs/spec-01.md; src/manager-dashboard.ts; tests/tdd/spec-01-ticket-06-test-01.ts; commit 16b48bf
**Revisit when:** audit retention or Support evidence-handling requirements change

The recovery form requires non-blank independent corroboration, but only Manager, role, Customer target, time, and reason are stored in `audit_entries`. Corroboration text, phone numbers, and other Customer data are not persisted or returned in public responses, and no automated Support inbox is introduced.

**Reason:** the audit record must establish who approved what and why without becoming a second store for sensitive Support evidence; the ticket explicitly limits the audit fields and forbids exposing corroboration or Customer data.

**Rejected alternative (inferred):** store the corroboration narrative on the audit entry or create a Support ticket record. Rejected because corroborating evidence can contain identity and contact data, and the ticket excludes an automated Support inbox.
