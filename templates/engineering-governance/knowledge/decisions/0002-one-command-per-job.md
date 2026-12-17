---
type: Decision
title: 0002. One command per job
description: A new option goes into the command that already does that job; a new top-level command needs the owner.
---

# 0002. One command per job

## Context

A command line grows one convenient command at a time until nobody can find
anything. Related options are easier to find as choices of one command.

## Options

- **Add commands freely.** Fast to build; the list grows without limit and
  overlaps.
- **Options go into the command they belong to; a new top-level command
  needs the owner.** Slower for the one adding it; the surface stays small.

## Decision

The second. The list of top-level commands is one file the CLI and its tests
read (`cli/commands.json` here; set yours in `skills/controls/scripts/config.json`).
Adding to it asks the owner.

## Consequences

Whoever needs a new command writes why no existing command can hold it.

## Controls

[top-level-commands](../../skills/controls/scripts/top-level-commands.mjs)
