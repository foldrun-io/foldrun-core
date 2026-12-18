---
type: Reference
title: Decision record template
description: The shape every decision in this folder follows. Copy it; never edit it into a decision.
---

# NNNN. Short title, as a statement of what was decided

```yaml
---
type: Decision
title: NNNN. What was decided
description: One line a reader can act on without opening the file.
status: draft            # removed when the owner accepts it; deprecated when replaced
sources:                 # where the question came from: issue, PR, ticket, thread
  - id: https://github.com/acme/app/issues/123
---
```

## Context

What forces this choice now. Facts, with links.

## Options

At least two real ones. For each: what it gives, what it costs, how hard it
is to undo.

## Decision

The option chosen, in one paragraph.

## Consequences

What becomes easier, what becomes harder, what we accept.

## Controls

Links to the checks that hold the organization to it, e.g.
[top-level-commands](../../skills/controls/scripts/top-level-commands.mjs), or
"needs judgement", with the reason no check can.

## Links

The issue, pull request or ticket this came from and the ones that carry it
out. Put the same URLs in `sources:` so tools can read them.

## Replaces

A decision this one replaces, if any. Mark that one `status: deprecated` and
link it here; never delete it.
