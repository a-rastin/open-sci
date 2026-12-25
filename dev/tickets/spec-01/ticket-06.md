# 06: Recover Customer access through human Support

**What to build:** Let an authorized Manager approve a pending transfer when the Customer no longer controls the incumbent Telegram account and human Support has independently corroborated the claim.

**Blocked by:** 04 — Transfer access with incumbent approval; 05 — Sign in and offboard Managers.

**Status:** ready-for-agent

- [ ] A named Unfold action requires the recovery permission, fresh MFA, the exact pending association and expected version, and a record of independent corroboration. A self-shared phone alone or insufficient evidence leaves both associations unchanged.
- [ ] Approval uses the same atomic access transition as incumbent approval. A stale form, already-resolved request, concurrent approval, or changed association cannot redirect or repeat the transfer.
- [ ] A successful recovery appends a redacted audit entry with the Manager, role, target, time, and reason. Public responses and routine logs do not expose corroborating evidence or Customer data. No automated Support inbox is introduced.
- [ ] TypeScript/Vitest demonstrates the recovery through Unfold and verifies access through the authenticated Customer interface, including denied permission, non-fresh MFA, insufficient evidence, and old/new Telegram access after success.
