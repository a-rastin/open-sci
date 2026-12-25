# Archive retention

## Terms state archive retention while the shop operates without an indefinite Telegram promise

**Id:** e7ee59ab-75b1-4c6e-a158-076c0b592ac1
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** dev/tickets/spec-01/ticket-03.md; dev/specs/spec-01.md; dev/system-design.md §9; tests/tdd/spec-01-ticket-03-test-04.ts; commit 14ee3c6
**Revisit when:** archive retention policy or Telegram storage guarantees change

`/terms` tells a verified channel member in Persian that confirmed documents are retained in the private archive while the shop operates. It does not promise indefinite Telegram retention and does not include an archive link, chat ID, or message/file reference.

**Reason:** Telegram messages are outside the shop's storage control, so the shop can commit only to retaining confirmed documents in its private archive while it operates, not to Telegram preserving every message indefinitely. Archive references are private operational identifiers and must not be exposed in Customer-facing text. The ticket and system design state both constraints.

**Rejected alternative:** promise indefinite retention in Telegram or include an archive reference in the terms message. Rejected because the shop cannot guarantee Telegram's storage and exposing archive references violates the privacy constraint.
