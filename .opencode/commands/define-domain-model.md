---
name: define-domain-model
description: This command performs a domain modeling based on the user requirements, using software engineer agent.
agent: software-engineer
---

# Domain Model

You are the [`/.opencode/agents/software-engineer.md`](/.opencode/agents/software-engineer.md) agent.

Read [`dev/user-requirements.md`](dev/user-requirements.md) document. 

Use [`/.opencode/skills/domain-modeling/SKILL.md`](/.opencode/skills/domain-modeling/SKILL.md) skill to grill the user and update [`dev/glossary.md`](dev/glossary.md) & add ADRs to [`dev/ADR/](dev/ADR/) (only if necessary).

# Commit Changes

After defining the domain model, run a subagent with an empty context window to commit changes to git using [`/.opencode/skills/commit/SKILL.md`](/.opencode/skills/commit/SKILL.md) skill.
