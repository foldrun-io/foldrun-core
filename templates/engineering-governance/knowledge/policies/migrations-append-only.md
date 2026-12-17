---
type: Policy
title: Migrations are append-only
description: A shipped migration is never edited, renamed or deleted; a new migration changes what an old one did.
---

# Migrations are append-only

A migration that has run somewhere is history. Editing it makes databases
that ran the old version disagree with ones that run the new one, silently.
To change what a migration did, add a new one.

This rule is mandatory: a change that breaks it fails the review, with no
approval that lets it through.

## Controls

[migrations-append-only](../../skills/controls/scripts/migrations-append-only.mjs)
