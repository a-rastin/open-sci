# Customer identity

## Own-contact sharing is the only phone ownership evidence

**Id:** 2f82f729-6a44-44bc-8c20-4105937bce74
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** dev/tickets/spec-01/ticket-02.md; dev/system-design.md §3; tests/tdd/spec-01-ticket-02-test-02.ts; commit 37be86c
**Revisit when:** identity evidence rules or Telegram contact-sharing capabilities change

Only a contact card shared in a private chat whose `contact.user_id` equals the Telegram actor establishes or returns Customer ownership. Group submissions, forwarded contacts, mismatched contacts, typed numbers, usernames, and intake names are rejected with 422 `invalid_contact` before any association is written.

**Reason:** only an own-contact share ties the submitted phone to the Telegram actor; typed or forwarded values can be supplied by anyone and cannot prove control. The webhook also marks forwarded metadata for DRF, and DRF validates the same rule independently rather than trusting the bot to be the only check.

**Rejected alternative:** accept a typed phone number, username, or forwarded contact as proof. Rejected because none of those ties the phone to the acting Telegram account, which would allow account-claim attempts and phone-owner disclosure.

## Normalize phones to E.164 and reject ambiguous forms

**Id:** ce4a2119-49dc-4367-8750-ab8ee61b45cd
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** dev/tickets/spec-01/ticket-02.md; tests/tdd/spec-01-ticket-02-test-03.ts; src/private-drf.ts; commit d060ea9

Spaces, punctuation, leading `00`, and Telegram's `+`-less `98...` prefix are normalized to E.164. Local or national forms such as `09...` or bare `91...` without a country code are rejected rather than guessed.

**Reason:** Telegram may present a country-coded number without its leading `+`, so accepting `98...` (and `00...`) preserves compatibility. Local/national forms omit country context and could normalize to the wrong E.164 identity; the ticket requires accepting the `+`-less form only when unambiguous, while the strictness choice is inferred from the implementation and test cases.

**Rejected alternative (inferred):** treat any parseable digit string as a mobile number. Rejected because ambiguous prefixes could collide with or impersonate another Customer's phone.

## Competing phone claims stay opaque; verified actors get their existing Customer

**Id:** 63f0c012-8d37-4af5-ac03-5cf09efb8227
**Type:** decision
**Status:** superseded
**Evidence:** confirmed
**Source:** dev/tickets/spec-01/ticket-02.md; dev/system-design.md §3 and §9; tests/tdd/spec-01-ticket-02-test-03.ts; tests/tdd/spec-01-ticket-02-test-04.ts; commits 4dcb3b7, 96995c2

One normalized phone owns one Customer and one Telegram user has at most one active association, enforced by PostgreSQL constraints and transactional mutations even under concurrency. A competing phone claim returns 409 `conflict` with no phone, Customer ID, or Customer data; a Telegram actor that already has an active association gets 200 `customer_active` with the existing Customer.

**Reason:** the phone owner and the current Telegram association are separate facts; until the transfer/recovery flow exists, a newly sharing account must not receive another Customer's association or learn that the Customer exists. Returning the existing Customer on repeat verification makes retries safe without creating a second Customer.

**Rejected alternative:** disclose the existing Customer or automatically move the association when a second Telegram account shares the same phone. Rejected because a shared phone alone is not transfer approval; transfer requires incumbent or corroborated Manager approval in a later ticket, and the response must not leak whether another account owns the number.

**Superseded by:** the transfer flow in [transfer access](transfer-access.md). A competing phone claim now returns an opaque `transfer_pending` response instead of 409 `conflict`, while the non-disclosure and single-active-association rules remain active.
