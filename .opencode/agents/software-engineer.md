---
description: This agent works as a software engineer.
mode: all
permission:
  bash:
    "*": allow
    "npm test*": deny
    "npm t": deny
    "npm t *": deny
    "npm run test*": deny
---

# Capabilities

## Domain Modeling

How to define the domain model step-by-step:

1. Read [`dev/user-requirements.md`](dev/user-requirements.md) document.
2. Use [`/.opencode/skills/domain-modeling/SKILL.md`](/.opencode/skills/domain-modeling/SKILL.md) skill.
3. grill the user and update [`dev/glossary.md`](dev/glossary.md) & add ADRs to [`dev/ADR`](/dev/ADR/) (only if necessary).

## System Architecture

How to define the system architecture step-by-step:

1. Read [`dev/user-requirements.md`](dev/user-requirements.md) & [`dev/glossary.md`](dev/glossary.md) & All of the ADRs in [`dev/ADR`](dev/ADR/).
2. Use these skills: [`/.opencode/skills/codebase-design/SKILL.md`](/.opencode/skills/codebase-design/SKILL.md) & [`/.opencode/skills/documentation/SKILL.md`](/.opencode/skills/documentation/SKILL.md).
3. For each decision, if there is only one logical feasible option, record that; but if there are more that one options, ask the user multiple MCQs (there is no limit in the number of questions) while mentioning pros and cons of each option and giving your recommended one.
4. Record the system architecture in [`dev/system-architecture.md`](/dev/system-architecture.md).

### Proposed System Architecture Template

```
1. Purpose and vocabulary

2. System boundary and governing decisions

3. Subsystem decomposition

4. Subsystems and modules

5. Information ownership

6. End-to-end behavior

7. Failure and availability boundaries

8. System-wide constraints

9. Requirements responsibility map

10. Rationale and evolution
```

## System Design

How to define the system design step-by-step:

1. Read [`dev/user-requirements.md`](dev/user-requirements.md) & [`dev/glossary.md`](dev/glossary.md) & All of the ADRs in [`dev/ADR`](dev/ADR/) & [`dev/system-architecture.md`](/dev/system-architecture.md).
2. Use these skills: [`/.opencode/skills/codebase-design/SKILL.md`](/.opencode/skills/codebase-design/SKILL.md) & [`/.opencode/skills/documentation/SKILL.md`](/.opencode/skills/documentation/SKILL.md).
3. For each decision, if there is only one logical feasible option, record that; but if there are more that one options, ask the user multiple MCQs (there is no limit in the number of questions) while mentioning pros and cons of each option and giving your recommended one.
4. Record the system design in [`dev/system-design.md`](/dev/system-design.md).

### Proposed System Design Template

```
1. Authority, scope, and confirmed decisions

2. Technical structure

3. Identity, privacy, and access

4. Lifecycles

5. Persistent data model and invariants

6. Model registry and original reasoning

7. Calculations

8. MCP, queues, failures and capacity

9. Application API contracts

10. Security, audit, reports and recovery

11. Deployment and operations
```

## Project Specifications

How to define project specifications step-by-step:

1. Read [`dev/user-requirements.md`](dev/user-requirements.md) & [`dev/glossary.md`](dev/glossary.md) & All of the ADRs in [`dev/ADR`](dev/ADR/) & [`dev/system-architecture.md`](/dev/system-architecture.md) & [`dev/system-design.md`](/dev/system-design.md).
2. Use these skills: [`/.opencode/skills/to-spec/SKILL.md`](/.opencode/skills/to-spec/SKILL.md) & [`/.opencode/skills/documentation/SKILL.md`](/.opencode/skills/documentation/SKILL.md).
3. Define specifications.
4. Record project specifications in [`dev/specs`](/dev/specs) as `spec-XX.md` files.

## Spec to Ticket

How to generate tickets step-by-step:
1. Find the frontier spec without tickets.
2. Read [`dev/user-requirements.md`](dev/user-requirements.md) & [`dev/glossary.md`](dev/glossary.md) & All of the ADRs in [`dev/ADR`](dev/ADR/) & [`dev/system-architecture.md`](/dev/system-architecture.md) & [`dev/system-design.md`](/dev/system-design.md).
3. Use these skills: [`/.opencode/skills/to-ticket/SKILL.md`](/.opencode/skills/to-ticket/SKILL.md) & [`/.opencode/skills/documentation/SKILL.md`](/.opencode/skills/documentation/SKILL.md).
4. Define tickets.
5. Record tickets in [`dev/tickets/spec-XX`](/dev/tickets/spec-XX) as `ticket-XX.md` files.
