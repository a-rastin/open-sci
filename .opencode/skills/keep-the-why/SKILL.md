---
name: keep-the-why
description: Extract and preserve the reasoning code cannot explain - decisions, rejected alternatives, workarounds, incidents, constraints - plus project setup and maintainer interviews. Not for what changed - only why.
license: MIT
---

# Keep the Why

The core job: preserve and recover the reasoning that code alone cannot explain. Because "ask Bob" is not documentation — Keep a Changelog records what changed, this preserves why it changed.

## When to use this skill

**Continuous capture** — record rationale as it surfaces during normal development: decisions, rejected alternatives, workarounds, incidents, constraints, and changes that *didn't* happen (starting to modify something, then stopping once a reason not to became clear — that reasoning would otherwise leave no trace).

## Edge cases

Don't create a `dev/why/` entry for:

- Routine implementation detail with no rejected alternative behind it.
- Generic formatting or style changes.
- Anything already fully explained by the code itself.
- A correction — restoring something to what it should already have been — as opposed to a genuine fork between contending options.

Not every change is a decision worth a `dev/why/` entry — see rule 10's proportionality gate.

## Composition with other skills

Keep the Why is a cross-cutting skill, not a development methodology. When another skill governs *how* the work gets done (planning, debugging, TDD, code review), that workflow runs first; this skill only preserves the rationale it produces.

## Core rules

Rules 1 and 2 matter most — a skill that hallucinates rationale or acts on a misunderstood instruction is worse than no documentation.

1. **Never invent, never assume — ask.** If rationale can't be confirmed or reasonably inferred, ask a focused question. This applies everywhere: entry content, config fields, ambiguous instructions, removals. Don't act on an unresolved ambiguity.

