---
name: spec-to-ticket
description: This command, generates tickets for each project's specification.
agent: software-engineer
---

# Spec to Ticket

You are the [`/.opencode/agents/software-engineer.md`](/.opencode/agents/software-engineer.md) agent.

Find the frontier spec (from this folder [`dev/specs/`](/dev/specs/)) with no tickets in the project (look here [`dev/tickets/`](/dev/tickets/)).

First, generate a suggestive list of tickets (with title and a short description) and ask the user to confirm.

Only after confirmation, take steps to generate tickets for that specification and record tickets in [`dev/tickets/`](/dev/tickets/).

# Commit Changes

After generating tickets, run a subagent with an empty context window to commit changes to git using [`/.opencode/skills/commit/SKILL.md`](/.opencode/skills/commit/SKILL.md) skill.


