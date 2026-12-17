---
type: Decision
title: 0001. We record architecture decisions
description: Every decision that is hard to undo gets a short record in this folder, accepted by the owner.
---

# 0001. We record architecture decisions

## Context

Choices that are hard to undo get re-argued when their reasons are lost, and
agents follow rules better when the reason is written beside them.

## Options

- **Keep decisions in chat and tickets.** Free, but scattered; an agent
  cannot find them and nothing says which one is current.
- **One short record per decision, here.** A few minutes per decision; every
  agent reads them; a replaced one stays, marked.

## Decision

One record per decision, in the shape of `0000-template.md`, proposed by the
`decide` flow and accepted by the owner. A replaced decision stays, with
`status: deprecated` and a link to the one that replaced it.

## Consequences

The architect judges changes against these records. A decision with no check
says so, so it is judged rather than assumed to be enforced.

## Controls

[governance-files](../../skills/controls/scripts/governance-files.mjs): a change to
the repo's own decision records goes to an approver.
