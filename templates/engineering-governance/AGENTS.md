---
name: engineering-governance
description: Principles, decisions and rules for an organization building software, and one review flow that holds every change to them. Read this first.
foldrun_version: "0.1"
---

# Engineering governance

This project holds a software organization's principles, decisions and rules, and
checks code changes against them. Every agent here reads this file.

## Our principles

Replace these with your own. Keep them short: an agent reads them every
time it runs, and a principle is what decides a case no rule covers.

1. **Reversible first.** Prefer the choice that is cheap to undo. A choice
   that is hard to undo (a public API, a data format, a vendor) goes to the
   owner as a decision.
2. **Add, don't change.** A new field, route or option beside the old one is
   safe. Removing or renaming something people use is a break.
3. **One way to do one job.** Before adding something new, look for the
   thing it belongs in.
4. **A rule is real when something checks it.** Write the check with the
   rule, or say plainly that it needs judgement.

## Where things are

| What | Where | Who changes it |
|---|---|---|
| Principles | this file | the owner |
| Architecture | `knowledge/architecture.md` | the owner, by review |
| Decisions | `knowledge/decisions/` — one file each, `type: Decision` | proposed by `flows/decide.md`, accepted by the owner |
| Rules | `knowledge/policies/` — one file each, `type: Policy`, with a `## Controls` section | the owner |
| Checks for the rules | `skills/controls/scripts/` — one file per control, with fixtures | by review, like code |
| How to judge a change | `agents/reviewer/agent.md` | the owner |

`knowledge/` is read-only to the agents: they read the rules, they never
rewrite them. A replaced decision stays, with `status: deprecated` and a link
to the one that replaced it.

## The flows

- **`review`** checks one change. Start it with the change as its one input
  file (`git diff main...HEAD > change.diff`, then `foldrun invoke review
  --file ./change.diff`; dashboard **Run with… → Files**; `inputs:` on the API): the run holds those bytes. Without an
  input it reads `storage/review/candidate.diff` when it starts. Each run
  works in its own folder, `storage/review/by-run/<run id>/`. The controls run
  first and need no model; a failed mandatory
  control ends the run. The reviewer (read-only) then judges what the
  controls cannot; it may add a question for the owner, never remove one a
  control asked. When a question is open, the run stops for an approver,
  who reads `storage/review/report.md`.
- **`decide`** turns a question into a decision record: a draft, an argument
  against it, a revision, then the owner's yes on the draft they were shown.
- **`test-controls`** replays every control against its fixtures. Run it
  after changing a control, or put it on a schedule to catch a check that
  stopped working.

## Known limits (today)

- The approval preview shows one fixed path (`storage/review/report.md`,
  `storage/decisions/draft.md`), the latest run's. When two runs wait at a
  gate at once, approving the older one is refused (its copy was replaced)
  and it must be run again.
- A **test run** keeps its storage apart, but the gate's preview reads the
  project's live storage: in a test run the preview may be empty or show an
  older run's file, and the check above cannot catch it. In a test run,
  read the run's own report (`by-run/<run id>/report.md` in the run's
  storage) before you approve, not the preview.
- An approval is not yet tied to the exact bytes shown in the preview: a
  file changed between the preview and the yes is not detected.
- The review runs on a diff you hand it. Running it on every pull request,
  as a required check, needs the foldrun GitHub App.
