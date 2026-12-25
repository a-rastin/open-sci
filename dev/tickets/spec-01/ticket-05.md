# 05: Sign in and offboard Managers

**What to build:** Let a named Manager use the Unfold dashboard only after password and TOTP authentication, with permissions for specific operations and immediate session revocation on offboarding.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] Named Django accounts require both password and TOTP and use server-side sessions, secure HTTP-only cookies, CSRF protection, and sign-in rate limits. MFA recovery is operator-assisted, not an unauthenticated bypass.
- [ ] Sessions expire after 30 minutes idle or eight hours from sign-in, whichever comes first. Offboarding deactivates the account and invalidates all existing sessions; a still-valid cookie cannot restore access.
- [ ] The dashboard checks permissions per operation. Access recovery and refund decision interfaces must require fresh MFA, not merely an active session. File access is authorized through its owning Order or Revision Request; no public file link or standalone Manager-wide bypass is introduced. The owning workflows exercise those checks as they are added.
- [ ] TypeScript/Vitest verifies the dashboard sign-in and a permission-checked dashboard action, including a denied operation, both session cutoffs, CSRF, and offboarding with an already-issued session.
