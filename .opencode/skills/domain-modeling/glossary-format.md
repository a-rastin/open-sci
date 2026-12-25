---
name: glossary-format
---

# glossary.md Format

## Structure

```md
# {Context Name}

{One or two sentence description of what this context is and why it exists.}

## Language

**Order**:
{A one or two sentence description of the term}
_Avoid_: `Purchase`, `transaction`
_Persian equivalent term_: **سفارش**
{A one or two sentence description of the term in Persian}
_Avoid_: `خرید`

**Invoice**:
A request for payment sent to a customer after delivery.
_Avoid_: Bill, payment request
_Persian equivalent term_: **فاکتور**
{A one or two sentence description of the term in Persian}
_Avoid_: `صورت حساب`, `سیاهه`
```

## Rules

- **Be opinionated.** When multiple words exist for the same concept, pick the best one and list the others under `_Avoid_`.
- **Keep definitions tight.** One or two sentences max. Define what it IS, not what it does.
- **Only include terms specific to this project's context.** General programming concepts (timeouts, error types, utility patterns) don't belong even if the project uses them extensively. Before adding a term, ask: is this a concept unique to this context, or a general programming concept? Only the former belongs.
