# 06: Quote proposal and thesis editing

**What to build:** Let Customers attach the proposal or thesis to edit, submit their comments in the supported formats, and choose current Standard or Rush terms.

**Blocked by:** [05 — Quote article writing from a private source upload](ticket-05.md).

**Status:** ready-for-agent

- [ ] Both editing flows require a PDF/DOCX source document and accept comments as non-empty text, a PDF/DOCX attachment, or both. The Customer can provide both before advancing; neither a missing comment nor an invalid attachment satisfies the comments step.
- [ ] Render each service’s [Persian intake sequence](../../user-requirements.md#shop-items), including skippable text-only extra details of at most 500 words. Apply the same private staging, validation, and discard/expiry cleanup to source and comment files. Ticket 08 adds the Gift Code prompt.
- [ ] Each flow locks a Quote from its own effective terms. Thesis editing uses its own rates and periods (initially 800 Stars Standard, 950 Rush, 7/3 days), not thesis writing’s settings.
- [ ] TypeScript/Vitest drives both services to Quote through private DRF and verifies text-only, file-only, and combined comments, invalid file rejection without advancing, and independence from thesis writing terms.
