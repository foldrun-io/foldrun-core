---
name: decide
description: Turns a question into a decision record. Draft, argue against it, revise, then the owner says yes to the draft they read.
trigger: manual
owner: cto@example.com
approvers:
  - cto@example.com
---

Start it with the question as the run's task, e.g. "Should we move the job
queue from Redis to Postgres?". Each run drafts in its own folder.

1. [[checker]] — Say where this run's draft goes, and pass the question on.
   run: node workspace/skills/controls/scripts/draft.mjs start workspace/storage/decisions
2. [[architect]] — Draft a decision record for the question in the previous agent's result, at the draft path it names, with status draft.
3. [[critic]] — Add your objections to the draft at the path named in the first agent's result.
4. [[architect]] — Answer each objection in the draft: change the recommendation, or say why it stands. Keep the objections and your answers in the file.
5. [[checker]] — Put this run's draft up for approval.
   run: node workspace/skills/controls/scripts/draft.mjs show workspace/storage/decisions
6!. [[checker]] — The owner accepts the decision as shown.
   preview: decisions/draft.md
   run: node workspace/skills/controls/scripts/accept.mjs workspace/storage/decisions
