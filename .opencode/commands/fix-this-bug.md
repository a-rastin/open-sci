---
name: fix-this-bug
description: This command, fixes one or more bugs mentioned in the code review document.
---

This session is the orchestrator of subagents.

Follow these steps one after another:

1. Run a subagent with this prompt: "Find and read the latest code review document from [`/dev/code-review`](/dev/code-review), read necessary documents in [`/dev`](/dev) folder. Use [`/.opencode/skills/tdd/SKILL.md`](/.opencode/skills/tdd/SKILL.md) & [`/.opencode/skills/ponytail/SKILL.md`](/.opencode/skills/ponytail/SKILL.md) skills and fix it. Then use [`/.opencode/skills/commit/SKILL.md`](/.opencode/skills/commit/SKILL.md) skill and commit changes."

2. Run a subagent to use [`/.opencode/skills/keep-the-why/SKILL.md`](/.opencode/skills/keep-the-why/SKILL.md) skill. Then uses [`/.opencode/skills/commit/SKILL.md`](/.opencode/skills/commit/SKILL.md) skill and commit keep-the-why changes (if present).

3. Run a subagent to use [`/.opencode/skills/documentation/SKILL.md`](/.opencode/skills/documentation/SKILL.md) skill and write a progress note for this ticket in [`dev/progress-tracker`](dev/progress-tracker) as `spec-XX-ticket-XX.md`. Then updates the [`templates/CHANGELOG.md`](templates/CHANGELOG.md). Then uses [`/.opencode/skills/commit/SKILL.md`](/.opencode/skills/commit/SKILL.md) skill to commit changes to the git.



