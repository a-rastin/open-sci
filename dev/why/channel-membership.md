# Channel membership

## Restricted active channel members count as members

**Id:** f282dbf3-9332-417c-b4ba-f2850a5bb813
**Type:** decision
**Status:** active
**Evidence:** inferred
**Source:** commit 3048b27; tests/tdd/spec-01-ticket-01-test-10.ts; ticket-01 membership requirement
**Revisit when:** the public-channel gate or Telegram's membership status model changes

The webhook accepts a Customer as a verified public-channel member when
`getChatMember` reports `member`, `administrator`, or `creator`, or reports
`restricted` with `is_member` true.

**Reason:** a restricted status still denotes someone in the channel whose
in-channel permissions are limited. The shop gate requires channel membership,
not unrestricted posting rights, so a restricted member must not be sent to join
a channel they already belong to. Requiring `is_member` also keeps a restricted
response that indicates the person has left outside the gate.

**Rejected alternative:** accept only `member`, `administrator`, and `creator`
(the initial implementation). Rejected because it denies the shop menu to
active channel members whose status is `restricted`.
