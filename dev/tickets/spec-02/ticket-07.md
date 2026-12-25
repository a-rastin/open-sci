# 07: Quote thesis writing with one findings source

**What to build:** Let a Customer supply a thesis proposal and exactly one findings source, then lock a Quote for their Degree.

**Blocked by:** [05 — Quote article writing from a private source upload](ticket-05.md).

**Status:** ready-for-agent

- [ ] Follow the [Persian thesis-writing sequence](../../user-requirements.md#shop-items): collect university, one of the five listed Degrees, a free-text Major valid with any Degree, and a PDF/DOCX proposal.
- [ ] If a findings chapter is available, require a valid PDF/DOCX chapter and bypass the later questions. Otherwise ask for study data and, if available, require valid CSV/XLSX/SAV. Only when neither is available, require an affirmative Synthetic Data choice. Record exactly one findings source; rejected or stale submissions cannot change the branch or add a second source.
- [ ] Apply the shared staging, actual length and content checks, and discard/expiry cleanup to every attachment. Use the selected Degree’s independent Base Price and thesis writing’s delivery settings to present and lock the Quote.
- [ ] Preserve the Synthetic Data choice in structured intake for Manager handoff after settlement. The shop labels the choice as simulated, does not generate data, and does not block the normal Quote path. The Manager is responsible for identifying simulated work in fulfilment.
- [ ] TypeScript/Vitest drives all three branches to Quote through private DRF, checks Persian prompts and bypassed questions, and verifies that disallowed, spoofed, oversized, or malformed study-data uploads cannot advance the draft.
