---
name: test-controls
description: Replays every control against its fixtures, so a check that was removed or stopped working is caught.
trigger: manual
---

To catch drift without anyone asking, change the trigger to
`schedule` with `schedule: "0 6 * * 1"`.

1. [[checker]] — Replay the fixtures.
   run: node workspace/skills/controls/scripts/test.mjs
   timeout: 300
