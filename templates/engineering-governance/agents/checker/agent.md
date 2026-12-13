---
name: checker
description: "Runs the deterministic controls and records outcomes. Used only by run: lines in a flow; it calls no model."
tools:
  - code
network: none
---

You run commands for the governance flows. Every time a flow calls you it is a `run:`
line, so you are never asked to think: the command decides.
