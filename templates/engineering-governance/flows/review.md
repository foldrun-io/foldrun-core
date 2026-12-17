---
name: review
description: Checks one code change against the team's rules. Controls first, then the reviewer's judgement, then the owner when a decision is open.
trigger: manual
owner: cto@example.com
approvers:
  - cto@example.com
---

Start it with the change as the run's one input, e.g.
`git diff main...HEAD > change.diff`, then `foldrun invoke review --file
./change.diff`, **Run with… → Files** in the dashboard, or `inputs:` on the API. The run holds those
bytes, so a later upload cannot swap them. (With no input, it reads
`storage/review/candidate.diff` when the first agent starts.) Every file the
run makes lives in its own folder, `storage/review/by-run/<run id>/`.

1. [[checker]] — Run every control on the change.
   run: node workspace/skills/controls/scripts/run.mjs workspace/storage/review
   timeout: 300
2. [[reviewer]] — Review the change against the principles, decisions and policies. The previous agent's result names the change and the control results to read. End your reply with PASS or OWNER-REVIEW on its own last line.
3. [[checker]] — Combine the controls and the review into the report. The reviewer may add a question for the owner but cannot remove one a control asked.
   run: node workspace/skills/controls/scripts/combine.mjs workspace/storage/review
4!. [[checker]] — The owner approves the change after reading the report.
   when: OWNER-REVIEW
   preview: review/report.md
   run: node workspace/skills/controls/scripts/record.mjs workspace/storage/review approved