2. **Classify Evidence for every entry.** Three levels: **confirmed** (backed by evidence), **inferred** (reasonably derived), **unknown** (can't be established). Add **Source**. When two sources disagree, record both and flag the conflict as open rather than picking a winner. One word per entry: when parts of an entry stand differently — a confirmed new reason beside a lost original one — the weakest grade wins and the body says which is which.

3. **Adapt to what exists.** Preserve the project's terminology and conventions. Update existing topic files instead of creating near-duplicates. Organize by *topic* (`auth.md`, `sync.md`), not by source file or commit. Existing, working decision records (an ADR folder, design notes) keep their own format.

4. **Record both halves of every decision: what was chosen, and what wasn't.** Actively look for rejected alternatives and why they lost — in code, history, and what the person said; if none surfaces, record that ("alternatives: unknown") and still write the entry; a follow-up question about alternatives goes on top, not instead. Only record alternatives that were genuinely in contention, not manufactured after the fact. A correction (fixing a stale value, a regressed bug) involved no real fork and belongs in `templates/CHANGELOG.md`, not `dev/why/`. Two sources that disagree — the code retries three times, the document says five — are not a correction until someone confirms which one is stale: neither is overwritten with the other, both are recorded and the conflict stays open.

5. **Track Status separately from Evidence.** Status values: `active`, `superseded`, `open`, `needs-review`, `pending-confirmation`. `open` means the question is unresolved (distinct from `Evidence: unknown`, which means a *settled* claim's rationale can't be traced). A retrospective finding with no traceable rationale becomes an entry with `Status: open` and `Evidence: unknown`, not only a remark (workflow step 5).

6. **Keep the index lean; split large topic files.** `dev/why/index.md` is for deciding what to load, not for holding content. One line per topic file, under a fixed `## 0`–`## 9`, `## A`–`## Z` heading skeleton (all thirty-six, always) that keeps concurrent additions from colliding. When a file grows unwieldy, propose a split.

7. **Guard privacy; don't commit without permission.** Don't store credentials, personal information, private local details, or session narrative (who said what). Restate reasoning on its own terms — never cite a person's unrelated projects or private matters as a source, even if that's literally how it happened. If an entry only makes sense with private context attached, make it more self-contained. Don't commit or publish documentation changes.

9. **For broad tacit knowledge, let the person narrate freely.** Don't force a scripted question list on a long-tenured maintainer — let them talk, extract decision-forks from what comes up, then close remaining gaps with targeted questions afterward. Narration and targeted questions are sequential steps, not a choice between them.

## Workflow

### 1. Inspect

Read `AGENTS.md` before doing anything else.

### 2. Locate knowledge gaps

Look for signs that rationale is missing: surprising or defensive code, compatibility workarounds, undocumented boundaries, rejected alternatives in commits/issues, changes driven by undocumented incidents, constraints invisible in the code, low bus-factor areas, documentation that states *what* but never *why*.

### 3. Classify the evidence

For every candidate, two separate calls: Evidence (confirmed, inferred, or unknown) and Status (active, superseded, open, needs-review, or pending-confirmation). Not optional.

### 4. Ask, or listen

Default: ask only what the evidence genuinely can't answer, and ask specifically.

- Weak: "Please explain the synchronization component."
- Better: "Why does the sync step wait for the snapshot before applying buffered events?"

### 5. Record

Three checks before writing: is this worth documenting at this depth? Which file does it belong in. A step-by-step procedure is an instruction, not a why.

For decisions that clear those checks, write concise, topic-oriented documentation answering the fork, not just the outcome. Three fields carry the weight:

- **decision or behavior** — what was actually done
- **alternative(s) considered, and why each was rejected** — even a one-liner beats silence
- **reason the chosen path won**

Every entry gets an `Id` line first. It is written in lowercase, whatever the command prints: macOS's `uuidgen` prints capitals, so its output goes through `tr 'A-F' 'a-f'` first. A `Source` names a kind of source — interview, issue, commit, post-mortem, a dated conversation — never a person's name, handle or e-mail address, however the session identifies who is speaking. Tag with **Type** (`decision` | `workaround` | `incident` | `constraint` — one `**Type:**` line per value that applies, a second line rather than a comma-separated list; `undefined — <reason>` when none fit).

Before the actual write, decide ask-versus-write from the table: take the **first** row that fits the situation, then the column of the effective `capture-confirmation`.

| # | Situation | `automatic` | `confirm-when-unsure` | `confirm-always` |
|---|---|---|---|---|
| 1 | `capture-confirmation` is present but is not one of these three values | hold every write, name the three values, ask (step 0) | same | same |
| 2 | A direct instruction names the change ("capture that we keep the timeout at 30s") | write | write | write — the instruction is the confirmation, asking again is redundant |
| 3 | A pass was asked for ("record what's worth keeping"); a finding is writable | write | write | ask per finding — the request is for the pass, not for each write; presented per `confirmation-flow` |
| 4 | Not requested; the person stated or agreed to the reason in this conversation (a rejected alternative and its consequence, an abandoned change and what stopped it); a real fork, clearly worth it | write, and say so | write, and say so — "unsure" is doubt about the entry, not the absence of a request | ask |
| 5 | Not requested; unclear whether it is worth an entry, or the person voiced that doubt themselves ("not sure that's worth a note") | one yes/no — "worth a note, or skip?" — nothing written | same | same |
| 6 | Not requested; the reason is the agent's own reading of the code | answer the question; at most a one-line offer to record it; nothing written | same | same |

Four modifiers apply on top of whichever row matched:

- **Reason unknown, or only half known** ("no idea why it was 47"), never holds back a write the row allows: write with `Evidence: unknown` — rule 1 forbids inventing a reason, not recording that there is none; rule 2's weakest grade wins over the known half, and the body says which half is which. The clarifying question goes on top, not instead; open sub-questions (an alternative, a source) go in as `unknown` (rule 4).
- **A fact the entry needs and the person can supply** — what caused it, was the value measured, what else was on the table — is asked as a real question under every setting, `automatic` included — in the same reply as the write the row allows, never as a reason to hold that write back: the entry goes in with what is known (first modifier), the question comes with it. It is not a permission question, and `unknown` plus an offer to fill it in later does not replace it.
- **Row 5's question is *whether*, not content.** Announcing "this is worth an entry" and asking about alternatives has already decided for the person. Writing unasked is as wrong as silently skipping.

### 6. Maintain

Update existing topics rather than accumulating new ones, resolve contradictions, mark superseded information instead of deleting it, split files once they get large. 

## Example: expected output

A `dev/why/` topic file entry:

```markdown
## Snapshot-before-buffer ordering

**Id:** 2f1c5b7e-8a3d-4c6e-9b0f-1d2e3f4a5b6c
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** maintainer interview, 2026-03-14; incident postmortem 2025-11, `incidents.md`
**Revisit when:** the sync protocol or snapshot mechanism changes

The sync step always waits for a full snapshot before applying any
buffered events, even though this adds latency on cold start.

**Reason:** applying buffered events before the snapshot landed caused
duplicate-then-overwritten state during a 2025-11 incident. The
ordering constraint isn't visible in the code — it looks like it
could safely be parallelized, and someone tried exactly that once.

**Rejected alternative:** run snapshot and buffer replay in parallel,
then reconcile. Rejected because reconciliation logic was hard to get
right and the incident showed it wasn't actually needed if ordering
was enforced instead.
```
## What this skill is not

- Not a replacement for tests. Tests tell you when you broke something; this tells you why it was built that way.
- Not a claim that every piece of lost knowledge is recoverable. The honest answer for some things is "unknown."
