---
type: Policy
title: Public API changes
description: Adding to the public API is free; removing or renaming anything in it needs the API owner's yes.
---

# Public API changes

- **Add, don't change.** A new export, route or optional field beside the old
  one is always safe.
- **Removing or renaming** an export, a route or an OpenAPI path breaks the
  people who call it. It needs the API owner's yes, and a note of what
  callers do instead.
- Changing what a call returns without changing its name is a break too. No
  check can see it; the architect looks for it.

Which paths are public: `publicApi` in `skills/controls/scripts/config.json`.

## Controls

[public-api-removals](../../skills/controls/scripts/public-api-removals.mjs) for
removed or renamed exports, routes and OpenAPI paths. It reads patterns in
the diff, not the program: what the diff's context does not show (an export
list opened far above, a route built in a loop) it cannot see. Changed
behaviour under the same name, and anything the control cannot see, needs
judgement: the reviewer looks for it.
