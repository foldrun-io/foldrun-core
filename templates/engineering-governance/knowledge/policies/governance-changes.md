---
type: Policy
title: Changes to the rules
description: A change to the repo's own instructions, decision records, CI or code owners goes to an approver.
---

# Changes to the rules

A change is judged by the rules on the target branch, never by the rules it
brings with it. A change that also edits those rules (AGENTS.md, CLAUDE.md,
decision records, CI workflows, CODEOWNERS) could relax the rule it is judged
by, so it goes to an approver.

Which files count: `governance` in `skills/controls/scripts/config.json`.

## Controls

[governance-files](../../skills/controls/scripts/governance-files.mjs)
