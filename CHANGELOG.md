# Changelog

Notable changes to `@foldrun/core`. The format is
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html) from 1.0.0:
a patch is a bug fix, nothing new; a minor adds something and breaks
nothing; a major breaks something, and its entry opens with Breaking
changes. Pre-releases (`1.3.0-rc.1`) are published under npm's `next` tag.

Entries are drafted from the commit subjects by `npm run release` and then
edited by a person — the commit messages in this repository are the best
description of a change anyone is going to write, so they are the source.

<!-- releases -->

## [104.2.0] — 2027-01-02

- fix(runs): a step's recorded memory is its highest, not what was left at the end ([115e9b1](https://github.com/foldrun-io/foldrun-core/commit/115e9b1))

### compute

- over 13 GiB of memory comes with at least 4 vCPU where the install says so ([df1eb73](https://github.com/foldrun-io/foldrun-core/commit/df1eb73))

## [104.1.0] — 2027-01-02

### New in the public API

- `READY_SIZES` from `@foldrun/core/resources`
- `readySizeText` from `@foldrun/core/resources`

### compute

- ready sizes, offered first by every editor ([5476454](https://github.com/foldrun-io/foldrun-core/commit/5476454))

## [104.0.0] — 2027-01-02

### Breaking changes

- a flow line with inputs: no longer sees large stored files it does not name; name them, or drop inputs: to be given everything. (58b0cad)

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `FlowStep` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`
- `matchFilter` from `@foldrun/core`

### New in the public API

- `parseWaitUntil` from `@foldrun/core`
- `WAIT_VALUES` from `@foldrun/core`

### flows

- one save for a group that waits until a time ([082b7dd](https://github.com/foldrun-io/foldrun-core/commit/082b7dd))
- a wait: until that was never read is not handed to on-fail: ([5358ea6](https://github.com/foldrun-io/foldrun-core/commit/5358ea6))
- wait: until a time, and a filter takes several file endings ([80a9c21](https://github.com/foldrun-io/foldrun-core/commit/80a9c21))

### runs

- a step is given only the large stored files its inputs: names ([58b0cad](https://github.com/foldrun-io/foldrun-core/commit/58b0cad))

## [103.2.0] — 2027-01-01

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `McpSpec` from `@foldrun/core`
- `HookDef` from `@foldrun/core/hooks`
- `SkillImportRecord` from `@foldrun/core/skill-import`

### New in the public API

- `@foldrun/core/plugin-import`
- `PluginFormat` from `@foldrun/core/plugin-import`
- `PluginPartKind` from `@foldrun/core/plugin-import`
- `PluginSource` from `@foldrun/core/plugin-import`
- `PluginTool` from `@foldrun/core/plugin-import`
- `PluginHook` from `@foldrun/core/plugin-import`
- `PluginReview` from `@foldrun/core/plugin-import`
- `PluginReviewOptions` from `@foldrun/core/plugin-import`
- `PluginPart` from `@foldrun/core/plugin-import`
- `PluginPlan` from `@foldrun/core/plugin-import`
- `InstalledPlugin` from `@foldrun/core/plugin-import`
- `PluginRemovalPlan` from `@foldrun/core/plugin-import`
- `readPluginArchive` from `@foldrun/core/plugin-import`
- `readPluginFolder` from `@foldrun/core/plugin-import`
- `looksLikePlugin` from `@foldrun/core/plugin-import`
- `reviewPlugin` from `@foldrun/core/plugin-import`
- `listPlugins` from `@foldrun/core/plugin-import`
- `planPluginImport` from `@foldrun/core/plugin-import`
- `PluginImportResult` from `@foldrun/core/plugin-import`
- `applyPluginImport` from `@foldrun/core/plugin-import`
- `planPluginRemoval` from `@foldrun/core/plugin-import`
- `removePlugin` from `@foldrun/core/plugin-import`
- `ImportedFrom` from `@foldrun/core/skill-import`
- `fileHashes` from `@foldrun/core/skill-import`
- `ImportEntries` from `@foldrun/core/skill-import`
- `archiveEntries` from `@foldrun/core/skill-import`
- `folderEntries` from `@foldrun/core/skill-import`
- `shown` from `@foldrun/core/skill-import`
- `assertSafeEntries` from `@foldrun/core/skill-import`
- `importLevel` from `@foldrun/core/skill-import`
- `asText` from `@foldrun/core/skill-import`
- `targetProblem` from `@foldrun/core/skill-import`
- `ImportBatch` from `@foldrun/core/skill-import`
- `commitImport` from `@foldrun/core/skill-import`
- `prepareSkillWrite` from `@foldrun/core/skill-import`

- fix(plugins): patterns an ES2017 target can compile ([2b15742](https://github.com/foldrun-io/foldrun-core/commit/2b15742))
- A stop ends a plugin's handlers; every copied program is reviewed; a half-read answer sent back is not the result ([a5468e9](https://github.com/foldrun-io/foldrun-core/commit/a5468e9))
- Plugin planning writes nothing; an answer that starts a sent-back one counts; files read once an event ([fcb87a3](https://github.com/foldrun-io/foldrun-core/commit/fcb87a3))
- Plugin scripts may start each other; a removal says what it took; a sent-back answer is matched from its start ([10ccd49](https://github.com/foldrun-io/foldrun-core/commit/10ccd49))
- Plugin plans are for one place, count the copies they make, and name agents that get every skill ([0a5987e](https://github.com/foldrun-io/foldrun-core/commit/0a5987e))
- Removals checked as they happen, late messages read, shared hooks that would clash refused ([9cab350](https://github.com/foldrun-io/foldrun-core/commit/9cab350))
- An answer a Stop hook sent back is no part of a step's result; plugin review gaps ([57213c8](https://github.com/foldrun-io/foldrun-core/commit/57213c8))
- Name a tool's fields so the agent-field guard does not read them ([9c14952](https://github.com/foldrun-io/foldrun-core/commit/9c14952))
- Plugin programs kept in library history, servers that count on their folder, names checked both ways ([3c36941](https://github.com/foldrun-io/foldrun-core/commit/3c36941))
- A plugin's own MCP programs run from its tool folder, and SSE servers import ([ebdf434](https://github.com/foldrun-io/foldrun-core/commit/ebdf434))
- Hooks in the open Agent Plugins format, and a plugin's hooks imported ([ba800c7](https://github.com/foldrun-io/foldrun-core/commit/ba800c7))
- A plugin's tool never takes a name an inline tool holds, and what is confirmed names who made it ([9952160](https://github.com/foldrun-io/foldrun-core/commit/9952160))
- Names the frontmatter guard does not read as agent fields ([9774ae5](https://github.com/foldrun-io/foldrun-core/commit/9774ae5))
- A plugin's update and removal never take a file a person changed since ([e133747](https://github.com/foldrun-io/foldrun-core/commit/e133747))

### Import a plugin

- its skills and MCP servers, updated and removed as one ([0d0b122](https://github.com/foldrun-io/foldrun-core/commit/0d0b122))

### Plugin hooks

- files checked before every handler; a refused rewrite never reaches them; answers sent back are kept in order ([2d6c92a](https://github.com/foldrun-io/foldrun-core/commit/2d6c92a))
- every scanner finding counts, and only reviewed handlers are installed ([383b8e6](https://github.com/foldrun-io/foldrun-core/commit/383b8e6))

### Plugin import

- bounded copies, one data folder per plugin, names kept apart ([01ac7dc](https://github.com/foldrun-io/foldrun-core/commit/01ac7dc))

### Plugins

- a folder that became a file does not stop the list ([4079ffb](https://github.com/foldrun-io/foldrun-core/commit/4079ffb))
- a file that cannot be read is kept and said to be; large updates plan fast; a hook clash offers what helps ([f9fcb9c](https://github.com/foldrun-io/foldrun-core/commit/f9fcb9c))
- hooks before the agent count against the step's timeout; names a project cannot read back stay out; an unreadable file is no new one ([febfda4](https://github.com/foldrun-io/foldrun-core/commit/febfda4))
- a program nothing can run is left out; too many parts are refused at once; no Python cache in a tool's folder ([a58a779](https://github.com/foldrun-io/foldrun-core/commit/a58a779))
- removals name every user of a part, files a server needs must come along ([18ccac6](https://github.com/foldrun-io/foldrun-core/commit/18ccac6))
- dropped files are nobody's, a server's folder must come along, bounded reads ([0b9e0c7](https://github.com/foldrun-io/foldrun-core/commit/0b9e0c7))

## [103.1.0] — 2027-01-01

- fix(model-supply): GLM is not told to call a tool when none is left ([666cda2](https://github.com/foldrun-io/foldrun-core/commit/666cda2))
- fix(model-supply): GLM is never offered tools a named choice left out, and gets them all when one is required ([04d3b98](https://github.com/foldrun-io/foldrun-core/commit/04d3b98))
- fix(model-supply): a deferred tool named by tool_choice is still sent to GLM ([f122230](https://github.com/foldrun-io/foldrun-core/commit/f122230))
- feat(model-supply): each GLM model is sent the thinking, effort, tools and schema it takes ([43d2da3](https://github.com/foldrun-io/foldrun-core/commit/43d2da3))

## [103.0.0] — 2026-12-31

### Breaking changes

- Node.js 26 or newer is needed; an installed copy on an older Node keeps running and says how to get it. (bde42f2)
- the Node.js it runs on (>=26) — was >=22

- fix(runtime): npm packages are built again for a new Node.js, and mixed images have it too ([5f71e22](https://github.com/foldrun-io/foldrun-core/commit/5f71e22))

### deps

- js-yaml 3.15.3 (a crafted file could use up the CPU) ([bf17c4f](https://github.com/foldrun-io/foldrun-core/commit/bf17c4f))

### feat

- Node.js 26, the sandbox image included ([bde42f2](https://github.com/foldrun-io/foldrun-core/commit/bde42f2))

### fix

- a mixed Python and Node.js image can compile a package that has no ready build ([36a1c62](https://github.com/foldrun-io/foldrun-core/commit/36a1c62))

## [102.3.0] — 2026-12-30

- refactor(core): no file needs itself through others, and a test keeps it so ([a1fd58b](https://github.com/foldrun-io/foldrun-core/commit/a1fd58b))

### test

- FOLDRUN_TEST_CONCURRENCY for a busy machine, as platform and web have ([2ba3b01](https://github.com/foldrun-io/foldrun-core/commit/2ba3b01))

## [102.2.1] — 2026-12-30

### fix

- a flow's, eval's or library item's name is always text ([b26ad08](https://github.com/foldrun-io/foldrun-core/commit/b26ad08))

### test

- a numeric flow name is offered as its file's name ([f75dfda](https://github.com/foldrun-io/foldrun-core/commit/f75dfda))

## [102.2.0] — 2026-12-30

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepAttempt` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`

### New in the public API

- `unchargedTry` from `@foldrun/core`

- A try that failed because of us is not charged (FOL-662) ([0d81c15](https://github.com/foldrun-io/foldrun-core/commit/0d81c15))

### FOL-662

- resets under the settlement lock, a started go's owed row, bounded report reads ([53bd846](https://github.com/foldrun-io/foldrun-core/commit/53bd846))
- third review: owed tries, net debt, atomic resets, reports per member and model ([5a30c74](https://github.com/foldrun-io/foldrun-core/commit/5a30c74))
- second review: late, partial and reset give-backs come out right ([d0b91ad](https://github.com/foldrun-io/foldrun-core/commit/d0b91ad))
- fixes from review: exact splits, returned credit keeps its top-up, no extra read per charge ([2d64327](https://github.com/foldrun-io/foldrun-core/commit/2d64327))

## [102.1.0] — 2026-12-30

- A process group's walls are set at each launch (Codex, FOL-622) ([76118e5](https://github.com/foldrun-io/foldrun-core/commit/76118e5))
- A change of the sandbox's rules ends only the jobs inside it (FOL-622) ([e276d20](https://github.com/foldrun-io/foldrun-core/commit/e276d20))

## [102.0.0] — 2026-12-30

### Breaking changes

- `PlatformHooks` from `@foldrun/core` — its shape changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RunRecord` from `@foldrun/core`

- Only a funding refusal stops work already under way ([45d8e7c](https://github.com/foldrun-io/foldrun-core/commit/45d8e7c))
- A step under way keeps its retries when a new one is refused; a stop pressed meanwhile is a stop ([a2fbd6f](https://github.com/foldrun-io/foldrun-core/commit/a2fbd6f))
- Ask before a new step whatever else the platform bills by; only a live sandbox is under way ([ae2e418](https://github.com/foldrun-io/foldrun-core/commit/ae2e418))

### runner

- the platform is asked before each new step (FOL-445) ([d34c1c1](https://github.com/foldrun-io/foldrun-core/commit/d34c1c1))

## [101.1.0] — 2026-12-29

### generate

- xml, yaml, tar and gz (FOL-288) ([2557df6](https://github.com/foldrun-io/foldrun-core/commit/2557df6))

## [101.0.0] — 2026-12-29

### Breaking changes

- `assertMayDecideApproval` from `@foldrun/core` — parameter 5 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `ApprovalDecision` from `@foldrun/core`

- fix(deps): node-forge 1.4.4 -> 1.5.0 (CVE-2026-159117, CVE-2026-161164) ([0ad4603](https://github.com/foldrun-io/foldrun-core/commit/0ad4603))
- The organization's only member may approve the runs they start ([a608523](https://github.com/foldrun-io/foldrun-core/commit/a608523))
- build(deps): bump the minor-and-patch group across 1 directory with 3 updates ([64857fe](https://github.com/foldrun-io/foldrun-core/commit/64857fe))
- build(deps): bump the actions group with 2 updates ([d9be37d](https://github.com/foldrun-io/foldrun-core/commit/d9be37d))

### engine

- code_execution goes to the gateway, which runs it itself (FOL-759) ([9e0e33d](https://github.com/foldrun-io/foldrun-core/commit/9e0e33d))

### Mail

- a retry that gets no answer is not reported as too fast ([1dba5d5](https://github.com/foldrun-io/foldrun-core/commit/1dba5d5))
- a send refused for being too fast waits and is tried again ([2a25033](https://github.com/foldrun-io/foldrun-core/commit/2a25033))

### Web vendors

- all 41 entries re-read against their docs on 29 Dec 2026 ([45a3454](https://github.com/foldrun-io/foldrun-core/commit/45a3454))

## [100.6.0] — 2026-12-28

### Notification choices

- text messages can be turned off on their own ([b93f792](https://github.com/foldrun-io/foldrun-core/commit/b93f792))

## [100.5.0] — 2026-12-28

- Nothing core says names koder (#678) ([be64c4e](https://github.com/foldrun-io/foldrun-core/commit/be64c4e))

## [100.4.1] — 2026-12-28

- fix(runner): a step that only runs a command is no colleague to message ([842bff9](https://github.com/foldrun-io/foldrun-core/commit/842bff9))

## [100.4.0] — 2026-12-27

### New in the public API

- `makeProjectLink` from `@foldrun/core`

### fix

- a stop that taskkill cannot do still ends the shell; a missing folder is not a missing Git (#672) [skip ci] ([e41b288](https://github.com/foldrun-io/foldrun-core/commit/e41b288))
- a setting web.browse does not know is named in the refusal [skip ci] ([88b1ce0](https://github.com/foldrun-io/foldrun-core/commit/88b1ce0))

### test

- a clock set back a little does not fail a wait ([cdfa67b](https://github.com/foldrun-io/foldrun-core/commit/cdfa67b))

## [100.3.0] — 2026-12-26

- feat(web): offer browser provider + values in the editor and schema (#668) ([da0b8c0](https://github.com/foldrun-io/foldrun-core/commit/da0b8c0))

### test

- a wait is measured on the steady clock ([da42898](https://github.com/foldrun-io/foldrun-core/commit/da42898))

## [100.2.0] — 2026-12-26

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `SearchChoice` from `@foldrun/core`
- `BrowseSettings` from `@foldrun/core`
- `SearchChoice` from `@foldrun/core/providers`
- `BrowseSettings` from `@foldrun/core/providers`

- feat(web): own and local browser providers, with window current|new (#665) ([181ae34](https://github.com/foldrun-io/foldrun-core/commit/181ae34))

### test

- the large-files memory check takes the least of three tries on a busy machine ([51fbfa9](https://github.com/foldrun-io/foldrun-core/commit/51fbfa9))
- the package-cache test does not depend on the machine's umask ([d0b1855](https://github.com/foldrun-io/foldrun-core/commit/d0b1855))

## [100.1.0] — 2026-12-25

### New in the public API

- `EFFORT_ALIASES` from `@foldrun/core/model-names`

- [CF-Pages-Skip] [skip ci] The pre-push checks: one temp folder, by its real name, gone at the end ([4cb98e1](https://github.com/foldrun-io/foldrun-core/commit/4cb98e1))

### fix

- a coding session starts without the frontmatter and web provider tables ([d34a9a4](https://github.com/foldrun-io/foldrun-core/commit/d34a9a4))

## [100.0.0] — 2026-12-25

### Breaking changes

- `BrowseSettings` from `@foldrun/core` — engine changed
- `BrowseSettings` from `@foldrun/core/providers` — engine changed

### New in the public API

- `BROWSE_ENVIRONMENT` from `@foldrun/core`
- `ENVIRONMENT_LAUNCH_KEYS` from `@foldrun/core`
- `ENVIRONMENT_NOT_LIVE` from `@foldrun/core`
- `ENVIRONMENT_SCREEN_KEYS` from `@foldrun/core`
- `environmentNotLive` from `@foldrun/core`
- `environmentPairProblem` from `@foldrun/core`
- `readEnvironmentValue` from `@foldrun/core`
- `BrowseEnvironment` from `@foldrun/core`
- `BROWSE_SETTING_KEYS` from `@foldrun/core`
- `BROWSE_ENVIRONMENT` from `@foldrun/core/providers`
- `ENVIRONMENT_LAUNCH_KEYS` from `@foldrun/core/providers`
- `ENVIRONMENT_NOT_LIVE` from `@foldrun/core/providers`
- `ENVIRONMENT_SCREEN_KEYS` from `@foldrun/core/providers`
- `environmentNotLive` from `@foldrun/core/providers`
- `environmentPairProblem` from `@foldrun/core/providers`
- `readEnvironmentValue` from `@foldrun/core/providers`
- `BrowseEnvironment` from `@foldrun/core/providers`
- `BROWSE_SETTING_KEYS` from `@foldrun/core/providers`

- The local checks clean up their own temporary files ([f254356](https://github.com/foldrun-io/foldrun-core/commit/f254356))
- The browser's environment: screen, touch, speed, clock, sensors and more in web.browse ([bb8f546](https://github.com/foldrun-io/foldrun-core/commit/bb8f546))

## [99.3.7] — 2026-12-25

### fix

- a tool that reads its input ends instead of waiting for ever ([dea2f2d](https://github.com/foldrun-io/foldrun-core/commit/dea2f2d))

## [99.3.6] — 2026-12-25

- fix(generate): a file name without its ending gets it ([c5ffe6f](https://github.com/foldrun-io/foldrun-core/commit/c5ffe6f))

## [99.3.5] — 2026-12-25

- fix(failure): saved runs with the note keep their stop and check; koder still shows a file that was not kept ([bf5969c](https://github.com/foldrun-io/foldrun-core/commit/bf5969c))
- fix(failure): a note on files that were not kept no longer hides why a step failed ([5616802](https://github.com/foldrun-io/foldrun-core/commit/5616802))

### test

- the note on files that were not kept is an info line ([094d330](https://github.com/foldrun-io/foldrun-core/commit/094d330))

## [99.3.4] — 2026-12-25

### fix

- a hook is deleted whole, like a tool or a skill ([2f3567e](https://github.com/foldrun-io/foldrun-core/commit/2f3567e))
- renaming a project keeps its stored files ([7500a46](https://github.com/foldrun-io/foldrun-core/commit/7500a46))

## [99.3.3] — 2026-12-25

### fix

- deleting a file or a secret says whether there was one ([f906337](https://github.com/foldrun-io/foldrun-core/commit/f906337))

## [99.3.2] — 2026-12-25

### docs

- the starter's flow example has no {{topic}}, which nothing fills in ([f7f7db6](https://github.com/foldrun-io/foldrun-core/commit/f7f7db6))

## [99.3.1] — 2026-12-25

### fix

- one unreadable run no longer stops the clean-up of every other abandoned run ([565a4b0](https://github.com/foldrun-io/foldrun-core/commit/565a4b0))

## [99.3.0] — 2026-12-25

- A refused project name says project, not workspace ([acd9530](https://github.com/foldrun-io/foldrun-core/commit/acd9530))

### fix

- a step a rerun kept counts once, in the run that did it ([f34d1f5](https://github.com/foldrun-io/foldrun-core/commit/f34d1f5))

## [99.2.0] — 2026-12-25

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RunSummaryStep` from `@foldrun/core`

### New in the public API

- `isQuestionStep` from `@foldrun/core`

### fix

- whoever started a run may answer its ask: step ([34977ef](https://github.com/foldrun-io/foldrun-core/commit/34977ef))

## [99.1.0] — 2026-12-24

### ops log

- keep the provider's request id and the caller's trace id (FOL-506, FOL-510) ([b290734](https://github.com/foldrun-io/foldrun-core/commit/b290734))

## [99.0.0] — 2026-12-24

### Breaking changes

- `StepAttempt` from `@foldrun/core` — status changed
- `StepGate` from `@foldrun/core` — kind changed
- `AskingHook` from `@foldrun/core` — on is new and required
- `recordAttempt` from `@foldrun/core` — parameter 3 changed
- `operatorBlock` from `@foldrun/core` — parameter 1 changed
- `PlatformHooks` from `@foldrun/core` — its shape changed
- `holdPublicVersion` from `@foldrun/core` — parameter 3 changed
- `Driver` from `@foldrun/core` — put changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`
- `checkAssertion` from `@foldrun/core`
- `HarvestOptions` from `@foldrun/core`
- `ApprovalDecision` from `@foldrun/core`

### New in the public API

- `hookGateOpen` from `@foldrun/core`
- `StartReceipt` from `@foldrun/core`
- `FileBody` from `@foldrun/core`
- `saveCopyDir` from `@foldrun/core`
- `isHookGateId` from `@foldrun/core`
- `startAskText` from `@foldrun/core`
- `HOOK_ASK_EVENTS` from `@foldrun/core/hooks`
- `hookDigest` from `@foldrun/core/hooks`
- `StartAsk` from `@foldrun/core/hooks`
- `START_ASKS_MAX` from `@foldrun/core/hooks`
- `startAsksOf` from `@foldrun/core/hooks`

- Leftover private copies are swept once an hour; one door makes them (review) ([a32c36b](https://github.com/foldrun-io/foldrun-core/commit/a32c36b))
- fix(flows): run:, verify: and an eval's run: keep the agent's runtime PATH ([30db841](https://github.com/foldrun-io/foldrun-core/commit/30db841))
- Two runs may save the same large file at once on a plain disk ([d00dd6f](https://github.com/foldrun-io/foldrun-core/commit/d00dd6f))

### deps

- @hono/node-server past its advisory ([28fce69](https://github.com/foldrun-io/foldrun-core/commit/28fce69))

### fix

- a run's large files are saved, checked and brought back in pieces ([d4031cb](https://github.com/foldrun-io/foldrun-core/commit/d4031cb))

### hooks

- an agent.before hook may ask a person before the agent starts (FOL-794) ([ac5a5b1](https://github.com/foldrun-io/foldrun-core/commit/ac5a5b1))

### Public files

- a large one is checked from a copy, not whole in memory ([fc66fbf](https://github.com/foldrun-io/foldrun-core/commit/fc66fbf))

### test

- two more tests wait for the result, not for a quiet machine ([34a5749](https://github.com/foldrun-io/foldrun-core/commit/34a5749))
- two tests fail on the fault, not on a busy machine ([9b316e7](https://github.com/foldrun-io/foldrun-core/commit/9b316e7))

## [98.1.0] — 2026-12-24

- A test run holds back Telegram sends made with GET (#632) ([e2c31fe](https://github.com/foldrun-io/foldrun-core/commit/e2c31fe))

## [98.0.0] — 2026-12-24

### Breaking changes

- `PlatformHooks` from `@foldrun/core` — its shape changed

### New in the public API

- `ServedRoute` from `@foldrun/core`

- fix(step cost): the operator's fallback is priced as itself, not as who served the calls before it ([e96dcdf](https://github.com/foldrun-io/foldrun-core/commit/e96dcdf))
- Ask who served a step only for a run with an id ([0049538](https://github.com/foldrun-io/foldrun-core/commit/0049538))
- A step's cost goes by who served it: Anthropic's API, a login or Bedrock ([cec5ff4](https://github.com/foldrun-io/foldrun-core/commit/cec5ff4))

## [97.0.0] — 2026-12-24

### Breaking changes

- `sendPlainNotification` from `@foldrun/core` — parameter 3 changed
- `sendPlainNotificationOutcome` from `@foldrun/core` — parameter 3 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `MailFace` from `@foldrun/core`

### New in the public API

- `PlainMessage` from `@foldrun/core`
- `@foldrun/core/generate-source`
- `generateName` from `@foldrun/core/generate-source`
- `generateSource` from `@foldrun/core/generate-source`

- The review's findings: files stay in their folder, the price first, a busy engine waited for, exact numbers ([b9277bd](https://github.com/foldrun-io/foldrun-core/commit/b9277bd))
- A mail template may set its heading, preview line and reason (FOL-536) ([5a46852](https://github.com/foldrun-io/foldrun-core/commit/5a46852))
- A mail whose pictures are blocked shows the brand's name, not cut-off alt words (FOL-536) ([1cb1307](https://github.com/foldrun-io/foldrun-core/commit/1cb1307))
- Every mail goes out in one shared layout, with its plain-text copy (FOL-536) ([577972c](https://github.com/foldrun-io/foldrun-core/commit/577972c))

### Alerts and run mails

- Persian for a brand that writes it, one button each (FOL-536) ([2e3ee0c](https://github.com/foldrun-io/foldrun-core/commit/2e3ee0c))

### generate

- a Markdown deck starts a slide at each heading ([5a86e41](https://github.com/foldrun-io/foldrun-core/commit/5a86e41))
- a source file is read in a module of its own, and page.html#id takes one artboard ([301642b](https://github.com/foldrun-io/foldrun-core/commit/301642b))

### Generate

- a source file with its pictures, replace, and deck templates ([73dfe9a](https://github.com/foldrun-io/foldrun-core/commit/73dfe9a))

### Mail

- an address in words we did not write stays text, never a link or a button (FOL-536) ([cfe9e6f](https://github.com/foldrun-io/foldrun-core/commit/cfe9e6f))

## [96.2.0] — 2026-12-24

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RunSummaryStep` from `@foldrun/core`
- `AgentStep` from `@foldrun/core`
- `SearchChoice` from `@foldrun/core`
- `SearchChoice` from `@foldrun/core/providers`

### New in the public API

- `UseSlots` from `@foldrun/core/limits`

- Web fetch finds a way to open a page; run summaries keep the estimate mark (#626) ([fcd003b](https://github.com/foldrun-io/foldrun-core/commit/fcd003b))

## [96.1.0] — 2026-12-24

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepAttempt` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`
- `AssertionResult` from `@foldrun/core`
- `CaseResult` from `@foldrun/core`
- `EvalResult` from `@foldrun/core`
- `EvalHistoryEntry` from `@foldrun/core`
- `Grade` from `@foldrun/core`
- `GradeSummary` from `@foldrun/core`
- `CompareConfigResult` from `@foldrun/core`
- `ProbeReport` from `@foldrun/core`

### New in the public API

- `pricedCost` from `@foldrun/core`

- A step's cost is the list price of the model that ran, not the SDK's guess (#623) ([1c2403f](https://github.com/foldrun-io/foldrun-core/commit/1c2403f))

## [96.0.0] — 2026-12-24

### Breaking changes

- `PlatformHooks` from `@foldrun/core` — its shape changed

### fix

- a step's large files are collected in pieces (#621) ([bd99039](https://github.com/foldrun-io/foldrun-core/commit/bd99039))

## [95.0.0] — 2026-12-23

### Breaking changes

- `TriggerAdmission` from `@foldrun/core` — its declaration changed

### New in the public API

- `FlowSecrets` from `@foldrun/core`
- `flowSecretsReader` from `@foldrun/core`
- `WEB_PROVIDER_SECRETS` from `@foldrun/core`
- `WEB_PROVIDER_SECRETS` from `@foldrun/core/providers`

### First agent

- say which secrets a flow still needs (#619) ([c3f1968](https://github.com/foldrun-io/foldrun-core/commit/c3f1968))

## [94.1.2] — 2026-12-23

- fix(storage): a path that cannot be looked at stops no other file being saved ([ebb1c76](https://github.com/foldrun-io/foldrun-core/commit/ebb1c76))
- fix(storage): no wait between reading the index and acting on it ([ad37a99](https://github.com/foldrun-io/foldrun-core/commit/ad37a99))
- fix(storage): large files are hashed and copied without holding the process ([9b25c57](https://github.com/foldrun-io/foldrun-core/commit/9b25c57))

## [94.1.1] — 2026-12-23

- fix(revisions): a snapshot reads its files side by side (#615) ([8da58c2](https://github.com/foldrun-io/foldrun-core/commit/8da58c2))

## [94.1.0] — 2026-12-23

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `materializeFiles` from `@foldrun/core`
- `HarvestOptions` from `@foldrun/core`

### New in the public API

- `unsavedRunsHere` from `@foldrun/core`
- `UnsavedRun` from `@foldrun/core`
- `MaterializeOptions` from `@foldrun/core`

- test(storage): the baseline check follows the runner's new reader ([48cf03d](https://github.com/foldrun-io/foldrun-core/commit/48cf03d))
- fix(storage): work built on an edit its own run has since saved is not a conflict ([e4c0a1c](https://github.com/foldrun-io/foldrun-core/commit/e4c0a1c))
- fix(storage): an edit kept for a live run keeps its name, its owner and its base ([a095ed1](https://github.com/foldrun-io/foldrun-core/commit/a095ed1))
- fix(storage): overlapping runs keep their own work, and a delete at the wrong moment costs nobody a file ([0fbb7aa](https://github.com/foldrun-io/foldrun-core/commit/0fbb7aa))

## [94.0.2] — 2026-12-23

- fix(storage): only a run's files take a run's secret mark; one failed index read never empties the index ([f3c3c78](https://github.com/foldrun-io/foldrun-core/commit/f3c3c78))
- fix(storage): a run's secret is marked whoever saved its file, and a step's own write is always work ([075fcbe](https://github.com/foldrun-io/foldrun-core/commit/075fcbe))
- fix(storage): notes of copies hold under overlapping runs and a full disk ([2be20e0](https://github.com/foldrun-io/foldrun-core/commit/2be20e0))
- fix(storage): a file deleted or renamed on one machine no longer comes back from another's copy ([cbffedb](https://github.com/foldrun-io/foldrun-core/commit/cbffedb))

## [94.0.1] — 2026-12-23

- build(deps): bump hono from 4.13.18 to 4.13.28 (#607) ([dbdfedc](https://github.com/foldrun-io/foldrun-core/commit/dbdfedc))

## [94.0.0] — 2026-12-22

### Breaking changes

- `writeRun` from `@foldrun/core` — parameter 4 changed
- `driveRun` from `@foldrun/core` — parameter 6 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RunRecord` from `@foldrun/core`

### New in the public API

- `claimDigest` from `@foldrun/core`

- fix(runs): a driver whose claim was taken over writes nothing more (#603) ([56f7605](https://github.com/foldrun-io/foldrun-core/commit/56f7605))

## [93.3.0] — 2026-12-22

- feat(ops-log): unmatched request path shape (#604) ([003e939](https://github.com/foldrun-io/foldrun-core/commit/003e939))

## [93.2.2] — 2026-12-22

- test(scripts): wait for a real pid (#605) ([5d9fb2f](https://github.com/foldrun-io/foldrun-core/commit/5d9fb2f))

## [93.2.1] — 2026-12-22

- chore(build): mark run-time filesystem paths for Turbopack's tracer (#601) ([5aa44dd](https://github.com/foldrun-io/foldrun-core/commit/5aa44dd))

## [93.2.0] — 2026-12-22

- feat(migration): rename retired model words in stored agents (with the compute migration) (#599) ([31f7d0d](https://github.com/foldrun-io/foldrun-core/commit/31f7d0d))

## [93.1.0] — 2026-12-22

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `writeRun` from `@foldrun/core`

### New in the public API

- `runHasEnded` from `@foldrun/core`

- fix(runs): a driver that lost its run never saves over an ended record (#597) ([cf5adee](https://github.com/foldrun-io/foldrun-core/commit/cf5adee))

## [93.0.1] — 2026-12-22

- fix(models): sonnet and opus mean the 5.6 models (#595) ([3e6a9d3](https://github.com/foldrun-io/foldrun-core/commit/3e6a9d3))

## [93.0.0] — 2026-12-22

### Breaking changes

- `PlatformHooks` from `@foldrun/core` — its shape changed

### New in the public API

- `LATEST_FAMILY_MODELS` from `@foldrun/core/model-names`

- fix(models): pin every Claude family for a step on the operator's credential (#593) ([fe0e634](https://github.com/foldrun-io/foldrun-core/commit/fe0e634))

## [92.0.0] — 2026-12-21

### Breaking changes

- `putFile` from `@foldrun/core` — parameter 6 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `paidSecondRan` from `@foldrun/core`

- feat(generate): the generate tool, slice 1 — text to files (txt, md, csv, json, zip, docx, pptx, xlsx, pdf, svg, png) (#591) ([3fda3fc](https://github.com/foldrun-io/foldrun-core/commit/3fda3fc))

## [91.1.0] — 2026-12-21

- feat(tools): door capabilities name the MCP tools by area_verb (#588) ([b74667b](https://github.com/foldrun-io/foldrun-core/commit/b74667b))

## [91.0.2] — 2026-12-21

- fix(engine): helper env objects typecheck under web's NodeJS.ProcessEnv (#586) ([379d481](https://github.com/foldrun-io/foldrun-core/commit/379d481))

## [91.0.1] — 2026-12-21

- fix(runner): a run picked up again never saves another worker's stale files; clean files keep their share link (#584) ([337b00a](https://github.com/foldrun-io/foldrun-core/commit/337b00a))

## [91.0.0] — 2026-12-21

### Breaking changes

- foldrun_debate / foldrun_review are no longer offered or (c8c9374)

### New in the public API

- `renamedDenial` from `@foldrun/core`
- `renamedDenial` from `@foldrun/core/tool-names`

- feat(tools)!: our server tools in Anthropic's shapes; model_debate and code_review (#582) ([c8c9374](https://github.com/foldrun-io/foldrun-core/commit/c8c9374))

## [90.0.0] — 2026-12-21

### Breaking changes

- a model or hook that called Edit with edits, Bash with (1122975)

- feat(engine)!: file tools match Claude Code; our extras move behind tool search (#580) ([1122975](https://github.com/foldrun-io/foldrun-core/commit/1122975))

## [89.0.0] — 2026-12-21

### Breaking changes

- `checkAssertion` from `@foldrun/core` — parameter 6 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `EvalInfo` from `@foldrun/core`

### feat

- wallet calls on Bedrock, every path, IAM, dashboard, CLI, docs (wallet-bedrock slices 4, 7–11) (#578) ([4fce471](https://github.com/foldrun-io/foldrun-core/commit/4fce471))

## [88.2.1] — 2026-12-21

- build(deps): bump the minor-and-patch group with 6 updates (#576) ([09057a1](https://github.com/foldrun-io/foldrun-core/commit/09057a1))
- build(deps): bump softprops/action-gh-release (#575) ([7c24a83](https://github.com/foldrun-io/foldrun-core/commit/7c24a83))

## [88.2.0] — 2026-12-21

### New in the public API

- `failsRun` from `@foldrun/core`
- `failingStep` from `@foldrun/core`

- fix(runner): a platform failure on an optional step fails the run (#573) ([946d5c0](https://github.com/foldrun-io/foldrun-core/commit/946d5c0))

## [88.1.2] — 2026-12-21

- fix(browser): after a handback the refusal says exactly how to inspect; the read may bound its output (FOL-822) ([e4f2527](https://github.com/foldrun-io/foldrun-core/commit/e4f2527))

## [88.1.1] — 2026-12-20

- test(live): wait for both owners' outcomes, not a fixed delay ([4a93066](https://github.com/foldrun-io/foldrun-core/commit/4a93066))
- fix(live): one bootstrap per pod across connections (FOL-822) ([10a21dc](https://github.com/foldrun-io/foldrun-core/commit/10a21dc))
- fix(live): socket needs step token ([d8b01d5](https://github.com/foldrun-io/foldrun-core/commit/d8b01d5))

### test

- live control socket token ([54c4867](https://github.com/foldrun-io/foldrun-core/commit/54c4867))

## [88.1.0] — 2026-12-20

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepQuestion` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`

### New in the public API

- `BrowserAsk` from `@foldrun/core`
- `notifyQuestion` from `@foldrun/core`

- fix(live): stop paid waiting at expiry and retain millisecond waits (FOL-822) ([92da529](https://github.com/foldrun-io/foldrun-core/commit/92da529))
- fix(live): an unconfirmed revoke keeps the browser closed to the agent until live=end (FOL-822) ([e9e4dbb](https://github.com/foldrun-io/foldrun-core/commit/e9e4dbb))
- fix(live): synchronize deadline handback and account for browser request time (FOL-822) ([5ad3c79](https://github.com/foldrun-io/foldrun-core/commit/5ad3c79))
- Suppress expired browser notifications on delayed sandbox events (FOL-822) ([04173c4](https://github.com/foldrun-io/foldrun-core/commit/04173c4))
- Preserve question slots on refusal and admit inspection after handback (FOL-822) ([db37b0e](https://github.com/foldrun-io/foldrun-core/commit/db37b0e))
- Connect the live owner to the driver’s paid wait gate and reject expired asks (FOL-822) ([b186a5d](https://github.com/foldrun-io/foldrun-core/commit/b186a5d))
- wip(fol-822e): slice as built and fixed by Codex (FOL-822) ([bb18c9b](https://github.com/foldrun-io/foldrun-core/commit/bb18c9b))
- wip(fol-822d): slice as built and fixed by Codex (FOL-822) ([1c1b1ae](https://github.com/foldrun-io/foldrun-core/commit/1c1b1ae))
- wip(fol-822b): slice as built and fixed by Codex (FOL-822) ([94561cc](https://github.com/foldrun-io/foldrun-core/commit/94561cc))
- wip(fol-822a): slice as built and fixed by Codex (FOL-822) ([e64762e](https://github.com/foldrun-io/foldrun-core/commit/e64762e))

### fix

- require successful inspection and bound browser waits (FOL-822) ([e0c58c3](https://github.com/foldrun-io/foldrun-core/commit/e0c58c3))

## [88.0.1] — 2026-12-20

- fix(browse): no user-agent drift warning for an identity pinned to its own build (FOL-821) ([68dc864](https://github.com/foldrun-io/foldrun-core/commit/68dc864))
- fix(browse): review round — engine overrides, identity pins, slim recovery, WebMCP live, labels, docs (FOL-821) ([fc2229f](https://github.com/foldrun-io/foldrun-core/commit/fc2229f))
- fix(browse): browser.launch on the step trail (FOL-821) ([181ea7b](https://github.com/foldrun-io/foldrun-core/commit/181ea7b))
- wip(fol-821): slice as built and fixed by Codex (FOL-821) ([90bfcab](https://github.com/foldrun-io/foldrun-core/commit/90bfcab))

## [88.0.0] — 2026-12-20

### Breaking changes

- `StepRecord` from `@foldrun/core` — sandbox changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RunEvent` from `@foldrun/core`
- `agentContext` from `@foldrun/core`

- fix(browse): network policy keeps any web tool; memory preset and OOM telemetry for the gallery web tool only (FOL-820) ([31ec9a0](https://github.com/foldrun-io/foldrun-core/commit/31ec9a0))
- fix(browse): review round 5 — gallery web only for memory, OOM dedupe, crawl and Browserbase kept, docs (FOL-820) ([5bd48a0](https://github.com/foldrun-io/foldrun-core/commit/5bd48a0))
- fix(browse): review round 4 — Docker and crawl as on main, gallery web only, browser.oom, NotFound kept (FOL-820) ([31c1f1a](https://github.com/foldrun-io/foldrun-core/commit/31c1f1a))
- fix(browse): a browse call never hangs; browsing steps get browser memory; browser trail events (FOL-820) ([dafe7c3](https://github.com/foldrun-io/foldrun-core/commit/dafe7c3))

## [87.0.0] — 2026-12-20

### Breaking changes

- `ScanOptions` from `@foldrun/core/scan` — effortRunsAs changed

- test(models): drop the sonnet[1m] case with its engine change ([93b3cba](https://github.com/foldrun-io/foldrun-core/commit/93b3cba))
- revert(models): leave sonnet[1m] engine handling as on main (out of scope) ([f37fc84](https://github.com/foldrun-io/foldrun-core/commit/f37fc84))
- fix(models): sonnet[1m] on direct supply; keep the public effort-check callback (review) ([2e49370](https://github.com/foldrun-io/foldrun-core/commit/2e49370))
- fix(models): keep the change to Claude-name routing; drop run tier handling; no alias redaction (review) ([6811374](https://github.com/foldrun-io/foldrun-core/commit/6811374))
- fix(models): qualified tiers checked and trimmed everywhere; explicit Claude family on direct supply (review) ([92c2c7c](https://github.com/foldrun-io/foldrun-core/commit/92c2c7c))
- fix(models): keep tiers, implicit models and subagent tiers on the default provider (review) ([bafbf82](https://github.com/foldrun-io/foldrun-core/commit/bafbf82))
- fix(models): a Claude name runs on Anthropic, not the organization's default provider ([6c61df6](https://github.com/foldrun-io/foldrun-core/commit/6c61df6))

## [86.5.0] — 2026-12-20

### New in the public API

- `canRunCommand` from `@foldrun/core`
- `canRunCommand` from `@foldrun/core/tool-names`
- `stepFingerprintText` from `@foldrun/core/scan`

- fix(check): fingerprint run-without-bash by step content; compute eligibility once (review) ([3f78cb8](https://github.com/foldrun-io/foldrun-core/commit/3f78cb8))
- fix(check): run-without-bash names explicit denials, skips unreadable YAML (review) ([4227761](https://github.com/foldrun-io/foldrun-core/commit/4227761))
- fix(check): run-without-bash covers headerless agents and names an explicit denial (review) ([a42b5e9](https://github.com/foldrun-io/foldrun-core/commit/a42b5e9))
- feat(check): warn when a flow's run: step names an agent without Bash ([6fc654e](https://github.com/foldrun-io/foldrun-core/commit/6fc654e))

## [86.4.2] — 2026-12-20

- fix(converse): leave out cache points Bedrock refuses for Ergo and Kimi ([a6a5a79](https://github.com/foldrun-io/foldrun-core/commit/a6a5a79))

## [86.4.1] — 2026-12-20

- test(root-env): the env dump appears whole, so a loaded machine never reads it half written ([9d4f3be](https://github.com/foldrun-io/foldrun-core/commit/9d4f3be))

## [86.4.0] — 2026-12-20

- feat(agent-compute): revertAgentCompute, the way back past row 12 ([4ba6c75](https://github.com/foldrun-io/foldrun-core/commit/4ba6c75))

## [86.3.0] — 2026-12-19

### New in the public API

- `@foldrun/core/source-links`
- `SourceLink` from `@foldrun/core/source-links`
- `SourceLinks` from `@foldrun/core/source-links`
- `sourceLinkGraph` from `@foldrun/core/source-links`

### feat

- index source links and backlinks with the rename reference walker ([4bd6720](https://github.com/foldrun-io/foldrun-core/commit/4bd6720))

## [86.2.0] — 2026-12-19

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `ScanOptions` from `@foldrun/core/scan`

- Allow repository secret checks to include all supplied text ([fdfa3f5](https://github.com/foldrun-io/foldrun-core/commit/fdfa3f5))

## [86.1.4] — 2026-12-19

- fix(failure): no regex s flag (ES2017 typecheck) ([6ca4945](https://github.com/foldrun-io/foldrun-core/commit/6ca4945))
- fix(ops-log): a 402 billing refusal is policy_denied, not platform_error ([b50eb7d](https://github.com/foldrun-io/foldrun-core/commit/b50eb7d))
- fix(failure): a run: line its flow refuses is the customer's, not platform_error ([d125b67](https://github.com/foldrun-io/foldrun-core/commit/d125b67))

## [86.1.3] — 2026-12-19

- fix(caps): a non-finite, negative or non-number cap never becomes a ceiling ([ca6d060](https://github.com/foldrun-io/foldrun-core/commit/ca6d060))

## [86.1.2] — 2026-12-19

- fix(rename): an agent that has run can be renamed ([d60460b](https://github.com/foldrun-io/foldrun-core/commit/d60460b))

## [86.1.1] — 2026-12-19

- fix(secrets): load SQLite with process.getBuiltinModule so the dashboard build keeps it ([b685851](https://github.com/foldrun-io/foldrun-core/commit/b685851))

## [86.1.0] — 2026-12-19

### New in the public API

- `lockFileForProcess` from `@foldrun/core`

- Describe frontmatter by execution environment and test runner parity ([b971d0e](https://github.com/foldrun-io/foldrun-core/commit/b971d0e))
- fix(failure): recognize sandbox exit 143 after a requested stop (FOL-740) ([deab27e](https://github.com/foldrun-io/foldrun-core/commit/deab27e))
- Verify SQLite warning filtering and fallback on earlier Node versions ([1a2e19f](https://github.com/foldrun-io/foldrun-core/commit/1a2e19f))
- Support file writers on Node builds without SQLite ([39be1bd](https://github.com/foldrun-io/foldrun-core/commit/39be1bd))
- Preserve existing install key material byte for byte ([7e24571](https://github.com/foldrun-io/foldrun-core/commit/7e24571))
- Sync the published hook generation directory ([3f9f46a](https://github.com/foldrun-io/foldrun-core/commit/3f9f46a))
- Keep vault lock inodes outside replaceable account directories ([f75ec2c](https://github.com/foldrun-io/foldrun-core/commit/f75ec2c))
- Keep existing lock-file protocol for unrelated writers ([ed795da](https://github.com/foldrun-io/foldrun-core/commit/ed795da))
- Serialize and atomically publish hook generations ([8094bbb](https://github.com/foldrun-io/foldrun-core/commit/8094bbb))
- Hold file mutations under a process-lifetime write lock ([a3c33e0](https://github.com/foldrun-io/foldrun-core/commit/a3c33e0))
- Publish one synced install key on first use ([8938511](https://github.com/foldrun-io/foldrun-core/commit/8938511))

## [86.0.0] — 2026-12-19

### Breaking changes

- `renameWorkspaceFile` from `@foldrun/core` — parameter 5 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RunRecord` from `@foldrun/core`
- `RunSummary` from `@foldrun/core`

### New in the public API

- `readRunFlow` from `@foldrun/core`
- `renameStoragePath` from `@foldrun/core`

### feat

- rename and move any file or folder, references and trigger state follow, one journal intent ([72d040e](https://github.com/foldrun-io/foldrun-core/commit/72d040e))

## [85.0.0] — 2026-12-19

### Breaking changes

- `saveWorkspace` from `@foldrun/core` — parameter 4 changed
- `startFlowRun` from `@foldrun/core` — parameter 9 changed
- `PlatformHooks` from `@foldrun/core` — its shape changed
- `WorkspaceLifecycle` from `@foldrun/core` — move changed
- `WorkspaceLifecycle` from `@foldrun/core/history` — move changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `deleteWorkspace` from `@foldrun/core`
- `deleteWorkspaceAsync` from `@foldrun/core`
- `renameWorkspace` from `@foldrun/core`
- `renameWorkspaceAsync` from `@foldrun/core`
- `enqueueAutoStart` from `@foldrun/core`
- `Revision` from `@foldrun/core`
- `RevisionSummary` from `@foldrun/core`
- `moveLocalHistory` from `@foldrun/core`
- `moveWorkspaceStorage` from `@foldrun/core`
- `materializeFiles` from `@foldrun/core`
- `retargetSecretWorkspaces` from `@foldrun/core`
- `DeployOptions` from `@foldrun/core`
- `Revision` from `@foldrun/core/history`
- `RevisionSummary` from `@foldrun/core/history`
- `moveLocalHistory` from `@foldrun/core/history`

### New in the public API

- `dropLocalHistory` from `@foldrun/core`
- `revisionFileChanged` from `@foldrun/core`
- `setFilePublicationGuard` from `@foldrun/core`
- `uploadEvents` from `@foldrun/core`
- `drainUploadEvents` from `@foldrun/core`
- `dropLocalHistory` from `@foldrun/core/history`
- `revisionFileChanged` from `@foldrun/core/history`

- Exercise baseline protection when a run parks between steps ([7f62257](https://github.com/foldrun-io/foldrun-core/commit/7f62257))
- Expose a read-only lifecycle routing preflight on records ports ([0f30d74](https://github.com/foldrun-io/foldrun-core/commit/0f30d74))
- Bound publication retries when storage cannot confirm the uploaded blob ([26ae23a](https://github.com/foldrun-io/foldrun-core/commit/26ae23a))
- Keep deploy notices durable before revision publication ([ea9a936](https://github.com/foldrun-io/foldrun-core/commit/ea9a936))
- Protect transferred revisions and propagate prepared mode to records and file indexes ([426d7f0](https://github.com/foldrun-io/foldrun-core/commit/426d7f0))
- Back off failed storage trigger deliveries and retain terminal issues ([9c2767d](https://github.com/foldrun-io/foldrun-core/commit/9c2767d))
- Stage dated deploy notices and recognize a committed no-op ([42a190a](https://github.com/foldrun-io/foldrun-core/commit/42a190a))
- Check secret retargeting before publishing a lifecycle intent ([3d0e59e](https://github.com/foldrun-io/foldrun-core/commit/3d0e59e))
- Upload canonical bytes before acquiring the publication lock ([5705f3f](https://github.com/foldrun-io/foldrun-core/commit/5705f3f))
- Use the materialized file baseline at park and final harvest ([6d8a450](https://github.com/foldrun-io/foldrun-core/commit/6d8a450))
- Keep run outputs across concurrent file and directory name conflicts ([490ae1e](https://github.com/foldrun-io/foldrun-core/commit/490ae1e))
- Resolve the shared hook budget after module initialization ([a76428c](https://github.com/foldrun-io/foldrun-core/commit/a76428c))
- Serialize stale lock reclamation before replacing a dead holder ([f454bef](https://github.com/foldrun-io/foldrun-core/commit/f454bef))
- Clean up failed notification acknowledgement writes ([9a84f3e](https://github.com/foldrun-io/foldrun-core/commit/9a84f3e))
- Keep upload triggers compatible with earlier records ports ([c71ccea](https://github.com/foldrun-io/foldrun-core/commit/c71ccea))
- Publish project name metadata atomically during rename ([ef50a72](https://github.com/foldrun-io/foldrun-core/commit/ef50a72))
- Verify interrupted package merges recover through the existing source journal ([c009fe9](https://github.com/foldrun-io/foldrun-core/commit/c009fe9))
- Fence upload publication against project cleanup and name reuse ([4bf4c0b](https://github.com/foldrun-io/foldrun-core/commit/4bf4c0b))
- Sync file index publication and retry independent upload consumers ([e6440d5](https://github.com/foldrun-io/foldrun-core/commit/e6440d5))
- Stage deploy notifications before publishing their revision ([5c0ace3](https://github.com/foldrun-io/foldrun-core/commit/5c0ace3))
- Commit upload trigger events with files and retry pending deliveries ([9c1306b](https://github.com/foldrun-io/foldrun-core/commit/9c1306b))
- Resume project source, storage and history transfers under reserved names ([147e9d7](https://github.com/foldrun-io/foldrun-core/commit/147e9d7))
- Unpublish the storage index and retry outstanding bucket cleanup ([03c5fdc](https://github.com/foldrun-io/foldrun-core/commit/03c5fdc))
- Retain queryable operation receipts with source revisions ([181f9b1](https://github.com/foldrun-io/foldrun-core/commit/181f9b1))
- Recover reviewed skill imports with their source revision ([cda0999](https://github.com/foldrun-io/foldrun-core/commit/cda0999))
- Sweep aged unreferenced project upload objects during daily maintenance ([153063f](https://github.com/foldrun-io/foldrun-core/commit/153063f))
- Preserve concurrent uploads during run harvest ([1ab38c0](https://github.com/foldrun-io/foldrun-core/commit/1ab38c0))

## [84.0.1] — 2026-12-19

### fix

- seal the billing files' locks and in-flight copies ([6a80501](https://github.com/foldrun-io/foldrun-core/commit/6a80501))

## [84.0.0] — 2026-12-19

### Breaking changes

- `saveWorkspace` from `@foldrun/core` — parameter 4 changed
- `writeSourceFiles` from `@foldrun/core` — parameter 5 changed
- `recordRevision` from `@foldrun/core` — parameter 4 changed
- `recordRevision` from `@foldrun/core/history` — parameter 4 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `syncBundleFor` from `@foldrun/core`
- `syncWorkspaceBundles` from `@foldrun/core`
- `DeployOptions` from `@foldrun/core`

### New in the public API

- `workspaceEdit` from `@foldrun/core`
- `journalSourceDeletion` from `@foldrun/core`
- `validateLibraryFile` from `@foldrun/core`

- Keep deploy state private and recover refused source writes ([c36ca27](https://github.com/foldrun-io/foldrun-core/commit/c36ca27))
- Keep agent-owned memory and its index in place during deploy ([5a2e655](https://github.com/foldrun-io/foldrun-core/commit/5a2e655))
- Recover source edits and their revisions from the same deploy intent ([62c4069](https://github.com/foldrun-io/foldrun-core/commit/62c4069))
- Share library validation and recover interrupted deploys on source access ([d5d200d](https://github.com/foldrun-io/foldrun-core/commit/d5d200d))
- Journal source replacement and preserve live runtime files in place ([395daa1](https://github.com/foldrun-io/foldrun-core/commit/395daa1))

## [83.0.0] — 2026-12-19

### Breaking changes

- `saveWorkspace` from `@foldrun/core` — parameter 4 changed
- `planDeploy` from `@foldrun/core` — parameter 4 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `keptOnDeploy` from `@foldrun/core`
- `DeployOptions` from `@foldrun/core`
- `unpackSnapshot` from `@foldrun/core/snapshot-archive`

### New in the public API

- `isRuntimeDataPath` from `@foldrun/core`
- `SnapshotLimitRefused` from `@foldrun/core/snapshot-archive`

### feat

- deploy on git push from linked GitHub and GitLab repositories ([5831857](https://github.com/foldrun-io/foldrun-core/commit/5831857))

### fix

- distinguish archive size refusals for repository callers ([2943ad0](https://github.com/foldrun-io/foldrun-core/commit/2943ad0))

## [82.4.0] — 2026-12-19

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RunRecord` from `@foldrun/core`
- `RunSummary` from `@foldrun/core`

### New in the public API

- `StoredSecret` from `@foldrun/core`
- `isStoredProjectOAuth` from `@foldrun/core`
- `rewrapProjectVault` from `@foldrun/core`
- `setSecretInheritanceGuard` from `@foldrun/core`
- `setOutboundNotificationGuard` from `@foldrun/core`
- `configuredNotifications` from `@foldrun/core`

### feat

- move a project to another organization, slice 3 — the copy-and-cutover worker (behind projects.move_execution, off by default) (#527) ([656899a](https://github.com/foldrun-io/foldrun-core/commit/656899a))

## [82.3.0] — 2026-12-18

### feat

- move a project to another organization, slice 2 — offers and consent (behind the "Project move offers" setting, off by default) (#525) ([0e6f2cf](https://github.com/foldrun-io/foldrun-core/commit/0e6f2cf))

## [82.2.0] — 2026-12-18

### New in the public API

- `listWorkspaceNames` from `@foldrun/core`
- `vaultStoreServing` from `@foldrun/core`
- `parseNotifyConfig` from `@foldrun/core`

### feat

- move a project to another organization, slice 1 — a read-only impact preview (what moves, stays, is revoked or reconnects; blockers; capacity) (#523) ([c9c26f1](https://github.com/foldrun-io/foldrun-core/commit/c9c26f1))

## [82.1.1] — 2026-12-18

### fix

- dev findings 18 Dec — the deployed check runs every flow rule the CLI does; unknown model names warn (config/unknown-model); /a2a on the API host; DELETE source takes ?path=; whoami aligns; the unknown-command hint names the command you typed (#521) ([69a95b9](https://github.com/foldrun-io/foldrun-core/commit/69a95b9))

## [82.1.0] — 2026-12-18

### ui

- Find in the top bar on every page; Organization settings in seven tabs; every page says less (owner, 18 Dec 2026) (#519) ([4dec583](https://github.com/foldrun-io/foldrun-core/commit/4dec583))

## [82.0.0] — 2026-12-18

### Breaking changes

- `OAuthPreset` from `@foldrun/core` — scopes_example changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `McpSpec` from `@foldrun/core`
- `SecretLimit` from `@foldrun/core`
- `OAuth2Config` from `@foldrun/core`
- `TokenClient` from `@foldrun/core`
- `tokenAuthProblem` from `@foldrun/core`

### New in the public API

- `isNewToolName` from `@foldrun/core`
- `readToolName` from `@foldrun/core`
- `unpinnedMcpRunner` from `@foldrun/core`
- `OAUTH_PROVIDER_PRESETS` from `@foldrun/core`
- `isSafeName` from `@foldrun/core/tool-names`
- `isNewToolName` from `@foldrun/core/tool-names`
- `readToolName` from `@foldrun/core/tool-names`
- `unpinnedMcpRunner` from `@foldrun/core/tool-sort`

### feat

- connections that work and OAuth you can find (#517) ([8b99e6d](https://github.com/foldrun-io/foldrun-core/commit/8b99e6d))

## [81.0.0] — 2026-12-18

### Breaking changes

- `setFrontmatterScalar` from `@foldrun/core` — parameter 3 changed
- `projectVocabulary` from `@foldrun/core` — parameter 2 changed
- `setFrontmatterScalar` from `@foldrun/core/flow-patterns` — parameter 3 changed
- `projectVocabulary` from `@foldrun/core/project-vocabulary` — parameter 2 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `parseFlow` from `@foldrun/core`
- `Vocabulary` from `@foldrun/core`
- `readIndex` from `@foldrun/core`
- `listStorage` from `@foldrun/core`
- `nearestField` from `@foldrun/core/scan`
- `ScanOptions` from `@foldrun/core/scan`

### New in the public API

- `hookToolNames` from `@foldrun/core`
- `fieldCompletions` from `@foldrun/core`
- `flowOptionCompletionsAt` from `@foldrun/core`
- `flowStepPathSource` from `@foldrun/core`
- `projectPaths` from `@foldrun/core`

### feat

- autocomplete everywhere — project and storage paths in the editors, searchable selects, chip pickers for lists; foldrun check warns on a missing path (owner, 18 Dec 2026) (#515) ([01bec78](https://github.com/foldrun-io/foldrun-core/commit/01bec78))

## [80.1.0] — 2026-12-18

- feat(models): every organization runs catalogue models (Ergo, GPT…) from credits; every model list shows them (owner, 18 Dec 2026, option a) (#513) ([9cfe473](https://github.com/foldrun-io/foldrun-core/commit/9cfe473))

## [80.0.0] — 2026-12-18

### Breaking changes

- one compute field on agents replaces size: and resources: (settings plan row 12) (#511) (b108526)
- `writeSourceFiles` from `@foldrun/core` — parameter 5 changed
- `PlatformHooks` from `@foldrun/core` — its shape changed
- `recordRevision` from `@foldrun/core` — parameter 4 changed
- `recordRevision` from `@foldrun/core/history` — parameter 4 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`
- `agentContext` from `@foldrun/core`

### New in the public API

- `@foldrun/core/resources`
- `RESOURCE_BOUNDS` from `@foldrun/core/resources`
- `ResourceOverride` from `@foldrun/core/resources`
- `quantityMi` from `@foldrun/core/resources`
- `anyMemoryMi` from `@foldrun/core/resources`
- `diskQuantityMi` from `@foldrun/core/resources`
- `readResources` from `@foldrun/core/resources`
- `resourcesProblem` from `@foldrun/core/resources`
- `hasOverride` from `@foldrun/core/resources`
- `ComputeAsk` from `@foldrun/core/resources`
- `readCompute` from `@foldrun/core/resources`
- `computeProblem` from `@foldrun/core/resources`

### feat

- one compute field on agents replaces size: and resources: (settings plan row 12) (#511) ([b108526](https://github.com/foldrun-io/foldrun-core/commit/b108526))

## [79.0.0] — 2026-12-18

### Breaking changes

- Organization and Project everywhere customers look (owner, 18 Dec 2026) (#509) (7bb2e1a)

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `FlowWarning` from `@foldrun/core`

### rename

- Organization and Project everywhere customers look (owner, 18 Dec 2026) (#509) ([7bb2e1a](https://github.com/foldrun-io/foldrun-core/commit/7bb2e1a))

## [78.0.0] — 2026-12-18

### Breaking changes

- `StepRecord` from `@foldrun/core` — modelSource changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `buildSubagentSpecs` from `@foldrun/core`
- `SubagentSpec` from `@foldrun/core/subagents`

### New in the public API

- `inheritedModelSetting` from `@foldrun/core`
- `fitSubagentEfforts` from `@foldrun/core`
- `agentsMdName` from `@foldrun/core/agents-md`
- `settingWord` from `@foldrun/core/model-names`

### feat

- model and effort defaults in organization and project AGENTS.md; additions and kept skill rules written down (settings plan rows 10, 11, 18) (#507) ([ffa1c59](https://github.com/foldrun-io/foldrun-core/commit/ffa1c59))

## [77.0.0] — 2026-12-17

### Breaking changes

- `MAX_TURNS_CAP` from `@foldrun/core` — was a const, now a value
- `runNeedsOf` from `@foldrun/core` — parameter 1 changed
- `buildFlowRun` from `@foldrun/core` — parameter 8 changed
- `createFlowRun` from `@foldrun/core` — parameter 8 changed
- `startFlowRun` from `@foldrun/core` — parameter 9 changed
- `PlatformHooks` from `@foldrun/core` — its shape changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `FlowStep` from `@foldrun/core`
- `FlowInfo` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`
- `RunRecord` from `@foldrun/core`
- `stampRunNeeds` from `@foldrun/core`
- `EvalRunOptions` from `@foldrun/core`
- `enqueueAutoStart` from `@foldrun/core`
- `cascadeLimits` from `@foldrun/core/limits`
- `resolveNetwork` from `@foldrun/core/network`
- `ScanOptions` from `@foldrun/core/scan`
- `agentAsks` from `@foldrun/core/local-resources`

### New in the public API

- `orderedRunGroups` from `@foldrun/core`
- `rewindReachableSteps` from `@foldrun/core`
- `requestedRunHosts` from `@foldrun/core`
- `launchAllowedHosts` from `@foldrun/core`
- `launchCaps` from `@foldrun/core`
- `launchBudgetCeiling` from `@foldrun/core`
- `evalBudgetOverride` from `@foldrun/core`
- `evalCapTarget` from `@foldrun/core`
- `runBudgetOverride` from `@foldrun/core`
- `launchBudgetOf` from `@foldrun/core`
- `callCapLayer` from `@foldrun/core/limits`

### feat

- caps only tighten; a run may lower a cap, never raise or remove it (settings plan row 9) (#505) ([2d94631](https://github.com/foldrun-io/foldrun-core/commit/2d94631))

## [76.0.0] — 2026-12-17

### Breaking changes

- Clients using /v1/library must switch to the new shelf URLs. (8b619d1)

### api

- team shelves at /v1/<kind> (R1c) (#503) ([8b619d1](https://github.com/foldrun-io/foldrun-core/commit/8b619d1))

## [75.0.0] — 2026-12-17

### Breaking changes

- `OwnerSource` from `@foldrun/core` — its declaration changed
- `resolveOwner` from `@foldrun/core` — parameter 4 changed
- `parseEval` from `@foldrun/core` — parameter 3 changed
- `deployIssues` from `@foldrun/core` — parameter 2 changed
- `planDeploy` from `@foldrun/core` — parameter 4 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `AgentInfo` from `@foldrun/core`
- `FlowInfo` from `@foldrun/core`
- `WorkspaceSummary` from `@foldrun/core`
- `EvalInfo` from `@foldrun/core`
- `LibraryEntry` from `@foldrun/core`
- `HookDef` from `@foldrun/core/hooks`
- `ScanOptions` from `@foldrun/core/scan`

### New in the public API

- `parseProjectFlow` from `@foldrun/core`
- `manifestRequiredProblems` from `@foldrun/core/scan`
- `documentMetadata` from `@foldrun/core/skill-fields`

### feat

- one header for every file: name, description, owner, metadata (settings plan row 7) (#501) ([c7f4504](https://github.com/foldrun-io/foldrun-core/commit/c7f4504))

## [74.1.0] — 2026-12-17

- refactor(flows): wait and condition parsers in a dependency-free module (FOL-818 follow-up) (#499) ([ad0bc0b](https://github.com/foldrun-io/foldrun-core/commit/ad0bc0b))

## [74.0.0] — 2026-12-17

### Breaking changes

- callers of /v1/account/... move to /v1/team/... (defaults: /v1/team/defaults). (c6f8a65)

### api

- team routes at /v1/team, team defaults at /v1/team/defaults (R1b) (#497) ([c6f8a65](https://github.com/foldrun-io/foldrun-core/commit/c6f8a65))

## [73.0.0] — 2026-12-17

### Breaking changes

- Replace agent scripts: grants and project or library scripts/ programs with folder tools. Skill-local helper scripts remain supported. (417e54b)
- `agentScripts` from `@foldrun/core` is gone (it was never deprecated)
- `listWorkspaceFiles` from `@foldrun/core` — parameter 3 changed
- `PatternEdit` from `@foldrun/core` — its declaration changed
- `Vocabulary` from `@foldrun/core` — agentLocal changed
- `LibraryKind` from `@foldrun/core` — its declaration changed
- `keptScripts` from `@foldrun/core` is gone (it was never deprecated)
- `AccountTree` from `@foldrun/core` — retiredScripts is new and required
- `AgentReach` from `@foldrun/core/a2a-reach` — scripts is gone
- `PatternEdit` from `@foldrun/core/flow-patterns` — its declaration changed
- `Kind` from `@foldrun/core/kinds` — its declaration changed
- `keptScripts` from `@foldrun/core/tool-names` is gone (it was never deprecated)

### New in the public API

- `stepGateConflicts` from `@foldrun/core`
- `assertReadableSourcePath` from `@foldrun/core`
- `globMatcher` from `@foldrun/core`
- `flowCommandPaths` from `@foldrun/core`
- `retiredScriptBlockers` from `@foldrun/core`
- `retiredLibraryScripts` from `@foldrun/core`
- `libraryScriptCheckFiles` from `@foldrun/core`
- `readAuthoredFrontmatter` from `@foldrun/core/frontmatter-read`

- fix(flows): pattern edits bind the router to the chosen step; conflicting gates warn in check (FOL-818 follow-up) (#496) ([0106c2c](https://github.com/foldrun-io/foldrun-core/commit/0106c2c))
- docs(doors): what starts a flow on its own is the Flows → Triggers tab (#493) ([6f466bd](https://github.com/foldrun-io/foldrun-core/commit/6f466bd))

### feat

- drop agent scripts: and the project/library scripts/ kind (#495) ([417e54b](https://github.com/foldrun-io/foldrun-core/commit/417e54b))

## [72.0.0] — 2026-12-17

### Breaking changes

- `deployIssues` from `@foldrun/core` — parameter 2 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `agentContext` from `@foldrun/core`
- `checkFiles` from `@foldrun/core`
- `ScanOptions` from `@foldrun/core/scan`

### New in the public API

- `libraryOutwardTools` from `@foldrun/core`

- fix(runs): scratch a step makes never becomes project source; readers load definitions first (#491) ([7579f6a](https://github.com/foldrun-io/foldrun-core/commit/7579f6a))

## [71.0.0] — 2026-12-17

### Breaking changes

- `PatternEdit` from `@foldrun/core` — its declaration changed
- `PatternEdit` from `@foldrun/core/flow-patterns` — its declaration changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`

### New in the public API

- `normalizeUntilLine` from `@foldrun/core`

- feat(flows): agent patterns as one edit each, and a critic loop that revises (FOL-818) (#488) ([5121f49](https://github.com/foldrun-io/foldrun-core/commit/5121f49))

## [70.0.0] — 2026-12-17

### Breaking changes

- settings leave flow lines; agent before flow; retry: {times, model, effort} (settings plan rows 6+8) (#486) (a126c0e)
- `parseFlow` from `@foldrun/core` — parameter 3 changed
- `RunRecord` from `@foldrun/core` — modelOverride changed
- `warmGate` from `@foldrun/core` now needs 2 arguments, was 1
- `agentContext` from `@foldrun/core` — parameter 7 changed
- `runNeedsOf` from `@foldrun/core` — parameter 1 changed
- `buildFlowRun` from `@foldrun/core` — parameter 8 changed
- `createFlowRun` from `@foldrun/core` — parameter 8 changed
- `AgentModelInfo` from `@foldrun/core` — model changed
- `RuleOptionKey` from `@foldrun/core` — its declaration changed
- `PatternOptions` from `@foldrun/core` — its declaration changed
- `PlatformHooks` from `@foldrun/core` — its shape changed
- `RuleOptionKey` from `@foldrun/core/flow-patterns` — its declaration changed
- `PatternOptions` from `@foldrun/core/flow-patterns` — its declaration changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `FlowStep` from `@foldrun/core`
- `updateFlowStep` from `@foldrun/core`
- `StepAttempt` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`
- `buildSubagentSpecs` from `@foldrun/core`
- `enqueueAutoStart` from `@foldrun/core`
- `deployIssues` from `@foldrun/core`

### New in the public API

- `REMOVED_SETTINGS` from `@foldrun/core`
- `removedStepOption` from `@foldrun/core`
- `parseRetry` from `@foldrun/core`
- `stampRunNeeds` from `@foldrun/core`

### feat

- settings leave flow lines; agent before flow; retry: {times, model, effort} (settings plan rows 6+8) (#486) ([a126c0e](https://github.com/foldrun-io/foldrun-core/commit/a126c0e))

## [69.0.1] — 2026-12-17

- fix(layout): stop the account search at a worktree's .git file (#484) ([c4248e5](https://github.com/foldrun-io/foldrun-core/commit/c4248e5))

## [69.0.0] — 2026-12-17

### Breaking changes

- callers of /v1/workspaces/... move to /v1/projects/...; scripts using --workspace use --project. (143e326)

### api

- project routes at /v1/projects, project:* scopes, --project (R1a) (#482) ([143e326](https://github.com/foldrun-io/foldrun-core/commit/143e326))

## [68.1.0] — 2026-12-17

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`

- feat(flows): a loop hands the reviewer's last reply to the step it sends back (#480) ([41f9397](https://github.com/foldrun-io/foldrun-core/commit/41f9397))

## [68.0.0] — 2026-12-17

### Breaking changes

- saved webhook, inbound-mail, event and A2A URLs must be replaced with the new ones (0da090b)

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `rotateWebhook` from `@foldrun/core`
- `webhookToken` from `@foldrun/core`
- `webhookPath` from `@foldrun/core`

### New in the public API

- `webhookHeaderPath` from `@foldrun/core`

### api

- move external deliveries to /v1/inbound/<id> (R2) (#478) ([0da090b](https://github.com/foldrun-io/foldrun-core/commit/0da090b))

## [67.0.0] — 2026-12-16

### Breaking changes

- `saveWorkspace` from `@foldrun/core` — parameter 4 changed
- `recordRevision` from `@foldrun/core` — parameter 4 changed
- `RevisionView` from `@foldrun/core` — snapshot changed
- `listRevisions` from `@foldrun/core` — parameter 3 changed
- `recordRevision` from `@foldrun/core/history` — parameter 4 changed
- `RevisionView` from `@foldrun/core/history` — snapshot changed
- `listRevisions` from `@foldrun/core/history` — parameter 3 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `Revision` from `@foldrun/core`
- `RevisionSummary` from `@foldrun/core`
- `snapshotAtLocal` from `@foldrun/core`
- `snapshotAt` from `@foldrun/core`
- `restoreSnapshot` from `@foldrun/core`
- `DeployOptions` from `@foldrun/core`
- `Revision` from `@foldrun/core/history`
- `RevisionSummary` from `@foldrun/core/history`
- `snapshotAtLocal` from `@foldrun/core/history`
- `snapshotAt` from `@foldrun/core/history`
- `restoreSnapshot` from `@foldrun/core/history`

### New in the public API

- `writeSourceFiles` from `@foldrun/core`
- `LIBRARY_TEXT_EXT` from `@foldrun/core`
- `SKILL_HISTORY_PREFIX` from `@foldrun/core`
- `moveLocalHistory` from `@foldrun/core`
- `SKILL_HISTORY_PREFIX` from `@foldrun/core/history`
- `moveLocalHistory` from `@foldrun/core/history`
- `uploadedSkill` from `@foldrun/core/skill-import`
- `skillShelf` from `@foldrun/core/skill-import`
- `skillNameCollision` from `@foldrun/core/skill-import`

- feat(skills): Anthropic's Skills API over the skills shelves (S1) (#476) ([de3192e](https://github.com/foldrun-io/foldrun-core/commit/de3192e))

## [66.0.0] — 2026-12-16

### Breaking changes

- `DeployFile` from `@foldrun/core` — its declaration line changed
- `saveWorkspace` from `@foldrun/core` — parameter 4 changed
- `writeWorkspaceFile` from `@foldrun/core` — parameter 4 changed
- `writeLibraryFile` from `@foldrun/core` — parameter 4 changed
- `RevisionView` from `@foldrun/core` — snapshot changed
- `planDeploy` from `@foldrun/core` — parameter 4 changed
- `LibraryFile` from `@foldrun/core` — its declaration line changed
- `RevisionView` from `@foldrun/core/history` — snapshot changed
- `SkillReview` from `@foldrun/core/skill-import` — files changed
- `skillDigest` from `@foldrun/core/skill-import` — parameter 3 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `keptOnDeploy` from `@foldrun/core`
- `listWorkspaceFiles` from `@foldrun/core`
- `RevisionFile` from `@foldrun/core`
- `DeployOptions` from `@foldrun/core`
- `RevisionFile` from `@foldrun/core/history`
- `ScanFile` from `@foldrun/core/scan`

### New in the public API

- `replacementProblem` from `@foldrun/core`
- `trackedOnRestore` from `@foldrun/core`
- `readWorkspaceFileSent` from `@foldrun/core`
- `isSkillAsset` from `@foldrun/core`
- `attachmentSent` from `@foldrun/core`
- `readLibraryFileSent` from `@foldrun/core`
- `revisionFile` from `@foldrun/core`
- `RestoreSnapshot` from `@foldrun/core`
- `restoreSnapshot` from `@foldrun/core`
- `revisionFile` from `@foldrun/core/history`
- `RestoreSnapshot` from `@foldrun/core/history`
- `restoreSnapshot` from `@foldrun/core/history`
- `SKILL_EFFORT_TOKEN` from `@foldrun/core/engine-loop`
- `skillEffort` from `@foldrun/core/engine-loop`
- `fillSkillEffort` from `@foldrun/core/engine-loop`

### fix

- skill attachments as bytes (API 2026-12-18), state/memory skills on deploy, koder ${CLAUDE_EFFORT} (#472) ([a4f558a](https://github.com/foldrun-io/foldrun-core/commit/a4f558a))

## [65.0.1] — 2026-12-16

### fix

- frontmatter follow-ups — linked delegates and hooks, whole model ids, bare colons, unreadable tools, numeric waits, value replacement in the flow editor, field context, bracket pairing, CLI --to and skill exclusions (#473) ([c21f306](https://github.com/foldrun-io/foldrun-core/commit/c21f306))

## [65.0.0] — 2026-12-16

### Breaking changes

- `refreshCatalogSoon` from `@foldrun/core` — parameter 2 changed
- `NetworkLevel` from `@foldrun/core/network` — its declaration changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `Catalog` from `@foldrun/core`
- `readCatalog` from `@foldrun/core`
- `loadCatalog` from `@foldrun/core`
- `yamlScalar` from `@foldrun/core`
- `Vocabulary` from `@foldrun/core`
- `CompletionContext` from `@foldrun/core`
- `yamlScalar` from `@foldrun/core/flow-patterns`

### New in the public API

- `isSafeName` from `@foldrun/core`
- `projectAgentNames` from `@foldrun/core`
- `projectFlowFiles` from `@foldrun/core`
- `gatewayCompletions` from `@foldrun/core`
- `STEP_NAME_PATTERN` from `@foldrun/core`
- `STEP_NAME` from `@foldrun/core`
- `MAX_DELEGATES` from `@foldrun/core`
- `projectVocabulary` from `@foldrun/core`
- `frontmatterJsonSchema` from `@foldrun/core`
- `@foldrun/core/frontmatter-json-schema`
- `schemaKinds` from `@foldrun/core/frontmatter-json-schema`
- `frontmatterJsonSchema` from `@foldrun/core/frontmatter-json-schema`
- `@foldrun/core/project-vocabulary`
- `projectVocabulary` from `@foldrun/core/project-vocabulary`

### feat

- YAML frontmatter the same everywhere — one completion, one vocabulary, a JSON Schema (#470) ([43efe35](https://github.com/foldrun-io/foldrun-core/commit/43efe35))

## [64.1.0] — 2026-12-16

- feat(tools): read the new server-tool names beside the old (anthropic-tools T5) (#468) ([85d4283](https://github.com/foldrun-io/foldrun-core/commit/85d4283))

## [64.0.1] — 2026-12-16

- fix(scan): curl | sh split over lines by a continuation or trailing pipe is still pipe-to-shell ([fc5213f](https://github.com/foldrun-io/foldrun-core/commit/fc5213f))
- fix(oauth-mcp): a remote MCP server cannot point sign-in at http or loopback endpoints ([51f0dfe](https://github.com/foldrun-io/foldrun-core/commit/51f0dfe))

## [64.0.0] — 2026-12-16

### Breaking changes

- `Driver` from `@foldrun/core` — get changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `listWorkspaceDirs` from `@foldrun/core`
- `readRecordBytes` from `@foldrun/core`
- `listWorkspaceDirs` from `@foldrun/core/layout`

### New in the public API

- `readFileIndex` from `@foldrun/core`

- feat(files): text documents kept in OpenAI-shaped messages; storage reads for the gateway (F2) (#463) ([63b08dc](https://github.com/foldrun-io/foldrun-core/commit/63b08dc))

## [63.0.1] — 2026-12-16

- docs(starter): the scaffolded CLAUDE.md names tool_search (#461) ([9c63fe9](https://github.com/foldrun-io/foldrun-core/commit/9c63fe9))

## [63.0.0] — 2026-12-16

### Breaking changes

- `dropRetrySafe` from `@foldrun/core` — parameter 2 changed
- `Driver` from `@foldrun/core` — copy changed
- `registerUpload` from `@foldrun/core` — parameter 5 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `ClassifyContext` from `@foldrun/core/browser-pod`
- `SubagentSpec` from `@foldrun/core/subagents`

### New in the public API

- `STORAGE_UPLOADS_DOC` from `@foldrun/core`
- `uploadTicket` from `@foldrun/core`

- fix(storage): a signed upload is checked against its sha256 before it is stored (#460) ([b58a605](https://github.com/foldrun-io/foldrun-core/commit/b58a605))
- feat(tools): load rarely used tools on demand (FOL-436, anthropic-tools T3) (#458) ([cc30515](https://github.com/foldrun-io/foldrun-core/commit/cc30515))

## [62.0.0] — 2026-12-16

### Breaking changes

- max_output_tokens: is no longer read on agents, flows or flow lines; check warns, and a reply always runs to the model's own limit. (897f550)
- `AgentInfo` from `@foldrun/core` — maxOutputTokens is gone
- `FlowStep` from `@foldrun/core` — maxOutputTokens is gone
- `FlowInfo` from `@foldrun/core` — maxOutputTokens is gone
- `MAX_OUTPUT_TOKENS_CAP` from `@foldrun/core` is gone (it was never deprecated)
- `parseMaxOutputTokens` from `@foldrun/core` is gone (it was never deprecated)
- `StepRecord` from `@foldrun/core` — maxOutputTokens is gone
- `RuleOptionKey` from `@foldrun/core` — its declaration changed
- `RuleOptionKey` from `@foldrun/core/flow-patterns` — its declaration changed
- `ScanOptions` from `@foldrun/core/scan` — outputCeiling is gone

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `parseFlow` from `@foldrun/core`

### New in the public API

- `REMOVED_OUTPUT_FIELD` from `@foldrun/core`

### feat

- remove max_output_tokens; foldrun sends the model's own maximum (#456) ([897f550](https://github.com/foldrun-io/foldrun-core/commit/897f550))

## [61.0.0] — 2026-12-16

### Breaking changes

- `putFile` from `@foldrun/core` — parameter 6 changed

### New in the public API

- `isApiFilesPath` from `@foldrun/core`
- `assertNotApiFiles` from `@foldrun/core`
- `isExpiredApiFile` from `@foldrun/core`
- `expiredApiFiles` from `@foldrun/core`

- feat(storage): the Files API's objects in a project's storage (#454) ([81590cb](https://github.com/foldrun-io/foldrun-core/commit/81590cb))

## [60.0.0] — 2026-12-16

### Breaking changes

- a project hook named like a hook the team turns on in the library now refuses the run and the deploy instead of replacing the team's; rename the project's. (229aed5)

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `askDeployBefore` from `@foldrun/core/platform-hooks`
- `DeployHooksSaid` from `@foldrun/core/deploy-project`
- `resolveHooks` from `@foldrun/core/hooks`

### New in the public API

- `teamHookClashes` from `@foldrun/core/platform-hooks`
- `teamHookShadowed` from `@foldrun/core/hooks`

- fix(hooks)!: a project hook cannot replace a team hook of the same name (#452) ([229aed5](https://github.com/foldrun-io/foldrun-core/commit/229aed5))

## [59.0.0] — 2026-12-16

### Breaking changes

- a skill kept only in a project's .agents/skills/ is no longer read by foldrun run; move it to skills/<name>/. (99e29ea)

- fix(skills)!: a run reads skills from skills/ only (#450) ([99e29ea](https://github.com/foldrun-io/foldrun-core/commit/99e29ea))

## [58.0.0] — 2026-12-16

### Breaking changes

- an agent with skills: [] used to get every skill; it now gets none. (718fa53)
- `applicableSkills` from `@foldrun/core` — parameter 2 changed
- `ApproveLink` from `@foldrun/core` — its declaration changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`
- `RunSummaryStep` from `@foldrun/core`
- `StepLinks` from `@foldrun/core`
- `ApprovalDecision` from `@foldrun/core`
- `approveLinkToken` from `@foldrun/core`
- `approveLinkPath` from `@foldrun/core`

### New in the public API

- `StepGate` from `@foldrun/core`
- `adoptGateAnswers` from `@foldrun/core`
- `isStepGateId` from `@foldrun/core`

- fix(skills): skills: [] gives none; arguments fill as Claude Code does; importer and argument-hint (#448) ([718fa53](https://github.com/foldrun-io/foldrun-core/commit/718fa53))
- feat(approvals): one answer per gate opening (FOL-793) (#447) ([9cbf32f](https://github.com/foldrun-io/foldrun-core/commit/9cbf32f))

## [57.2.1] — 2026-12-15

- fix(health): a provider block that names no model is checked on the latest Haiku (#446) ([805385c](https://github.com/foldrun-io/foldrun-core/commit/805385c))
- feat(completions): model: offers the platform's catalogue only, no fixed Claude names (owner, 16 Dec 2026) (#444) ([36d4219](https://github.com/foldrun-io/foldrun-core/commit/36d4219))

## [57.2.0] — 2026-12-15

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `HookDef` from `@foldrun/core/hooks`

### New in the public API

- `renamedNote` from `@foldrun/core/hooks`

- fix(hooks): a hook.md on an old event name loads as the new event and warns in the run ([b33daaf](https://github.com/foldrun-io/foldrun-core/commit/b33daaf))

## [57.1.0] — 2026-12-15

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `putFile` from `@foldrun/core`
- `registerUpload` from `@foldrun/core`
- `uploadUrl` from `@foldrun/core`

### New in the public API

- `StorageAdmit` from `@foldrun/core`

- fix(storage): putFile's look before the upload judges the quota on one snapshot, and a refusal on a stale delta leaves the decision to the locked check ([8955ac9](https://github.com/foldrun-io/foldrun-core/commit/8955ac9))
- fix(storage): putFile counts what an upload adds by distinct blobs, before admit and under the lock ([573ae31](https://github.com/foldrun-io/foldrun-core/commit/573ae31))
- feat(storage): admit asked again under the store's lock; a host that could not answer leaves a registered object for a retry ([149eee4](https://github.com/foldrun-io/foldrun-core/commit/149eee4))
- feat(storage): an optional admit hook on putFile, registerUpload and uploadUrl ([5fa1c48](https://github.com/foldrun-io/foldrun-core/commit/5fa1c48))

## [57.0.0] — 2026-12-15

### Breaking changes

- `harvestFiles` from `@foldrun/core` — parameter 4 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `FileRecord` from `@foldrun/core`
- `RunInputFile` from `@foldrun/core`

### New in the public API

- `readRecordBytes` from `@foldrun/core`
- `recordSize` from `@foldrun/core`
- `openRecord` from `@foldrun/core`
- `HarvestOptions` from `@foldrun/core`

- feat(storage): a file a run saves holding one of its secrets is marked on its record (FOL-808) ([acde3c8](https://github.com/foldrun-io/foldrun-core/commit/acde3c8))
- fix(ops-log): signin takes only a sixteen-hex keyed reference (Codex) ([2b5581f](https://github.com/foldrun-io/foldrun-core/commit/2b5581f))
- fix(ops-log): a CLI sign-in is a keyed reference and two flags — no code, id or machine name (Codex) ([6f5f770](https://github.com/foldrun-io/foldrun-core/commit/6f5f770))
- feat(ops-log): fields for a CLI sign-in — signin, ref, hostname, signedIn, sameNetwork ([2ec8e5d](https://github.com/foldrun-io/foldrun-core/commit/2ec8e5d))

## [56.0.0] — 2026-12-15

### Breaking changes

- `PlatformHooks` from `@foldrun/core` — its shape changed

### New in the public API

- `PUBLIC_VERSIONS_PREFIX` from `@foldrun/core`
- `holdPublicVersion` from `@foldrun/core`
- `releasePublicVersion` from `@foldrun/core`
- `readPublicVersion` from `@foldrun/core`
- `publicVersionSize` from `@foldrun/core`
- `openPublicVersion` from `@foldrun/core`
- `hasUrlPassword` from `@foldrun/core/scan`

- fix(public): storage/public/ links serve only the version the secret check passed (FOL-782) ([3f091b2](https://github.com/foldrun-io/foldrun-core/commit/3f091b2))

## [55.4.0] — 2026-12-14

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `ZipEntry` from `@foldrun/core`
- `unzip` from `@foldrun/core`
- `ScanOptions` from `@foldrun/core/scan`

### New in the public API

- `@foldrun/core/skill-import`
- `SkillFile` from `@foldrun/core/skill-import`
- `SkillSource` from `@foldrun/core/skill-import`
- `SkillSourceKind` from `@foldrun/core/skill-import`
- `SkillTarget` from `@foldrun/core/skill-import`
- `SkillFindingLevel` from `@foldrun/core/skill-import`
- `SkillFinding` from `@foldrun/core/skill-import`
- `SkillConversion` from `@foldrun/core/skill-import`
- `SkillReviewOptions` from `@foldrun/core/skill-import`
- `SkillReview` from `@foldrun/core/skill-import`
- `SkillImportWhere` from `@foldrun/core/skill-import`
- `SkillImportPlan` from `@foldrun/core/skill-import`
- `SkillImportResult` from `@foldrun/core/skill-import`
- `SkillImportRecord` from `@foldrun/core/skill-import`
- `SKILL_IMPORT_RECORD` from `@foldrun/core/skill-import`
- `SKILL_IMPORT_LIMITS` from `@foldrun/core/skill-import`
- `readSkillArchive` from `@foldrun/core/skill-import`
- `readSkillFolder` from `@foldrun/core/skill-import`
- `SKILL_IMPORT_BLOCKING` from `@foldrun/core/skill-import`
- `normalizeSkillName` from `@foldrun/core/skill-import`
- `reviewSkill` from `@foldrun/core/skill-import`
- `skillDigest` from `@foldrun/core/skill-import`
- `planSkillImport` from `@foldrun/core/skill-import`
- `applySkillImport` from `@foldrun/core/skill-import`

- fix(skills): import — Codex round 21 ([941f67b](https://github.com/foldrun-io/foldrun-core/commit/941f67b))
- fix(skills): import — Codex round 20 ([79d10b6](https://github.com/foldrun-io/foldrun-core/commit/79d10b6))
- fix(skills): import — Codex round 19 ([273b92e](https://github.com/foldrun-io/foldrun-core/commit/273b92e))
- fix(skills): import — Codex round 18 ([02acd70](https://github.com/foldrun-io/foldrun-core/commit/02acd70))
- fix(skills): import — Codex round 17 ([1028eb6](https://github.com/foldrun-io/foldrun-core/commit/1028eb6))
- fix(skills): import — Codex round 16 ([aa88614](https://github.com/foldrun-io/foldrun-core/commit/aa88614))
- fix(skills): import — Codex round 15 ([ffe23f6](https://github.com/foldrun-io/foldrun-core/commit/ffe23f6))
- fix(skills): import — Codex round 14 ([c278ae0](https://github.com/foldrun-io/foldrun-core/commit/c278ae0))
- fix(skills): import — Codex round 13 ([c15f17a](https://github.com/foldrun-io/foldrun-core/commit/c15f17a))
- fix(skills): import — Codex round 12 ([2bdab77](https://github.com/foldrun-io/foldrun-core/commit/2bdab77))
- fix(skills): import — Codex round 11 ([19a1e82](https://github.com/foldrun-io/foldrun-core/commit/19a1e82))
- fix(skills): import — Codex round 10 ([0e47623](https://github.com/foldrun-io/foldrun-core/commit/0e47623))
- fix(skills): import — Codex round 9 ([a9d2ab1](https://github.com/foldrun-io/foldrun-core/commit/a9d2ab1))
- fix(skills): import — Codex round 8 ([b7be0ec](https://github.com/foldrun-io/foldrun-core/commit/b7be0ec))
- fix(skills): import — Codex round 7 ([ac19412](https://github.com/foldrun-io/foldrun-core/commit/ac19412))
- fix(skills): import — Codex round 6 ([f6a3c20](https://github.com/foldrun-io/foldrun-core/commit/f6a3c20))
- fix(skills): import — Codex round 5 ([13d028a](https://github.com/foldrun-io/foldrun-core/commit/13d028a))
- fix(skills): import — Codex round 4 ([069898a](https://github.com/foldrun-io/foldrun-core/commit/069898a))
- fix(skills): import — Codex round 3 ([1c1723e](https://github.com/foldrun-io/foldrun-core/commit/1c1723e))
- fix(skills): import — Codex round 2 ([ccf09dd](https://github.com/foldrun-io/foldrun-core/commit/ccf09dd))
- fix(skills): import — Codex round 1 ([c366b2a](https://github.com/foldrun-io/foldrun-core/commit/c366b2a))
- feat(skills): import a skill — unpack, security review, convert, plan (core) ([e1d93ee](https://github.com/foldrun-io/foldrun-core/commit/e1d93ee))

## [55.3.0] — 2026-12-14

### New in the public API

- `SKILL_FIELDS_KODER_ONLY` from `@foldrun/core/skill-fields`
- `splitSkillArgs` from `@foldrun/core/skill-fields`
- `skillList` from `@foldrun/core/skill-fields`
- `skillArgNames` from `@foldrun/core/skill-fields`
- `SkillExpandContext` from `@foldrun/core/skill-fields`
- `expandSkillBody` from `@foldrun/core/skill-fields`
- `SkillToolLimit` from `@foldrun/core/skill-fields`
- `skillToolLimit` from `@foldrun/core/skill-fields`
- `skillToolRefusal` from `@foldrun/core/skill-fields`

- fix(skills): MCP names that may be a server are refused as both, recovery adds tokens one at a time (Codex) ([67038da](https://github.com/foldrun-io/foldrun-core/commit/67038da))
- fix(skills): a rule is a pattern only when it closes, in a list or a string; a rule caught in an unclosed one keeps its tool (Codex) ([1def917](https://github.com/foldrun-io/foldrun-core/commit/1def917))
- fix(skills): an unclosed rule is never read as a pattern, argument slots kept for odd entries, at most 50 patterns per tool (Codex) ([63ffc17](https://github.com/foldrun-io/foldrun-core/commit/63ffc17))
- fix(skills): an unclosed rule turns its tool off and keeps the rest, PowerShell slashes alike, argument names keep their places, size checked first (Codex) ([d707d4a](https://github.com/foldrun-io/foldrun-core/commit/d707d4a))
- fix(skills): backticks literal in single quotes, PowerShell decided once per rule, a missing named argument keeps the input (Codex) ([42ad60e](https://github.com/foldrun-io/foldrun-core/commit/42ad60e))
- fix(skills): a limit's words found in order with flags or redirections between, aliases from any spelling, PowerShell backtick escapes (Codex) ([4defc4e](https://github.com/foldrun-io/foldrun-core/commit/4defc4e))
- fix(skills): backslashes literal in PowerShell and single quotes, shell word separators only, the limit's promise is the literal command text (Codex) ([93411b3](https://github.com/foldrun-io/foldrun-core/commit/93411b3))
- fix(skills): patterns and commands read alike (PowerShell paths), quoted parentheses inside a rule (Codex) ([af84d8d](https://github.com/foldrun-io/foldrun-core/commit/af84d8d))
- fix(skills): PowerShell qualified names and continuations, bounded limit checks, escapes by placeholder name (Codex) ([fdd5399](https://github.com/foldrun-io/foldrun-core/commit/fdd5399))
- fix(skills): continuations in limits, a missing $N keeps the input, linear body trim, backslash parity (Codex) ([eab4d3d](https://github.com/foldrun-io/foldrun-core/commit/eab4d3d))
- fix(skills): a path before the command, patterns over lines, linear trim, line continuations (Codex) ([ef79a9a](https://github.com/foldrun-io/foldrun-core/commit/ef79a9a))
- fix(skills): in-word wildcards, single MCP tools exact, escaped last space kept, editor hints match check (Codex) ([7ef3c0b](https://github.com/foldrun-io/foldrun-core/commit/7ef3c0b))
- fix(skills): limits read past quotes, PowerShell without case, a whole MCP server, the ask tool's runtime name; arguments split as typed (Codex) ([842b707](https://github.com/foldrun-io/foldrun-core/commit/842b707))
- fix(skills): deny patterns read the whole line conservatively and in linear time, a pattern on a non-command tool turns it off, aliases keep the written name, backslashes kept in double quotes (Codex) ([0750954](https://github.com/foldrun-io/foldrun-core/commit/0750954))
- feat(skills): skill arguments filled as Claude Code fills them, disallowed-tools read as a turn's limit; check says koder uses them and allowed-tools never pre-approves ([4e72e22](https://github.com/foldrun-io/foldrun-core/commit/4e72e22))

## [55.2.0] — 2026-12-14

### New in the public API

- `readSkillFront` from `@foldrun/core/skill-fields`
- `readCodexSkillDir` from `@foldrun/core/skill-fields`

- feat(skills): readSkillFront says when a header failed; readCodexSkillDir, one safe sidecar read for runner and koder (FOL-799, Codex) ([3137222](https://github.com/foldrun-io/foldrun-core/commit/3137222))
- fix(skills): readSkillFront closes as gray-matter does, always a map (FOL-799, Codex) ([68f308b](https://github.com/foldrun-io/foldrun-core/commit/68f308b))
- feat(skills): readSkillFront — a SKILL.md header as the runner reads it, for koder (FOL-799) ([1e5bbc5](https://github.com/foldrun-io/foldrun-core/commit/1e5bbc5))

## [55.1.0] — 2026-12-14

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `DiscoveredSkill` from `@foldrun/core`

### New in the public API

- `@foldrun/core/skill-fields`
- `SkillInvoke` from `@foldrun/core/skill-fields`
- `skillFlag` from `@foldrun/core/skill-fields`
- `CodexSkillMeta` from `@foldrun/core/skill-fields`
- `CODEX_SKILL_YAML_MAX` from `@foldrun/core/skill-fields`
- `codexSkillYamlProblem` from `@foldrun/core/skill-fields`
- `readCodexSkillYaml` from `@foldrun/core/skill-fields`
- `skillInvoke` from `@foldrun/core/skill-fields`
- `skillFlagProblem` from `@foldrun/core/skill-fields`
- `modelMayStart` from `@foldrun/core/skill-fields`
- `personMayStart` from `@foldrun/core/skill-fields`
- `skillChooseText` from `@foldrun/core/skill-fields`
- `SKILL_FIELDS_ELSEWHERE` from `@foldrun/core/skill-fields`
- `skillPortability` from `@foldrun/core/skill-fields`

- fix(skills): skill roots matched exactly (FOL-799, Codex round 9) ([cb579f7](https://github.com/foldrun-io/foldrun-core/commit/cb579f7))
- fix(skills): sidecar unreadable only on NUL bytes, flat skills/SKILL.md counted as loaded (FOL-799, Codex round 8) ([72c912f](https://github.com/foldrun-io/foldrun-core/commit/72c912f))
- fix(skills): sidecar binary check by content, empty policy value reported, doc-example skills not judged (FOL-799, Codex round 7) ([889d15f](https://github.com/foldrun-io/foldrun-core/commit/889d15f))
- fix(skills): byte cap, no echoed values, sidecars only in runtime skill roots, non-UTF-8 sidecar reported, one parse (FOL-799, Codex rounds 5-6) ([b04ac11](https://github.com/foldrun-io/foldrun-core/commit/b04ac11))
- fix(skills): sidecar check safe on odd values, size cap, own ignores, real skills only (FOL-799, Codex round 4) ([f14a518](https://github.com/foldrun-io/foldrun-core/commit/f14a518))
- fix(skills): sidecar read as a capped plain file, unreadable policy reported, recovered skills checked, flat roots exact (FOL-799, Codex round 3) ([3273678](https://github.com/foldrun-io/foldrun-core/commit/3273678))
- fix(skills): read openai.yaml as YAML, flat skills only in skill roots, sidecars by path index (FOL-799, Codex round 2) ([fe2dae2](https://github.com/foldrun-io/foldrun-core/commit/fe2dae2))
- fix(skills): Codex review — openai.yaml marker, unreadable sidecar, policy in check, flat skills, flag typos (FOL-799) ([8666b1d](https://github.com/foldrun-io/foldrun-core/commit/8666b1d))
- feat(check): skill/portability rule for Claude Code skill fields (FOL-799) ([66912c0](https://github.com/foldrun-io/foldrun-core/commit/66912c0))
- feat(skills): honour Claude Code and Codex skill fields (FOL-799) ([9e565e0](https://github.com/foldrun-io/foldrun-core/commit/9e565e0))

## [55.0.0] — 2026-12-14

### Breaking changes

- a run.before hook is now asked for chained, storage and (324f760)
- `PlatformHooks` from `@foldrun/core` — its shape changed
- `StartDoor` from `@foldrun/core/start-hooks` — its declaration changed

### New in the public API

- `enqueueAutoStart` from `@foldrun/core`
- `AutoStart` from `@foldrun/core/start-hooks`
- `startRefusal` from `@foldrun/core/start-hooks`
- `startHooksBusy` from `@foldrun/core/start-hooks`
- `checkStartHere` from `@foldrun/core/start-hooks`
- `isUnreadableHooks` from `@foldrun/core/start-hooks`

- fix(hooks): Codex on FOL-796 — unreadable hooks known across bundles, a replaced queue does not inherit asksStartHooks, a busy eval case is asked again ([90aa2b2](https://github.com/foldrun-io/foldrun-core/commit/90aa2b2))
- fix(hooks): a queue that does not ask start hooks is never handed an unchecked start (FOL-796) ([79d3947](https://github.com/foldrun-io/foldrun-core/commit/79d3947))
- feat(hooks)!: a start hook is asked for chained, storage and eval runs too (FOL-796) ([324f760](https://github.com/foldrun-io/foldrun-core/commit/324f760))

## [54.0.0] — 2026-12-13

### Breaking changes

- `PatternOptions` from `@foldrun/core` — its declaration changed
- `PatternEdit` from `@foldrun/core` — its declaration changed
- `PatternOptions` from `@foldrun/core/flow-patterns` — its declaration changed
- `PatternEdit` from `@foldrun/core/flow-patterns` — its declaration changed
- `resolveRunHooks` from `@foldrun/core/start-hooks` — parameter 1 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `AgentInfo` from `@foldrun/core`
- `ApprovalDecision` from `@foldrun/core`
- `DeployResult` from `@foldrun/core`
- `DeployOptions` from `@foldrun/core`

### New in the public API

- `STEP_RE` from `@foldrun/core`
- `MARKDOWN_BLOCK_RE` from `@foldrun/core`
- `RULE_OPTION_KEYS` from `@foldrun/core`
- `RuleOptionKey` from `@foldrun/core`
- `setStepOptional` from `@foldrun/core`
- `RULE_OPTION_KEYS` from `@foldrun/core/flow-patterns`
- `RuleOptionKey` from `@foldrun/core/flow-patterns`
- `setStepOptional` from `@foldrun/core/flow-patterns`
- `@foldrun/core/platform-hooks`
- `PlatformHookEvent` from `@foldrun/core/platform-hooks`
- `PLATFORM_LIMITS` from `@foldrun/core/platform-hooks`
- `PlatformHookResult` from `@foldrun/core/platform-hooks`
- `PlatformVerdict` from `@foldrun/core/platform-hooks`
- `readGateAnswer` from `@foldrun/core/platform-hooks`
- `runPlatformHooks` from `@foldrun/core/platform-hooks`
- `platformHooksFor` from `@foldrun/core/platform-hooks`
- `platformHookEvent` from `@foldrun/core/platform-hooks`
- `hookText` from `@foldrun/core/platform-hooks`
- `noteOnRun` from `@foldrun/core/platform-hooks`
- `ApprovalHookInput` from `@foldrun/core/platform-hooks`
- `approvalInput` from `@foldrun/core/platform-hooks`
- `askApprovalBefore` from `@foldrun/core/platform-hooks`
- `askApprovalAfter` from `@foldrun/core/platform-hooks`
- `NotifyHookInput` from `@foldrun/core/platform-hooks`
- `askNotifyBefore` from `@foldrun/core/platform-hooks`
- `DeployHookInput` from `@foldrun/core/platform-hooks`
- `deployInput` from `@foldrun/core/platform-hooks`
- `askDeployBefore` from `@foldrun/core/platform-hooks`
- `askDeployAfter` from `@foldrun/core/platform-hooks`
- `LeaseHookContext` from `@foldrun/core/platform-hooks`
- `LeaseHooks` from `@foldrun/core/platform-hooks`
- `SecretHookInput` from `@foldrun/core/platform-hooks`
- `NetworkHookInput` from `@foldrun/core/platform-hooks`
- `leaseHooksFor` from `@foldrun/core/platform-hooks`
- `isPlatformEvent` from `@foldrun/core/platform-hooks`
- `@foldrun/core/deploy-project`
- `DeployHooksSaid` from `@foldrun/core/deploy-project`
- `deployHookLine` from `@foldrun/core/deploy-project`
- `deployRefusalMessage` from `@foldrun/core/deploy-project`
- `askBeforeDeploy` from `@foldrun/core/deploy-project`
- …and 4 more

- fix(model-names, store): provider/model only for a provider the runner routes; no [1m] on a pin; declaredModel from scalars only ([973a7e2](https://github.com/foldrun-io/foldrun-core/commit/973a7e2))
- feat(store): listAgents says the model an agent's file names (declaredModel) ([3cb770a](https://github.com/foldrun-io/foldrun-core/commit/3cb770a))
- fix(model-names): modelWordProblem reads names with the router's grammar; quotes what it refuses ([5018703](https://github.com/foldrun-io/foldrun-core/commit/5018703))
- feat(model-names): modelWordProblem — the one check for an agent's model: name ([1082a28](https://github.com/foldrun-io/foldrun-core/commit/1082a28))
- fix(hooks): hooks that cannot be read are named as such, not as a hook called "hooks" ([a2b7d3d](https://github.com/foldrun-io/foldrun-core/commit/a2b7d3d))
- fix(hooks): Codex r2 on the platform hooks — guarded agents walled and secrets never in the sandbox, account deploy hooks kept, no replan, links outside hook content, questions' flow ([6a4dcdf](https://github.com/foldrun-io/foldrun-core/commit/6a4dcdf))
- fix(hooks): Codex on the platform hooks — every gate asked, stamped write, no signed links, guarded leases, deploys ([ebcee09](https://github.com/foldrun-io/foldrun-core/commit/ebcee09))
- feat(hooks): the platform's hook events — approval.before/after, secret.before, network.before, notify.before, deploy.before/after ([52c2ac0](https://github.com/foldrun-io/foldrun-core/commit/52c2ac0))
- feat(flow-patterns): write every agent-line option, optional and instruction edits ([c598359](https://github.com/foldrun-io/foldrun-core/commit/c598359))

## [53.1.0] — 2026-12-13

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `HookAnswer` from `@foldrun/core/hooks`

### New in the public API

- `runHooksFor` from `@foldrun/core`
- `runHookEvent` from `@foldrun/core`
- `resolveRunHooks` from `@foldrun/core/start-hooks`
- `RunAfterInput` from `@foldrun/core/start-hooks`
- `FailureInput` from `@foldrun/core/start-hooks`
- `RunHookResult` from `@foldrun/core/start-hooks`
- `readWatchAnswer` from `@foldrun/core/start-hooks`
- `readFailureAnswer` from `@foldrun/core/start-hooks`
- `runRunHooks` from `@foldrun/core/start-hooks`
- `runTarget` from `@foldrun/core/start-hooks`
- `RUN_HOOK_EVENTS` from `@foldrun/core/hooks`
- `isEngineHook` from `@foldrun/core/hooks`
- `isRunHook` from `@foldrun/core/hooks`

- fix(hooks): Codex — model.before at every request (a paused turn, a message sent meanwhile), memory.before and subagent.before asked again about a tool.before rewrite, memory writes classified by the file they change, tool results kept when a model call is refused, failure.before only before a new rescue, no model.after for a command, final output tokens, run.after without skipped agents, memory hooks budgeted per file (20 at most) ([5ad161c](https://github.com/foldrun-io/foldrun-core/commit/5ad161c))
- feat(hooks): run.after, model.before/after, subagent.before/after, memory.before, compaction.before, failure.before ([cf09a37](https://github.com/foldrun-io/foldrun-core/commit/cf09a37))

## [53.0.0] — 2026-12-13

### Breaking changes

- KINDS.tools.file() and every tool starter return (19bf48e)

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `LibraryEntry` from `@foldrun/core`

### Deprecated

Still here and still working; to be removed in a later major. Move off them now.

- `Transport` from `@foldrun/core/kinds`
- `readTransport` from `@foldrun/core/kinds`

### New in the public API

- `parseMcpDef` from `@foldrun/core`
- `ToolSortName` from `@foldrun/core`
- `ToolProtocol` from `@foldrun/core`
- `ToolLanguage` from `@foldrun/core`
- `ToolSort` from `@foldrun/core`
- `INTERPRETER_BY_EXT` from `@foldrun/core`
- `toolLanguage` from `@foldrun/core`
- `declaredTransport` from `@foldrun/core`
- `toolSort` from `@foldrun/core`
- `toolSortLabel` from `@foldrun/core`
- `transportFieldProblem` from `@foldrun/core`
- `@foldrun/core/tool-sort`
- `ToolSortName` from `@foldrun/core/tool-sort`
- `ToolProtocol` from `@foldrun/core/tool-sort`
- `ToolLanguage` from `@foldrun/core/tool-sort`
- `ToolSort` from `@foldrun/core/tool-sort`
- `INTERPRETER_BY_EXT` from `@foldrun/core/tool-sort`
- `toolLanguage` from `@foldrun/core/tool-sort`
- `declaredTransport` from `@foldrun/core/tool-sort`
- `toolSort` from `@foldrun/core/tool-sort`
- `toolSortLabel` from `@foldrun/core/tool-sort`
- `transportFieldProblem` from `@foldrun/core/tool-sort`

- fix(tools): a url: beside run: stays an MCP server, as the runner reads it ([ccbe011](https://github.com/foldrun-io/foldrun-core/commit/ccbe011))
- fix(tools): Codex on tools-one-shape — null mcpServers, openapi without base, flat-file advice, library body, own keys ([21aa5d4](https://github.com/foldrun-io/foldrun-core/commit/21aa5d4))

### tools

- one shape — what a tool is follows from its fields; every tool a folder ([19bf48e](https://github.com/foldrun-io/foldrun-core/commit/19bf48e))

## [52.0.0] — 2026-12-13

### Breaking changes

- hook.md `on:` values tool.call, tool.result, step.start, (fe90729)
- `runInEngine` from `@foldrun/core/door` — its parameters could not be read

### New in the public API

- `RENAMED_EVENTS` from `@foldrun/core/hooks`

- feat(hooks)!: hook events are <thing>.before / <thing>.after; no "step" in what users read (#415) ([fe90729](https://github.com/foldrun-io/foldrun-core/commit/fe90729))

## [51.2.0] — 2026-12-12

- feat(hooks): an approval post says how long the call will wait, so the platform can expire a late decision (FOL-796) ([898879a](https://github.com/foldrun-io/foldrun-core/commit/898879a))

## [51.1.0] — 2026-12-12

### New in the public API

- `AskingHook` from `@foldrun/core`
- `askingStepHooks` from `@foldrun/core`

- feat(hooks): askingStepHooks — where a hook may ask for approval (FOL-792) (#409) ([94d405e](https://github.com/foldrun-io/foldrun-core/commit/94d405e))

## [51.0.0] — 2026-12-12

### Breaking changes

- `PlatformHooks` from `@foldrun/core` — its shape changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `SecretLimit` from `@foldrun/core`
- `OAuth2Config` from `@foldrun/core`
- `materializeSecrets` from `@foldrun/core`

### New in the public API

- `vaultReadable` from `@foldrun/core`
- `secretWithSites` from `@foldrun/core`
- `rotatedOAuth2Value` from `@foldrun/core`
- `credentialIdentity` from `@foldrun/core`
- `pathState` from `@foldrun/core/hooks`

- feat(delivery): a held delivery carries the door checks it passed (#410) ([f91599a](https://github.com/foldrun-io/foldrun-core/commit/f91599a))

## [50.0.0] — 2026-12-11

### Breaking changes

- `HookAnswer` from `@foldrun/core/hooks` — decision changed
- `ToolCallVerdict` from `@foldrun/core/hooks` — decision changed
- `HookRecord` from `@foldrun/core/hooks` — did changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepQuestion` from `@foldrun/core`
- `HookDef` from `@foldrun/core/hooks`
- `parseAnswer` from `@foldrun/core/hooks`

### New in the public API

- `assertMayDecideApproval` from `@foldrun/core`
- `HOOK_CAN` from `@foldrun/core/hooks`
- `HookCan` from `@foldrun/core/hooks`
- `ASK_REASON_MAX` from `@foldrun/core/hooks`
- `hookMayAsk` from `@foldrun/core/hooks`

- feat(hooks): a tool.call hook may ask a person to approve one call (FOL-167) ([1abb190](https://github.com/foldrun-io/foldrun-core/commit/1abb190))

## [49.1.0] — 2026-12-11

- test(frontmatter): the guard reads key lists walked as front[k] (FOL-791 Codex r10) ([2ba9717](https://github.com/foldrun-io/foldrun-core/commit/2ba9717))
- test(frontmatter): the guard reads listWorkspaces' AGENTS.md fields (FOL-791 Codex r9) ([29706fb](https://github.com/foldrun-io/foldrun-core/commit/29706fb))
- fix(completions): AGENTS.md fields only where the schema says AGENTS.md (flows/AGENTS.md is a flow); the guard counts accountKeys reads (FOL-791 Codex r8) ([1735387](https://github.com/foldrun-io/foldrun-core/commit/1735387))
- fix(completions): the schema's path decides a file's kind before its name (library/flows/agent.md is a flow); the guard covers readAgentsMdKeys and the picked locale fields (FOL-791 Codex r7) ([6cd847c](https://github.com/foldrun-io/foldrun-core/commit/6cd847c))
- test(frontmatter): the guard reads AGENTS.md through workspaceFrontmatter too, and variables holding either reader (FOL-791 Codex r6) ([1483a39](https://github.com/foldrun-io/foldrun-core/commit/1483a39))
- fix(completions): library copies are read as their kind (step options in library/flows); the guard counts workspaceFront reads (FOL-791 Codex r5) ([9b00179](https://github.com/foldrun-io/foldrun-core/commit/9b00179))
- fix(frontmatter): inputs:/preview: are comma-separated text; the guard reads AGENTS.md straight from readAgentsMd too (FOL-791 Codex r4) ([2dc107c](https://github.com/foldrun-io/foldrun-core/commit/2dc107c))
- fix(frontmatter): delegate: help says the agent picks follow-ups; the guard checks deploy's reads against both schemas and listAgents' against the agent's (FOL-791 Codex r3) ([c8c97cd](https://github.com/foldrun-io/foldrun-core/commit/c8c97cd))
- fix(frontmatter): step timeout takes a duration; a bullet is not a step option; the guard checks agent and AGENTS.md reads each against its own schema, agentFront included (FOL-791 Codex r2) ([4386848](https://github.com/foldrun-io/foldrun-core/commit/4386848))
- fix(frontmatter): case:/loop:/until: help says what the runner does; only a real hook path is a hook; the field guard checks agent fields only (FOL-791 Codex r1) ([af51b73](https://github.com/foldrun-io/foldrun-core/commit/af51b73))
- feat(frontmatter): step options join the one schema; the editor offers all of them, and hook.md fields (FOL-791) ([a8b30b7](https://github.com/foldrun-io/foldrun-core/commit/a8b30b7))

## [49.0.0] — 2026-12-11

### Breaking changes

- `PlatformHooks` from `@foldrun/core` — its shape changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `FlowInfo` from `@foldrun/core`

### New in the public API

- `EngineResult` from `@foldrun/core/door`
- `runInEngine` from `@foldrun/core/door`
- `@foldrun/core/start-hooks`
- `StartDoor` from `@foldrun/core/start-hooks`
- `START_DOORS` from `@foldrun/core/start-hooks`
- `StartCaller` from `@foldrun/core/start-hooks`
- `StartInput` from `@foldrun/core/start-hooks`
- `StartAnswer` from `@foldrun/core/start-hooks`
- `START_LIMITS` from `@foldrun/core/start-hooks`
- `startTask` from `@foldrun/core/start-hooks`
- `readStartAnswer` from `@foldrun/core/start-hooks`
- `runStartHooks` from `@foldrun/core/start-hooks`
- `resolveStartHooks` from `@foldrun/core/start-hooks`
- `UnreadableHooks` from `@foldrun/core/start-hooks`
- `agentHooks` from `@foldrun/core/start-hooks`
- `flowStartHooks` from `@foldrun/core/start-hooks`
- `STEP_HOOK_EVENTS` from `@foldrun/core/hooks`

- fix(start-hooks): linked names in inherited hooks:, reuse reads names as the runner does ([763b440](https://github.com/foldrun-io/foldrun-core/commit/763b440))
- fix(start-hooks): a malformed hooks: refuses, unreadable hook code is a problem, the engine stops at the deadline, start hooks do not stop reuse: ([7d49d4c](https://github.com/foldrun-io/foldrun-core/commit/7d49d4c))
- fix(start-hooks): unknown hooks refuse (unparsable flow, unreadable file, bad agent name), the wait held to the deadline, scanner precedence ([75a8219](https://github.com/foldrun-io/foldrun-core/commit/75a8219))
- fix(start-hooks): fail closed on an unreadable AGENTS.md, one deadline, the account's share, a start hook gates no tools ([8f23dcc](https://github.com/foldrun-io/foldrun-core/commit/8f23dcc))
- feat(hooks): on: start — a hook asked before any new run, at every door ([786b868](https://github.com/foldrun-io/foldrun-core/commit/786b868))

### test

- runtime-cache gives the failing-python probe time to answer under load ([3636061](https://github.com/foldrun-io/foldrun-core/commit/3636061))
- feed send test no longer races the reply; admitTrigger takes startHooks ([8ef3332](https://github.com/foldrun-io/foldrun-core/commit/8ef3332))

## [48.2.1] — 2026-12-11

- docs(doors): In and Out in the dashboard, a section on the generated page (#402) ([63731b4](https://github.com/foldrun-io/foldrun-core/commit/63731b4))
- fix(runner): jq in the runner image (FOL-785) ([95c07ba](https://github.com/foldrun-io/foldrun-core/commit/95c07ba))

## [48.2.0] — 2026-12-10

- fix(converse): Codex round 2 — an unreadable event is an error; a large frame is joined once ([f753df8](https://github.com/foldrun-io/foldrun-core/commit/f753df8))
- fix(converse): Codex round 1 — cut and malformed replies are errors; tool history keeps its tools; a lone PDF gets a text; request-level caching; every stop sequence ([bceb26b](https://github.com/foldrun-io/foldrun-core/commit/bceb26b))
- feat(supply): Amazon Bedrock as a supply provider, spoken through foldrun's door in Converse (WIP) ([998aa71](https://github.com/foldrun-io/foldrun-core/commit/998aa71))

## [48.1.1] — 2026-12-09

- test(fetch): redirect schemes, unparseable Location, a chain turning inward, noRedirects ([d87f741](https://github.com/foldrun-io/foldrun-core/commit/d87f741))
- test(core): hostile tar and zip archives, one case each ([dc7e741](https://github.com/foldrun-io/foldrun-core/commit/dc7e741))

## [48.1.0] — 2026-12-09

- perf(mirror): a folder made while a lane decided is marked seen before deferring (Codex r11) ([1f7854a](https://github.com/foldrun-io/foldrun-core/commit/1f7854a))
- perf(mirror): scan reads at most the listed size and streams a grown file (same digest as main); a newly reachable large file defers; small files skip the preflight checks (Codex r10) ([bf14d4a](https://github.com/foldrun-io/foldrun-core/commit/bf14d4a))
- perf(mirror): the scan hashes as on main (a grown file must not consume a reconcile mark); a lane rechecks size before each download (Codex r9) ([869c8fc](https://github.com/foldrun-io/foldrun-core/commit/869c8fc))
- perf(mirror): an existing folder is marked seen at once; files under a link do not defer (Codex r8) ([9823dba](https://github.com/foldrun-io/foldrun-core/commit/9823dba))
- perf(mirror): a deferred fresh copy leaves no heads-seen marker; a file grown during the scan is left for the next pass; verify buffer sized to the file (Codex r7) ([782e683](https://github.com/foldrun-io/foldrun-core/commit/782e683))
- perf(mirror): local reads stop at the size listed or opened; a file grown since is streamed or read as changed (Codex r6) ([d678070](https://github.com/foldrun-io/foldrun-core/commit/d678070))
- perf(mirror): a deferred workspace makes no folder; local files hashed in 1 MiB pieces (Codex r5) ([4650e5e](https://github.com/foldrun-io/foldrun-core/commit/4650e5e))
- perf(mirror): defer only files this pass would really move; one lane defers nothing; overlap checked both ways (Codex r4) ([9104639](https://github.com/foldrun-io/foldrun-core/commit/9104639))
- perf(mirror): no gate; a workspace with a file past 8 MiB to move syncs after the lanes, alone (Codex r3) ([174950f](https://github.com/foldrun-io/foldrun-core/commit/174950f))
- perf(mirror): only a full pass enters the download gate; small downloads capped at the lanes (Codex) ([aa40280](https://github.com/foldrun-io/foldrun-core/commit/aa40280))
- perf(mirror): files past 8 MiB download alone; small ones share the lanes (Codex) ([9970510](https://github.com/foldrun-io/foldrun-core/commit/9970510))
- perf(mirror): lanes only (4 by default), no shared byte gate ([694cec2](https://github.com/foldrun-io/foldrun-core/commit/694cec2))
- perf(mirror): the byte budget admits in arrival order and covers manifest loads; the test counts bodies to EOF (Codex) ([1915709](https://github.com/foldrun-io/foldrun-core/commit/1915709))
- perf(mirror): the sync lanes share a byte budget (64 MiB); a file past it downloads alone (Codex) ([b6fc683](https://github.com/foldrun-io/foldrun-core/commit/b6fc683))
- perf(mirror): a full sync copies accounts side by side (8 lanes), each account's workspaces in turn ([eed83c0](https://github.com/foldrun-io/foldrun-core/commit/eed83c0))

## [48.0.0] — 2026-12-09

### Breaking changes

- `runCost` from `@foldrun/core` — parameter 1 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`

### New in the public API

- `PlacementKind` from `@foldrun/core`

- placementWait cleared at the first line of output from the sandbox (Codex r7) ([4cece66](https://github.com/foldrun-io/foldrun-core/commit/4cece66))
- placementWait cleared as the executor returns and saved before the attempt's clean-up awaits (Codex r5) ([dec22d6](https://github.com/foldrun-io/foldrun-core/commit/dec22d6))
- placementWait dropped on every run write once its step can no longer be waiting (Codex r3) ([127d472](https://github.com/foldrun-io/foldrun-core/commit/127d472))
- placementWait cleared when reconcile closes an abandoned run and when a run is refused for unknown needs (Codex r2) ([b1fe4c3](https://github.com/foldrun-io/foldrun-core/commit/b1fe4c3))
- A sandbox waiting for a machine says so on the step (placementWait) ([d1d1d7b](https://github.com/foldrun-io/foldrun-core/commit/d1d1d7b))
- runCost takes any run with steps' costUsd (a run summary too) ([58ddc5c](https://github.com/foldrun-io/foldrun-core/commit/58ddc5c))

### placementWait

- a go that does not re-attach drops an inherited wait (Codex r6) ([b0eb716](https://github.com/foldrun-io/foldrun-core/commit/b0eb716))
- none on an ended run, none once back at the room gate (Codex r4) ([3b63760](https://github.com/foldrun-io/foldrun-core/commit/3b63760))
- kept on a re-attach to the same sandbox, dropped with a sandbox recovery throws away (Codex r1) ([563fab9](https://github.com/foldrun-io/foldrun-core/commit/563fab9))

### Runs

- no failed alert or webhook for a run a person stopped ([92ffabd](https://github.com/foldrun-io/foldrun-core/commit/92ffabd))

### Snapshots

- a pax key is UTF-8, as an extended attribute's name may be (Codex, round 3) ([4422004](https://github.com/foldrun-io/foldrun-core/commit/4422004))
- names read whole and as written (Codex, round 2) ([15e3e8e](https://github.com/foldrun-io/foldrun-core/commit/15e3e8e))
- narrow the extended headers (Codex): only path is used ([082ae44](https://github.com/foldrun-io/foldrun-core/commit/082ae44))
- read the GNU and pax tar formats, and a leading ./ ([12e544b](https://github.com/foldrun-io/foldrun-core/commit/12e544b))

## [47.6.2] — 2026-12-08

- fix(pack): the runner tarball keeps LICENSE; the runner tag follows the pack's files list (FOL-762 follow-up) ([aaa0675](https://github.com/foldrun-io/foldrun-core/commit/aaa0675))

## [47.6.1] — 2026-12-08

- fix(run-container): pack the installed core with the OS tar, not npm (FOL-762) ([2b8e3d0](https://github.com/foldrun-io/foldrun-core/commit/2b8e3d0))

## [47.6.0] — 2026-12-08

- feat(mail): a brand's own mail account sends the install's mail, capped as the platform's (FOL-539) (#383) ([bfc2f63](https://github.com/foldrun-io/foldrun-core/commit/bfc2f63))

## [47.5.2] — 2026-12-07

- fix(runner): a run's model error says what the door said, never the program the step runs its model in (FOL-769) ([baa9e0f](https://github.com/foldrun-io/foldrun-core/commit/baa9e0f))

## [47.5.1] — 2026-12-07

- build(deps): Bump @anthropic-ai/claude-agent-sdk (#379) ([55663fd](https://github.com/foldrun-io/foldrun-core/commit/55663fd))
- build(deps): Bump the actions group with 2 updates (#378) ([31a85f0](https://github.com/foldrun-io/foldrun-core/commit/31a85f0))

## [47.5.0] — 2026-12-07

- feat(models): a family's own id in a provider's map wins over its tier (FOL-753) (#377) ([32a6e00](https://github.com/foldrun-io/foldrun-core/commit/32a6e00))
- feat(templates): engineering-governance, principles, decisions and rules with one review flow (#375) ([39ed1e0](https://github.com/foldrun-io/foldrun-core/commit/39ed1e0))

## [47.4.0] — 2026-12-06

### New in the public API

- `resetAgentOutputs` from `@foldrun/core`
- `PROXY_WARNING_OFF` from `@foldrun/core/local-sandbox`
- `insideNodeEnv` from `@foldrun/core/local-sandbox`

- fix(runs): the outputs reset waits for the run's first pick-up, so a re-attach or a refused run is left alone (FOL-399) ([8c19bcf](https://github.com/foldrun-io/foldrun-core/commit/8c19bcf))
- fix(runs): a run's outputs/ are cleared where the run is driven, before its first step, not only where its record is made (FOL-399) ([51d6187](https://github.com/foldrun-io/foldrun-core/commit/51d6187))
- fix(sandbox): the one warning of NODE_USE_ENV_PROXY is turned off inside the local walls, as in the cloud (FOL-395) ([4828ec5](https://github.com/foldrun-io/foldrun-core/commit/4828ec5))

## [47.3.0] — 2026-12-06

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RefusedOutput` from `@foldrun/core`

- fix(run-outputs): a refused output name says which rule refused it (FOL-394) ([4b8164a](https://github.com/foldrun-io/foldrun-core/commit/4b8164a))
- fix(engine-tools): a file put back with the same text is not stale for Edit, and a background job's hint names the tool that takes it back (FOL-377, FOL-378) ([2266682](https://github.com/foldrun-io/foldrun-core/commit/2266682))

## [47.2.1] — 2026-12-06

- fix(release): an options object parameter that only gains optional members is additive, not a changed parameter (FOL-447) ([a6fe4cb](https://github.com/foldrun-io/foldrun-core/commit/a6fe4cb))

## [47.2.0] — 2026-12-06

- fix(ops-log): the route field also takes the word unmatched (FOL-760) ([5236463](https://github.com/foldrun-io/foldrun-core/commit/5236463))
- feat(ops-log): route and method fields for the web's one line per API request (FOL-760) ([bf7f414](https://github.com/foldrun-io/foldrun-core/commit/bf7f414))

## [47.1.0] — 2026-12-06

- fix(connections): quoted commands, unreadable tools, inline MCP overrides, script-only sites, a cyclic level never throws (Codex round 2) ([618e5b5](https://github.com/foldrun-io/foldrun-core/commit/618e5b5))
- fix(connections): origins only, the runner's grants and names, odd YAML (Codex round 1) ([a209815](https://github.com/foldrun-io/foldrun-core/commit/a209815))
- feat(connections): what a project reaches out to, read from its files ([6e6e708](https://github.com/foldrun-io/foldrun-core/commit/6e6e708))

## [47.0.0] — 2026-12-06

### Breaking changes

- `sendPlainNotification` from `@foldrun/core` — parameter 4 changed
- `sendPlainNotificationOutcome` from `@foldrun/core` — parameter 4 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `PlatformHooks` from `@foldrun/core`
- `approvalLinks` from `@foldrun/core`

### New in the public API

- `MailFace` from `@foldrun/core`

- fix(models): the trail says what a retired word runs on, not that it ran ([19880ab](https://github.com/foldrun-io/foldrun-core/commit/19880ab))
- fix(models): the run trail names only this attempt's retired word ([2263776](https://github.com/foldrun-io/foldrun-core/commit/2263776))
- fix(models): a stored retired model word runs on its family instead of failing; check and deploy still refuse it ([da3b61c](https://github.com/foldrun-io/foldrun-core/commit/da3b61c))
- fix(mail): log an unreadable face where it is read; one cap lookup ([3baa158](https://github.com/foldrun-io/foldrun-core/commit/3baa158))
- fix(mail): the face picks the From only; origins without a trailing slash ([96d33d9](https://github.com/foldrun-io/foldrun-core/commit/96d33d9))
- fix(mail): one face read per notification, caps on either key, sender reported ([90d1d53](https://github.com/foldrun-io/foldrun-core/commit/90d1d53))
- fix(mail): read the face once per mail; question mails; reset; caps by own key ([91f1cf6](https://github.com/foldrun-io/foldrun-core/commit/91f1cf6))
- feat(mail): a team's own mail face — sender, links and CLI word per team ([3a1d670](https://github.com/foldrun-io/foldrun-core/commit/3a1d670))

## [46.0.0] — 2026-12-06

### Breaking changes

- MODEL_TIERS, resolveTier and the Tier type are removed (10a7df0)
- `MODEL_TIERS` from `@foldrun/core` is gone (it was never deprecated)
- `resolveTier` from `@foldrun/core` is gone (it was never deprecated)
- `resolveModel` from `@foldrun/core` — parameter 1 changed
- `Tier` from `@foldrun/core` is gone (it was never deprecated)
- `ProviderSpec` from `@foldrun/core` — models changed
- `providerEnvFor` from `@foldrun/core` — parameter 1 changed
- `lintFlowModels` from `@foldrun/core` — parameter 4 changed
- `MODEL_TIERS` from `@foldrun/core/model-names` is gone (it was never deprecated)
- `Tier` from `@foldrun/core/model-names` is gone (it was never deprecated)
- `resolveTier` from `@foldrun/core/model-names` is gone (it was never deprecated)
- `resolveModel` from `@foldrun/core/model-names` — parameter 1 changed

### New in the public API

- `CLAUDE_FAMILIES` from `@foldrun/core`
- `DEFAULT_MODEL` from `@foldrun/core`
- `FAMILY_ENV_NAMES` from `@foldrun/core`
- `wireModelOf` from `@foldrun/core`
- `claudeFamily` from `@foldrun/core`
- `isLatestFamily` from `@foldrun/core`
- `retiredModelWord` from `@foldrun/core`
- `retiredModelMessage` from `@foldrun/core`
- `ClaudeFamily` from `@foldrun/core`
- `CLAUDE_FAMILIES` from `@foldrun/core/model-names`
- `ClaudeFamily` from `@foldrun/core/model-names`
- `DEFAULT_MODEL` from `@foldrun/core/model-names`
- `claudeFamily` from `@foldrun/core/model-names`
- `FAMILY_ENV_NAMES` from `@foldrun/core/model-names`
- `wireModelOf` from `@foldrun/core/model-names`
- `familyRemap` from `@foldrun/core/model-names`
- `isLatestFamily` from `@foldrun/core/model-names`
- `retiredModelWord` from `@foldrun/core/model-names`
- `retiredModelMessage` from `@foldrun/core/model-names`

- fix(model): one trimmed remap lookup for admission and the engine (Codex r5, FOL-753) ([e746aae](https://github.com/foldrun-io/foldrun-core/commit/e746aae))
- fix(engine): a set family remap wins even when it names the family (Codex r4, FOL-753) ([4948c5b](https://github.com/foldrun-io/foldrun-core/commit/4948c5b))
- fix(model): Codex r3 on FOL-753 — remaps go with a saved login too; the engine remaps only a bare family ([1fd8e8e](https://github.com/foldrun-io/foldrun-core/commit/1fd8e8e))
- fix(model): Codex r2 on FOL-753 — remaps ride the credential, fallback fable, step models refused at deploy, graders keep grading ([0a21828](https://github.com/foldrun-io/foldrun-core/commit/0a21828))
- fix(model): Codex r1 on FOL-753 — fable remap everywhere, retired words never sent, deploy refuses them ([83366e8](https://github.com/foldrun-io/foldrun-core/commit/83366e8))

### model

- name models by family — fable, opus, sonnet, haiku (latest), opus-5.5 pins; fast/default/max retired (FOL-753) ([10a7df0](https://github.com/foldrun-io/foldrun-core/commit/10a7df0))

## [45.3.0] — 2026-12-06

- fix(ops-log): errorFields of null or undefined is NotAnError again (the cause chain skips them) ([c83f570](https://github.com/foldrun-io/foldrun-core/commit/c83f570))
- feat(ops-log): read code, syscall, status and class down the cause chain; idle and waiting fields ([40ab940](https://github.com/foldrun-io/foldrun-core/commit/40ab940))

## [45.2.0] — 2026-12-05

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RunSummary` from `@foldrun/core`
- `stepFailure` from `@foldrun/core`
- `attemptFailure` from `@foldrun/core`

- fix(failure): a run: command's failure is user code; a person's stop is cancelled, whatever the sandbox said after (FOL-740) ([84354cd](https://github.com/foldrun-io/foldrun-core/commit/84354cd))

## [45.1.0] — 2026-12-05

- fix(engine): no bigint literals in output-spool (CI typechecks at ES2017) ([f9e7ed6](https://github.com/foldrun-io/foldrun-core/commit/f9e7ed6))
- feat(engine): keep a long command's whole output for Read and Grep ([2add426](https://github.com/foldrun-io/foldrun-core/commit/2add426))

## [45.0.0] — 2026-12-04

### Breaking changes

- an agent whose disallowedTools names a group or one of (2d548e9)

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `AgentInfo` from `@foldrun/core`
- `StepAttempt` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`
- `RunRecord` from `@foldrun/core`
- `PlatformHooks` from `@foldrun/core`
- `AgentReach` from `@foldrun/core/a2a-reach`
- `LocalSandboxPolicy` from `@foldrun/core/local-sandbox`
- `gitProtected` from `@foldrun/core/local-sandbox`

### New in the public API

- `GoRow` from `@foldrun/core`
- `meteredSteps` from `@foldrun/core`
- `rearmRunLengthForTests` from `@foldrun/core`
- `disarmRunLengthTimers` from `@foldrun/core`
- `UNDENIABLE` from `@foldrun/core`
- `BUILT_IN_TOOLS` from `@foldrun/core`
- `Denials` from `@foldrun/core`
- `PROVIDER_SDK_TOOLS` from `@foldrun/core`
- `toolDenials` from `@foldrun/core`
- `deniedRef` from `@foldrun/core`
- `grantedOwnToolNames` from `@foldrun/core`
- `grantedBuiltinNames` from `@foldrun/core`
- `keptScripts` from `@foldrun/core`
- `grantedToolSet` from `@foldrun/core`
- `exactPlatformDenials` from `@foldrun/core`
- `Denials` from `@foldrun/core/tool-names`
- `PROVIDER_SDK_TOOLS` from `@foldrun/core/tool-names`
- `toolDenials` from `@foldrun/core/tool-names`
- `deniedRef` from `@foldrun/core/tool-names`
- `grantedOwnToolNames` from `@foldrun/core/tool-names`
- `grantedBuiltinNames` from `@foldrun/core/tool-names`
- `keptScripts` from `@foldrun/core/tool-names`
- `grantedToolSet` from `@foldrun/core/tool-names`
- `exactPlatformDenials` from `@foldrun/core/tool-names`
- `GitPart` from `@foldrun/core/local-sandbox`
- `GitCacheEntry` from `@foldrun/core/local-sandbox`
- `gitCacheFileProblem` from `@foldrun/core/local-sandbox`
- `gitCacheFileAt` from `@foldrun/core/local-sandbox`
- `readGitCacheFile` from `@foldrun/core/local-sandbox`
- `gitCacheText` from `@foldrun/core/local-sandbox`
- `writeGitCacheFile` from `@foldrun/core/local-sandbox`

- build(deps): Bump node-forge from 1.4.3 to 1.4.4 (#259) ([ca747b0](https://github.com/foldrun-io/foldrun-core/commit/ca747b0))
- fix(runner): disallowedTools takes groups and own tools away (#349) ([2d548e9](https://github.com/foldrun-io/foldrun-core/commit/2d548e9))
- perf(sandbox): one folder walk for every git share, checked again after ([6388e3b](https://github.com/foldrun-io/foldrun-core/commit/6388e3b))
- test(sandbox): the git-cache walls test never makes ~/.foldrun (FOL-619, Codex) (#348) ([16e418b](https://github.com/foldrun-io/foldrun-core/commit/16e418b))
- perf(sandbox): keep git's per-repository answers on disk between processes (FOL-619) (#347) ([f32d4a7](https://github.com/foldrun-io/foldrun-core/commit/f32d4a7))
- feat(editor): every tool and closed value offered; dashboard locations after the In/Out doors (#343) ([8acde69](https://github.com/foldrun-io/foldrun-core/commit/8acde69))
- fix(store): a step that ran is metered whatever its status now — a later loop cycle's skip keeps the earlier cycle's work (FOL-713 B3b-4a, Codex r8) ([caf6fd1](https://github.com/foldrun-io/foldrun-core/commit/caf6fd1))
- fix(store): a carried step that ran again here is metered by this run's rows, folded or saved alike; one untouched here weighs nothing (FOL-713 B3b-4a, Codex r7) ([49e67ab](https://github.com/foldrun-io/foldrun-core/commit/49e67ab))
- fix(store): the run's meter reads this run's saved goes on a step a loop rewound or a stop skipped, never a source run's; meteredSteps for its attribution (FOL-713 B3b-4a, Codex r6) ([3bc7115](https://github.com/foldrun-io/foldrun-core/commit/3bc7115))
- fix(runner): an attempt's saved goes are metered when its worker never folded them; an attempt's first go asks the run-wide refusal after its funding; a throw keeps the slim receipt slim; an older host-named list is still read (FOL-713 B3b-4a, Codex r5) ([20cd37c](https://github.com/foldrun-io/foldrun-core/commit/20cd37c))
- fix(runner): the run-wide refusal is asked again after a go's funding answer; a full re-run that never began leaves the slim go's receipt slim; each gateway its own cached list (FOL-713 B3b-4a, Codex r4) ([4fe3042](https://github.com/foldrun-io/foldrun-core/commit/4fe3042))
- fix(runner): a go keeps the rates it started on; the step stands on the go its outcome is (FOL-713 B3b-4a, Codex r3) ([86ace40](https://github.com/foldrun-io/foldrun-core/commit/86ace40))
- fix(runner): go rows after review round 2 — no gateway on the record, a go that never began is no row, a price list is its own gateway's (FOL-713 B3b-4a, Codex r2) ([caf45c7](https://github.com/foldrun-io/foldrun-core/commit/caf45c7))
- fix(runner): go rows after review — a returned go is a receipt, a fallback priced on its own gateway, rent from the first checkpoint (FOL-713 B3b-4a, Codex r1) ([497d44e](https://github.com/foldrun-io/foldrun-core/commit/497d44e))
- feat(runner): each go of a billed execution is its own try row, written when it starts (FOL-713 B3b-4a, amendments 17–17d) ([7c00290](https://github.com/foldrun-io/foldrun-core/commit/7c00290))
- perf(sandbox): three git programs fewer per repository when the identity was just asked ([f1e65c1](https://github.com/foldrun-io/foldrun-core/commit/f1e65c1))
- fix(sandbox): a folder deleted during the repository search no longer stops the sandbox opening; git's exec path asked once ([292b876](https://github.com/foldrun-io/foldrun-core/commit/292b876))
- perf(sandbox): ask git about a folder's repositories side by side, on up to 6 workers ([5ff2a26](https://github.com/foldrun-io/foldrun-core/commit/5ff2a26))

### feat

- a run's active-time limit, fixed at its first drive and enforced by the driver (FOL-713 step 6, slice 4) ([abdff64](https://github.com/foldrun-io/foldrun-core/commit/abdff64))

### fix

- a run-length stop ends sandboxes off the thread, and starts nothing meanwhile (FOL-713 step 6, slice 4, Codex round 4) ([3578c94](https://github.com/foldrun-io/foldrun-core/commit/3578c94))
- run length after Codex rounds 2 and 3 (FOL-713 step 6, slice 4) ([760c281](https://github.com/foldrun-io/foldrun-core/commit/760c281))

## [44.2.0] — 2026-12-04

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `buildRequest` from `@foldrun/core/engine-loop`

### New in the public API

- `gitProtectedOffThread` from `@foldrun/core/local-sandbox`

- fix(engine): systemTail is buildRequest's trailing argument — no change to its options type (the release read it as a major) ([af62046](https://github.com/foldrun-io/foldrun-core/commit/af62046))
- fix(sandbox): Codex — string lists from the worker are checked slot by slot too ([7c077e7](https://github.com/foldrun-io/foldrun-core/commit/7c077e7))
- fix(sandbox): Codex — a hole in the worker's cache answer is refused like any other bad entry ([b6e0395](https://github.com/foldrun-io/foldrun-core/commit/b6e0395))
- fix(sandbox): Codex — each cache entry from the worker is checked field by field ([c70167d](https://github.com/foldrun-io/foldrun-core/commit/c70167d))
- fix(sandbox): Codex — the worker's cache answer is checked whole before it replaces the cache ([6b15749](https://github.com/foldrun-io/foldrun-core/commit/6b15749))
- fix(sandbox): Codex — the git-paths worker loads no preloads, only a tagged answer counts, a worker that fails falls back to this thread ([13a97a2](https://github.com/foldrun-io/foldrun-core/commit/13a97a2))
- perf(sandbox): the git paths' search runs on a worker thread — no 12 s freeze at the open, no 2 s stall before each command ([ef5564f](https://github.com/foldrun-io/foldrun-core/commit/ef5564f))
- test(engine): JavaScript-check assertions only where a node can check it (Codex round 6) ([1ddec2e](https://github.com/foldrun-io/foldrun-core/commit/1ddec2e))
- fix(engine): Codex round 5 — typecheck after the Windows return; a test's own runner needs no system node ([4c05ff0](https://github.com/foldrun-io/foldrun-core/commit/4c05ff0))
- fix(engine): Codex round 4 — no Bun syntax check on Windows (unchecked, said so) ([f806e03](https://github.com/foldrun-io/foldrun-core/commit/f806e03))
- fix(engine): Codex round 3 — the checker's node must live in an install place; Windows' Program Files node ([e139083](https://github.com/foldrun-io/foldrun-core/commit/e139083))
- fix(engine): Codex round 2 — the Bun checker's node only from system places; output set on the session's context for one Bash call (no copy: Symbols keeps servers by context) ([707c251](https://github.com/foldrun-io/foldrun-core/commit/707c251))
- fix(engine): stream a foreground command's output to the host; Codex fixes to the Bun check and sideBySide ([82521eb](https://github.com/foldrun-io/foldrun-core/commit/82521eb))
- feat(engine): a host's tool may be sideBySide — several calls of it in one reply run at the same time ([7eeb114](https://github.com/foldrun-io/foldrun-core/commit/7eeb114))
- fix(engine): the JavaScript syntax guard works on Bun ([8bbbb89](https://github.com/foldrun-io/foldrun-core/commit/8bbbb89))
- fix(engine): Edit without a Read, after Codex review (4 rounds, clean) ([344fb99](https://github.com/foldrun-io/foldrun-core/commit/344fb99))
- feat(engine): Edit goes ahead on an exactly quoted text in a file not Read first ([963e7db](https://github.com/foldrun-io/foldrun-core/commit/963e7db))
- fix(tool-titles): a web call's place is where it ran — its where, or here for a localhost page ([210a94e](https://github.com/foldrun-io/foldrun-core/commit/210a94e))
- feat(engine): systemTail — per-session text after the system prompt's cache point ([1ff4a1e](https://github.com/foldrun-io/foldrun-core/commit/1ff4a1e))

## [44.1.0] — 2026-12-04

- feat(sessions): a koder session's cloud turn gets session_send and its session's messages as typed data (FOL-466) ([1691683](https://github.com/foldrun-io/foldrun-core/commit/1691683))

## [44.0.1] — 2026-12-04

- fix(frontmatter,triggers): only a bare `---` opens frontmatter; the laptop's gate refuses keyed debounce (FOL-730) (#333) ([6b3bb03](https://github.com/foldrun-io/foldrun-core/commit/6b3bb03))

## [44.0.0] — 2026-12-04

### Breaking changes

- `TriggerAdmission` from `@foldrun/core` — its declaration changed
- `PlatformHooks` from `@foldrun/core` — stepAdmit changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepAttempt` from `@foldrun/core`
- `RunRecord` from `@foldrun/core`
- `buildFlowRun` from `@foldrun/core`
- `createFlowRun` from `@foldrun/core`

### New in the public API

- `deletedRequestRun` from `@foldrun/core`
- `executionTries` from `@foldrun/core`
- `TriggerWindow` from `@foldrun/core`

- fix(flows): a duration under a second is one second, never 0 (FOL-729) (#332) ([561d010](https://github.com/foldrun-io/foldrun-core/commit/561d010))
- revert(runner): re-attach pricing and sizing back to main's behaviour; the re-attach-across-a-config-change case is pre-existing, planned for B3b-4 (amendment 17c) (FOL-713 B3b-2, Codex r18) ([dda41ae](https://github.com/foldrun-io/foldrun-core/commit/dda41ae))
- fix(runner): a re-attached sandbox is priced at the wire it was funded for, and a lost slim pod sized by what its own driver held (FOL-713 B3b-2, Codex r17) ([c061f89](https://github.com/foldrun-io/foldrun-core/commit/c061f89))
- fix(runner): a lost slim go is priced at the model it sent and sized by the attempt it ran in (FOL-713 B3b-2, Codex r16) ([326924b](https://github.com/foldrun-io/foldrun-core/commit/326924b))
- fix(runner): a lost slim go carries the size it held and the bytes it moved; the full go's row counts what came after (FOL-713 B3b-2, Codex r15) ([71a7199](https://github.com/foldrun-io/foldrun-core/commit/71a7199))
- fix(store): an execution's meter counts a lost slim go still waiting for its row — executionTries (FOL-713 B3b-2, Codex r14) ([6ca8934](https://github.com/foldrun-io/foldrun-core/commit/6ca8934))
- fix(runner): a lost slim go's row keeps whose key and which model it rode (FOL-713 B3b-2, Codex r13) ([bf4d589](https://github.com/foldrun-io/foldrun-core/commit/bf4d589))
- fix(runner): a billed delegated job killed by a restart before it ran ends with a row of its own (FOL-713 B3b-2, Codex r12) ([e9ebbf0](https://github.com/foldrun-io/foldrun-core/commit/e9ebbf0))
- fix(runner): every fresh go is asked, a retry inside an attempt included (FOL-713 B3b-2, Codex r9) ([0d513e2](https://github.com/foldrun-io/foldrun-core/commit/0d513e2))
- fix(runner): every attempt's first go is asked, whatever matched before (FOL-713 B3b-2, Codex r8) ([46e929a](https://github.com/foldrun-io/foldrun-core/commit/46e929a))
- fix(runner): a fallback funded but never started leaves the record's funded model and payer as they were (FOL-713 B3b-2, Codex r7) ([c6f4624](https://github.com/foldrun-io/foldrun-core/commit/c6f4624))
- feat(runner): a billed try row carries the wire id its go was funded for; a delegated job's go names its delegation (FOL-713 B3b-2) ([f74449a](https://github.com/foldrun-io/foldrun-core/commit/f74449a))

## [43.1.0] — 2026-12-03

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepAttempt` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`
- `RunRecord` from `@foldrun/core`
- `recordAttempt` from `@foldrun/core`
- `PlatformHooks` from `@foldrun/core`

### New in the public API

- `executionMeter` from `@foldrun/core`
- `runExecutions` from `@foldrun/core`
- `startAttemptOf` from `@foldrun/core`

- fix(runner): B3b-1 Codex round 18 — an approval that names no payer clears the recorded one; the next go confirms it (FOL-713) ([56b8385](https://github.com/foldrun-io/foldrun-core/commit/56b8385))
- fix(runner): B3b-1 Codex round 17 — an execution's first go says whose key it rides (firstGo), refusable (FOL-713) ([54bdf24](https://github.com/foldrun-io/foldrun-core/commit/54bdf24))
- fix(runner): B3b-1 Codex round 16 — who pays is part of a go's funding: every fresh go, an attempt's first included, is asked when its supply or model differs (FOL-713) ([3a28af2](https://github.com/foldrun-io/foldrun-core/commit/3a28af2))
- fix(runner): B3b-1 Codex round 15 — an admission's intent saves the model it asks for; a replay on another model is a model change (FOL-713) ([a76b488](https://github.com/foldrun-io/foldrun-core/commit/a76b488))
- fix(runner): B3b-1 Codex round 14 — admission's live sandbox is dispatch's: this worker's isolation kind, resumable (FOL-713) ([d78d949](https://github.com/foldrun-io/foldrun-core/commit/d78d949))
- fix(runner): B3b-1 Codex round 13 — only a sandbox this worker can resume is live at admission (FOL-713) ([ff09e93](https://github.com/foldrun-io/foldrun-core/commit/ff09e93))
- fix(runner): B3b-1 Codex round 12 — a delegated job records the model it was funded for, so its further goes are checked (FOL-713) ([02c1a3f](https://github.com/foldrun-io/foldrun-core/commit/02c1a3f))
- fix(runner): B3b-1 Codex round 11 — a fresh go on a model its execution was not funded for is asked for first (FOL-713) ([1c5946d](https://github.com/foldrun-io/foldrun-core/commit/1c5946d))
- fix(runner): B3b-1 Codex round 10 — every fresh go records the supply its args carry (FOL-713) ([c8659e9](https://github.com/foldrun-io/foldrun-core/commit/c8659e9))
- fix(runner): B3b-1 Codex round 9 — a delegated job's fallback funded on its parent's execution, a re-attach keeps its supply, registrations cleared on every driver exit (FOL-713) ([aeafb1f](https://github.com/foldrun-io/foldrun-core/commit/aeafb1f))
- fix(runner): B3b-1 Codex round 8 — a fallback funded like a model change, its row on its own supply, a lost go's bytes kept (FOL-713) ([58b89af](https://github.com/foldrun-io/foldrun-core/commit/58b89af))
- fix(runner): B3b-1 Codex round 7 — gates after every wait, the record as the last go left it, delegated jobs pinned and stopped by an ended run, every execution of a carried step, no recovery without hooks (FOL-713) ([b70893f](https://github.com/foldrun-io/foldrun-core/commit/b70893f))
- fix(runner): B3b-1 Codex round 6 — one gate for every further go, the funded model pinned for runStep, model-change admission read once and re-checked, rerun copies never closed, refusal reason paired, carried rows excluded (FOL-713) ([cc8656b](https://github.com/foldrun-io/foldrun-core/commit/cc8656b))
- fix(runner): B3b-1 Codex round 5 — check-ended guard at admission, re-admit any changed model, live sandbox never a change, retries decided after their wait keep the go's usage, hook-free redrive unchanged (FOL-713) ([a0c7354](https://github.com/foldrun-io/foldrun-core/commit/a0c7354))
- fix(runner): B3b-1 Codex round 4 — model pair for changes, fresh agent model, every in-step go stops on refusal, re-attached jobs driven on, closes awaited, no billing fields without an execution (FOL-713) ([fea4f70](https://github.com/foldrun-io/foldrun-core/commit/fea4f70))
- fix(runner): B3b-1 Codex round 3 — no executions without hooks, resumed model change refusable, in-step retries stop on refusal, single close, upgrade-safe rows (FOL-713) ([c460187](https://github.com/foldrun-io/foldrun-core/commit/c460187))
- fix(runner): B3b-1 Codex round 2 — live executions closed only by their launch, wire model at admission, refusal stops children and resumes, crash rows owed for rescues and jobs, traffic by mark, legacy and carried meters (FOL-713) ([1acb1de](https://github.com/foldrun-io/foldrun-core/commit/1acb1de))
- fix(runner): B3b-1 Codex round 1 — resolved admission model, re-admit on model change, refusal ends the run, rows owed on resume, no rows without hooks (FOL-713) ([914a1c1](https://github.com/foldrun-io/foldrun-core/commit/914a1c1))
- feat(runner): step executions — admit, attempted and closed hooks, tagged try rows, executionMeter (FOL-713 B3b-1) ([7430c62](https://github.com/foldrun-io/foldrun-core/commit/7430c62))

## [43.0.0] — 2026-12-03

### Breaking changes

- a flow with signature: github and debounce: now fails (ef029f4)
- `TriggerAdmission` from `@foldrun/core` — its declaration changed
- `PlatformHooks` from `@foldrun/core` — admitTrigger changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `FlowInfo` from `@foldrun/core`
- `ScanOptions` from `@foldrun/core/scan`

### New in the public API

- `debouncesKeyedDeliveries` from `@foldrun/core`
- `KEYED_DEBOUNCE_PROBLEM` from `@foldrun/core`
- `socketPriceWarnings` from `@foldrun/core`

- feat(check)!: idempotency: with debounce: is a check error (FOL-686) ([ef029f4](https://github.com/foldrun-io/foldrun-core/commit/ef029f4))
- refactor(triggers): a keyed delivery's run is its claim (FOL-686, Codex r8) ([5ae9267](https://github.com/foldrun-io/foldrun-core/commit/5ae9267))
- fix(triggers): a failed start that made its run keeps the delivery handled (FOL-686) ([c9ed6e3](https://github.com/foldrun-io/foldrun-core/commit/c9ed6e3))
- fix(flows): a bound on messages waiting to become runs (Codex, FOL-686) ([4a26c7e](https://github.com/foldrun-io/foldrun-core/commit/4a26c7e))
- feat(flows): trigger: websocket and protocol: sse — fields, checks, not-priced warning (FOL-686) ([a69a6c8](https://github.com/foldrun-io/foldrun-core/commit/a69a6c8))

## [42.1.0] — 2026-12-03

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `FlowStep` from `@foldrun/core`
- `StepAttempt` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`
- `RunRecord` from `@foldrun/core`
- `recordAttempt` from `@foldrun/core`

### New in the public API

- `isAgentName` from `@foldrun/core`
- `runOutputArchiveDir` from `@foldrun/core`
- `RUN_FEATURES` from `@foldrun/core`
- `unknownRunNeeds` from `@foldrun/core`
- `runNeedsOf` from `@foldrun/core`

- fix(run outputs): one agent-name rule for the store, volume and download (FOL-552) ([a7e0d0a](https://github.com/foldrun-io/foldrun-core/commit/a7e0d0a))
- feat(runs): model: [a, b] — one model per attempt, the last repeating (FOL-661) ([c7df387](https://github.com/foldrun-io/foldrun-core/commit/c7df387))
- feat(runs): a worker refuses a run feature it does not know (FOL-703) ([1f1d63a](https://github.com/foldrun-io/foldrun-core/commit/1f1d63a))

## [42.0.0] — 2026-12-03

### Breaking changes

- `StepRecord` from `@foldrun/core` — sandbox changed

- fix(driver): number every event and done line, so a rotated log can be read by number (FOL-717) ([8364d13](https://github.com/foldrun-io/foldrun-core/commit/8364d13))

## [41.1.0] — 2026-12-03

### New in the public API

- `runListMeter` from `@foldrun/core`

- feat(store): runListMeter, the one meter a run line and its estimate price (FOL-660) ([7021cbe](https://github.com/foldrun-io/foldrun-core/commit/7021cbe))

## [41.0.0] — 2026-12-03

### Breaking changes

- a flow's budget: no longer fails the run at the group that (eccac25)

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`
- `RunRecord` from `@foldrun/core`
- `RunSummaryStep` from `@foldrun/core`
- `buildFlowRun` from `@foldrun/core`
- `createFlowRun` from `@foldrun/core`
- `startFlowRun` from `@foldrun/core`
- `PlatformHooks` from `@foldrun/core`
- `ApprovalDecision` from `@foldrun/core`

### New in the public API

- `BudgetGate` from `@foldrun/core`
- `readRunStamped` from `@foldrun/core`
- `writeRunIfUnchanged` from `@foldrun/core`
- `adoptBudgetAnswers` from `@foldrun/core`
- `finishBudgetStop` from `@foldrun/core`
- `BUDGET_MAX_USD` from `@foldrun/core`
- `toCents` from `@foldrun/core`
- `budgetAmountProblem` from `@foldrun/core`
- `budgetTokenSpend` from `@foldrun/core`
- `budgetReached` from `@foldrun/core`
- `runBudgetSpent` from `@foldrun/core`
- `effectiveBudget` from `@foldrun/core`
- `raisedBudget` from `@foldrun/core`
- `budgetGateOpen` from `@foldrun/core`
- `creditsRate` from `@foldrun/core`
- `usd` from `@foldrun/core`
- `budgetPauseText` from `@foldrun/core`
- `budgetStopText` from `@foldrun/core`
- `newBudgetGateId` from `@foldrun/core`
- `creditsRateOf` from `@foldrun/core`
- `usdToCredits` from `@foldrun/core`
- `creditsToUsd` from `@foldrun/core`
- `formatMoney` from `@foldrun/core`

- test(snapshot): no timeout that cannot fire; stop on the warm-up pair when it is far past the line (Codex) ([4acd57f](https://github.com/foldrun-io/foldrun-core/commit/4acd57f))
- test(snapshot): 2,000 against 100,000 files, line at 500x — a quadratic clash check (~2,500x) fails it, which 10x did not (Codex) ([b60b6eb](https://github.com/foldrun-io/foldrun-core/commit/b60b6eb))
- test(snapshot): build and warm both archives first, time them in alternating pairs, take the median ratio (Codex) ([b1357b1](https://github.com/foldrun-io/foldrun-core/commit/b1357b1))
- test(snapshot): measure unpack growth against itself, not a 1.5 s clock that failed under load ([ff28ac2](https://github.com/foldrun-io/foldrun-core/commit/ff28ac2))
- fix(store): a stale run lock is moved aside by inode, never unlinked by path (FOL-669, Codex r8) ([6542f1b](https://github.com/foldrun-io/foldrun-core/commit/6542f1b))
- fix(store): the run lock is held in one synchronous turn, by token (FOL-669, Codex r7) ([62160c9](https://github.com/foldrun-io/foldrun-core/commit/62160c9))
- fix(runner): every budget-claim path writes conditionally; file writers share the run lock (FOL-669, Codex r6) ([ebb9745](https://github.com/foldrun-io/foldrun-core/commit/ebb9745))
- fix(runner): a budget answer is written only over the copy it read; the sweep shows a stranded claim (FOL-669, Codex r5) ([269d144](https://github.com/foldrun-io/foldrun-core/commit/269d144))
- fix(runner): one answer per budget gate; exact budget crossing; park enqueue (FOL-669, Codex r4) ([1ce55fa](https://github.com/foldrun-io/foldrun-core/commit/1ce55fa))

### runner

- a run's budget pauses and asks before the next group (FOL-669) ([eccac25](https://github.com/foldrun-io/foldrun-core/commit/eccac25))

## [40.5.0] — 2026-12-03

- feat(doors): the run socket is supported — start, follow, result, stop and idempotency for flows and agents (FOL-687, FOL-684) (#313) ([a803cde](https://github.com/foldrun-io/foldrun-core/commit/a803cde))

## [40.4.0] — 2026-12-03

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `A2AEndpoint` from `@foldrun/core/a2a-client`

### New in the public API

- `A2AStreamEvent` from `@foldrun/core/a2a-client`
- `MAX_STREAM_BYTES` from `@foldrun/core/a2a-client`
- `STREAM_IDLE_MS` from `@foldrun/core/a2a-client`
- `validateStreamEvent` from `@foldrun/core/a2a-client`
- `applyStreamEvent` from `@foldrun/core/a2a-client`
- `streamRpc` from `@foldrun/core/a2a-client`
- `streamMessage` from `@foldrun/core/a2a-client`
- `subscribeTask` from `@foldrun/core/a2a-client`

- feat(a2a): streaming client and the doors conformance list (FOL-684, FOL-225) (#311) ([1746ea7](https://github.com/foldrun-io/foldrun-core/commit/1746ea7))

## [40.3.0] — 2026-12-03

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`

- fix(flows): an empty ask: on a command step is refused at the gate too (FOL-708, Codex final review) ([309e85b](https://github.com/foldrun-io/foldrun-core/commit/309e85b))
- fix(flows): a command step with ask: and approve: is refused at the gate, before it starts (FOL-708, Codex final review) ([09ef94d](https://github.com/foldrun-io/foldrun-core/commit/09ef94d))
- fix(flows): no rescue for any gate never released — ask: and wait: event too (FOL-708, Codex r2) ([5042cc7](https://github.com/foldrun-io/foldrun-core/commit/5042cc7))
- fix(flows): an unapproved gated step is never handed to on-fail:; typed items only for the kept command instances; refusal wording (FOL-708, Codex r1) ([8c0b623](https://github.com/foldrun-io/foldrun-core/commit/8c0b623))
- feat(flows): a command step gets FOLDRUN_ITEM_JSON_FILE for each: items and FOLDRUN_TASK_FILE with its words (FOL-708) ([c5e1dba](https://github.com/foldrun-io/foldrun-core/commit/c5e1dba))
- fix(flows): a command step with ask: is refused at once, never parked (FOL-708) ([279a6d1](https://github.com/foldrun-io/foldrun-core/commit/279a6d1))
- fix(flows): a command step's network takes no unused tool's host; a refusal before it ran is not retried (FOL-708) ([7f5990d](https://github.com/foldrun-io/foldrun-core/commit/7f5990d))

## [40.2.1] — 2026-12-03

- fix(edit-check): a syntax check that runs out of time is said not checked, and checks inside the walls get 10 s (FOL-715) ([6fe8833](https://github.com/foldrun-io/foldrun-core/commit/6fe8833))

## [40.2.0] — 2026-12-03

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `ApiSpec` from `@foldrun/core`
- `PlatformHooks` from `@foldrun/core`

### New in the public API

- `grpcToolStarter` from `@foldrun/core/kinds`

- feat(tools): gRPC as a tool — transport: grpc, .proto or reflection, fail-closed allowlist (FOL-680) (#305) ([e5347fa](https://github.com/foldrun-io/foldrun-core/commit/e5347fa))

## [40.1.2] — 2026-12-03

- Revert "docs(oauth): the capability note names the Connected AI apps page that exists today (unblocks web #110)" (#303) ([611356c](https://github.com/foldrun-io/foldrun-core/commit/611356c))

## [40.1.1] — 2026-12-03

- docs(oauth): the capability note names the Connected AI apps page that exists today (unblocks web #110) ([72f2a97](https://github.com/foldrun-io/foldrun-core/commit/72f2a97))

## [40.1.0] — 2026-12-03

- fix(test-mode): a test run's sandbox trusts the egress CA, so the proxy can read its every tunnel ([9179360](https://github.com/foldrun-io/foldrun-core/commit/9179360))
- fix(check): ask-paid-wait checks a command step's rescuer; one fingerprint per use (FOL-698, Codex r3) ([af4e24d](https://github.com/foldrun-io/foldrun-core/commit/af4e24d))
- fix(check): ask-paid-wait counts on-fail rescuers, a pick's own timeout, the step-wide ceiling (FOL-698, Codex r2) ([632fb21](https://github.com/foldrun-io/foldrun-core/commit/632fb21))
- fix(check): config/ask-paid-wait judges each use; runner's grant; the real wait ceiling; safer prompt (FOL-698, Codex) ([45dde26](https://github.com/foldrun-io/foldrun-core/commit/45dde26))
- feat(check): config/ask-paid-wait — steer questions known before a step to its free ask: (FOL-698) ([3ac40f8](https://github.com/foldrun-io/foldrun-core/commit/3ac40f8))

## [40.0.0] — 2026-12-03

### Breaking changes

- `buildFlowRun` from `@foldrun/core` — parameter 8 changed
- `createFlowRun` from `@foldrun/core` — parameter 8 changed
- `startFlowRun` from `@foldrun/core` — parameter 9 changed
- `PlatformHooks` from `@foldrun/core` — enqueueFlowRun changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `ApiSpec` from `@foldrun/core`
- `AgentInfo` from `@foldrun/core`
- `FlowStep` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`
- `RunRecord` from `@foldrun/core`
- `KnownNames` from `@foldrun/core`

### New in the public API

- `splitInputs` from `@foldrun/core`
- `inputPathProblem` from `@foldrun/core`
- `keepReuseAnswers` from `@foldrun/core`
- `websocketToolStarter` from `@foldrun/core/kinds`

- fix(flows): a chooser that picked nobody says so on its record (FOL-668, Codex r6) ([a46ea21](https://github.com/foldrun-io/foldrun-core/commit/a46ea21))
- fix(flows): pinned is one attempt's; only a re-attaching driver inherits it (FOL-668, Codex r4) ([4112314](https://github.com/foldrun-io/foldrun-core/commit/4112314))
- fix(flows): a re-attached pinned step stays pinned whatever the files; key the class disk (FOL-668, Codex r3) ([dae460e](https://github.com/foldrun-io/foldrun-core/commit/dae460e))
- fix(flows): reuse after Codex round 2 (FOL-668) ([b7e17e0](https://github.com/foldrun-io/foldrun-core/commit/b7e17e0))
- fix(flows): reuse and context: inputs after Codex round 1 (FOL-668) ([59795eb](https://github.com/foldrun-io/foldrun-core/commit/59795eb))
- feat(flows): each listed agent says why it cannot run a reuse: step (FOL-668) ([d3e2711](https://github.com/foldrun-io/foldrun-core/commit/d3e2711))
- docs(flows): reuse:, inputs: and context: in SPEC.md and the starter CLAUDE.md (FOL-668) ([66348e3](https://github.com/foldrun-io/foldrun-core/commit/66348e3))
- feat(flows): reuse: steps take a kept answer when given exactly the same (FOL-668) ([acd64c4](https://github.com/foldrun-io/foldrun-core/commit/acd64c4))
- feat(flows): the reuse key, the input manifest and the kept-entry checks (FOL-668) ([d320328](https://github.com/foldrun-io/foldrun-core/commit/d320328))
- feat(flows): reuse:, inputs: and context: step options, their checks, and context: inputs in what a step is handed (FOL-668) ([77ff25c](https://github.com/foldrun-io/foldrun-core/commit/77ff25c))

### feat

- WebSocket tools, transport: websocket (FOL-681) (#297) ([fbf90dc](https://github.com/foldrun-io/foldrun-core/commit/fbf90dc))

## [39.1.0] — 2026-12-03

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`

- docs(oauth): capability row for OAuth apps on the REST API (FOL-682) (#294) ([6df145a](https://github.com/foldrun-io/foldrun-core/commit/6df145a))
- fix(runner): say what the post-release receipt read covers (Codex) ([bd970de](https://github.com/foldrun-io/foldrun-core/commit/bd970de))
- feat(runner): a step's traffic receipt at the egress proxy, read as a shadow meter ([c4855c3](https://github.com/foldrun-io/foldrun-core/commit/c4855c3))

## [39.0.0] — 2026-12-02

### Breaking changes

- `actedThenFailedCheck` from `@foldrun/core` — parameter 1 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `FlowStep` from `@foldrun/core`
- `RunEvent` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`
- `PlatformHooks` from `@foldrun/core`

### New in the public API

- `runStepProblems` from `@foldrun/core`
- `commandAttemptFrom` from `@foldrun/core`
- `commandRetrySafe` from `@foldrun/core`
- `commandRescueSafe` from `@foldrun/core`
- `commandEndUnknown` from `@foldrun/core`
- `commandExitedZero` from `@foldrun/core`

- fix(flows): mask only credential @api headers in command output, so output: json survives X-API-Version: 1 (FOL-667, Codex r9) ([4d5580b](https://github.com/foldrun-io/foldrun-core/commit/4d5580b))
- fix(flows): a command step masks each @api header value at any length (FOL-667, Codex r8) ([8f9e4a7](https://github.com/foldrun-io/foldrun-core/commit/8f9e4a7))
- fix(flows): rescue proof is foldrun's own commandNotRun mark, never command text (FOL-667, Codex r7) ([9f6d267](https://github.com/foldrun-io/foldrun-core/commit/9f6d267))
- fix(flows): command step Codex r6 — rescue only on proof of a failed or unstarted command in this attempt, short declared secrets masked (FOL-667) ([dc86a59](https://github.com/foldrun-io/foldrun-core/commit/dc86a59))
- fix(flows): command step Codex r5 — no rescue on an unknown end, rescuer reads exit and stderr, test-mode exceptions and tool hosts not inherited, short ssh passwords masked (FOL-667) ([cb9b2ec](https://github.com/foldrun-io/foldrun-core/commit/cb9b2ec))
- fix(flows): command step Codex r4 — Bash only if the agent has it, no tools or web network for a command, retry only after a recorded failed exit, ssh password file masked (FOL-667) ([924cfb4](https://github.com/foldrun-io/foldrun-core/commit/924cfb4))
- fix(flows): command step Codex r3 — own secrets only, no retry on an unknown end, launch-mark attempt boundary, derived secret names, no-model id for old images, door check first (FOL-667) ([9caa83c](https://github.com/foldrun-io/foldrun-core/commit/9caa83c))
- fix(flows): command step Codex r2 — no tool or model grants on its lease, exit read from its start line, runsCommands before dispatch, file-backed secrets masked, refused at the executor's door (FOL-667) ([2b0103d](https://github.com/foldrun-io/foldrun-core/commit/2b0103d))
- fix(flows): command step Codex r1 — sandbox-only executor, exit-0 proof, no second model or MCP, empty run: refused, masked cut secrets, early stop, no retry after acted (FOL-667) ([458553f](https://github.com/foldrun-io/foldrun-core/commit/458553f))
- feat(flows): the command pattern writes run: (canvas, flow add), starter row (FOL-667, WIP) ([a8d72ae](https://github.com/foldrun-io/foldrun-core/commit/a8d72ae))
- feat(flows): the runner runs a run: step in its sandbox, no model (FOL-667, WIP) ([37ef1e6](https://github.com/foldrun-io/foldrun-core/commit/37ef1e6))
- feat(flows): executeStep runs a run: command in place of the model (FOL-667, WIP) ([a5ef467](https://github.com/foldrun-io/foldrun-core/commit/a5ef467))
- feat(flows): run: step option parsed and checked — a command step's format layer (FOL-667, WIP: runner not yet) ([a79b650](https://github.com/foldrun-io/foldrun-core/commit/a79b650))

## [38.1.0] — 2026-12-02

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `parseToolDef` from `@foldrun/core`
- `ApiSpec` from `@foldrun/core`

### New in the public API

- `graphqlToolStarter` from `@foldrun/core/kinds`

- test(capture): a verify: shell's output and reason mask a short secret (FOL-709) ([914b643](https://github.com/foldrun-io/foldrun-core/commit/914b643))
- feat(tools): GraphQL as a tool — transport: graphql (FOL-679) (#288) ([edf4028](https://github.com/foldrun-io/foldrun-core/commit/edf4028))

## [38.0.0] — 2026-12-02

### Breaking changes

- `sendPlainNotification` from `@foldrun/core` — parameter 4 changed
- `sendPlainNotificationOutcome` from `@foldrun/core` — parameter 4 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`
- `PlatformHooks` from `@foldrun/core`

### New in the public API

- `stepTraffic` from `@foldrun/core`
- `addStepTraffic` from `@foldrun/core`
- `SubscriptionTarget` from `@foldrun/core`
- `attemptSubscriptionWebhook` from `@foldrun/core`

- feat(notify): publish every event to the account's webhook subscriptions (FOL-683) (#287) ([e4db1c0](https://github.com/foldrun-io/foldrun-core/commit/e4db1c0))
- fix(runner): the go's bytes are counted before the run-ending verdict's save, so one save holds both ([40c2078](https://github.com/foldrun-io/foldrun-core/commit/40c2078))
- fix(runner): the run-ending verdict and the go's bytes in one save; the seed survives a counterless go; carried steps never seeded ([5580a1c](https://github.com/foldrun-io/foldrun-core/commit/5580a1c))
- fix(runner): each go's bytes counted once by its id; rewound and carried steps' bytes count; an upgrade mid-step keeps the measured go ([e80656e](https://github.com/foldrun-io/foldrun-core/commit/e80656e))
- fix(runner): a step's traffic is every sandbox's, counted once as each returns ([344bd81](https://github.com/foldrun-io/foldrun-core/commit/344bd81))
- feat(store): the run meter keeps traffic received and sent apart ([9d915b7](https://github.com/foldrun-io/foldrun-core/commit/9d915b7))

## [37.8.1] — 2026-12-02

- fix(capture): declared secrets under 3 characters are not masked (FOL-709) ([94ff66f](https://github.com/foldrun-io/foldrun-core/commit/94ff66f))
- fix(capture): mask declared secrets at any length, credential headers by name (FOL-709) ([bbc7151](https://github.com/foldrun-io/foldrun-core/commit/bbc7151))

## [37.8.0] — 2026-12-02

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RunRecord` from `@foldrun/core`
- `RunSummary` from `@foldrun/core`
- `buildFlowRun` from `@foldrun/core`
- `createFlowRun` from `@foldrun/core`
- `PlatformHooks` from `@foldrun/core`

### New in the public API

- `RUN_HOSTS_MAX` from `@foldrun/core/network`
- `runHostsProblem` from `@foldrun/core/network`
- `RUN_HOSTS_UNHELD` from `@foldrun/core/network`
- `normalRunHosts` from `@foldrun/core/network`
- `runHostAllows` from `@foldrun/core/network`

- feat(runs): a run held to its own hosts (FOL-695) ([c3daaaa](https://github.com/foldrun-io/foldrun-core/commit/c3daaaa))

## [37.7.0] — 2026-12-02

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `McpSpec` from `@foldrun/core/engine-mcp`

### New in the public API

- `McpSignedOutCall` from `@foldrun/core/engine-mcp`
- `bearerFetch` from `@foldrun/core/engine-mcp`
- `@foldrun/core/oauth-mcp`
- `ProtectedResourceMetadata` from `@foldrun/core/oauth-mcp`
- `exactHost` from `@foldrun/core/oauth-mcp`
- `mcpResourceProblem` from `@foldrun/core/oauth-mcp`
- `mcpServerUrlProblem` from `@foldrun/core/oauth-mcp`
- `authChallenges` from `@foldrun/core/oauth-mcp`
- `bearerChallenge` from `@foldrun/core/oauth-mcp`
- `fetchProtectedResource` from `@foldrun/core/oauth-mcp`
- `McpClientRegistration` from `@foldrun/core/oauth-mcp`
- `McpSignIn` from `@foldrun/core/oauth-mcp`
- `discoverMcpSignIn` from `@foldrun/core/oauth-mcp`
- `clientMetadataDocument` from `@foldrun/core/oauth-mcp`
- `registerMcpClient` from `@foldrun/core/oauth-mcp`
- `mcpAuthorizeUrl` from `@foldrun/core/oauth-mcp`
- `pkcePair` from `@foldrun/core/oauth-mcp`
- `checkMcpCallback` from `@foldrun/core/oauth-mcp`
- `McpTokenError` from `@foldrun/core/oauth-mcp`
- `McpTokens` from `@foldrun/core/oauth-mcp`
- `exchangeMcpCode` from `@foldrun/core/oauth-mcp`
- `refreshMcpToken` from `@foldrun/core/oauth-mcp`

- feat(oauth-mcp): koder local MCP OAuth sign-in support (FOL-696) (#277) ([fb88f4a](https://github.com/foldrun-io/foldrun-core/commit/fb88f4a))

## [37.6.0] — 2026-12-02

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`

### New in the public API

- `stepFailure` from `@foldrun/core`
- `attemptFailure` from `@foldrun/core`
- `withStepFailures` from `@foldrun/core`
- `StepFailure` from `@foldrun/core`

- fix(failure): Codex round 4 — the runs index keeps the explanation of an error past its 500-character cut (FOL-657) ([0a92f80](https://github.com/foldrun-io/foldrun-core/commit/0a92f80))
- fix(failure): Codex rounds 2–3 — the run, its step and the runs index read the last try alike (FOL-657) ([43552ad](https://github.com/foldrun-io/foldrun-core/commit/43552ad))
- fix(failure): Codex round 1 — each try read from its own events and full last error (FOL-657) ([9518762](https://github.com/foldrun-io/foldrun-core/commit/9518762))
- refactor(failure): step and attempt failures live in pure failure.ts (FOL-657) ([f42c76d](https://github.com/foldrun-io/foldrun-core/commit/f42c76d))
- feat(runs): stepFailure, attemptFailure and withStepFailures (FOL-657) ([1d0246b](https://github.com/foldrun-io/foldrun-core/commit/1d0246b))

## [37.5.0] — 2026-12-02

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `SecretLimit` from `@foldrun/core`
- `OAuthServerMetadata` from `@foldrun/core`

- feat(oauth): sign in to an MCP server from its URL (FOL-677) (#273) ([f7db3dd](https://github.com/foldrun-io/foldrun-core/commit/f7db3dd))

## [37.4.0] — 2026-12-02

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`

### New in the public API

- `safeHeaders` from `@foldrun/core`

- fix(egress): header put-back never crosses a line separator; line lookup by binary search (fix-secret-binding-3, Codex r6 P2s) ([0827da8](https://github.com/foldrun-io/foldrun-core/commit/0827da8))
- fix(egress): a provider header with a line break once filled is not sent; replaceSpans linear (fix-secret-binding-3, Codex r6) ([bc33fa3](https://github.com/foldrun-io/foldrun-core/commit/bc33fa3))
- fix(egress): put back known values in one pass over the original text; fallback clears the door's metering flag (fix-secret-binding-3, Codex r5) ([994925c](https://github.com/foldrun-io/foldrun-core/commit/994925c))
- fix(egress): the model key's names reserved at every vault entry; fallback granted from its own env (fix-secret-binding-3, Codex r4) ([5bf253a](https://github.com/foldrun-io/foldrun-core/commit/5bf253a))
- fix(egress): the model key's names are reserved; multiline header values; one withholding pass (fix-secret-binding-3, Codex r3) ([31810a0](https://github.com/foldrun-io/foldrun-core/commit/31810a0))
- fix(egress): model keys never inherit into a name that holds another credential; composed and hostless provider tokens (fix-secret-binding-3, Codex r2) ([869581e](https://github.com/foldrun-io/foldrun-core/commit/869581e))
- fix(egress): a provider: block's site-bound secrets keep their sites (fix-secret-binding-3) ([0d9d379](https://github.com/foldrun-io/foldrun-core/commit/0d9d379))
- fix(ask): the question's post also ends at the wait's deadline (FOL-654, Codex closing check) ([c717f2a](https://github.com/foldrun-io/foldrun-core/commit/c717f2a))
- fix(ask): Codex round 6 — parallel asks share one allowance clock; the wait ends at its deadline (FOL-654) ([cc522cd](https://github.com/foldrun-io/foldrun-core/commit/cc522cd))
- fix(ask): one paid-wait allowance per step, shared by its questions and retries (FOL-654) ([734298d](https://github.com/foldrun-io/foldrun-core/commit/734298d))
- fix(ask): Codex rounds 3–4 — questions closed by their sandbox attempt; a cancelled ask ends the wait (FOL-654, FOL-655) ([2f6f16e](https://github.com/foldrun-io/foldrun-core/commit/2f6f16e))
- fix(ask): Codex check round — close questions at every sandbox end and on recovery, long deadlines wait (FOL-654, FOL-655) ([5fab714](https://github.com/foldrun-io/foldrun-core/commit/5fab714))
- fix(ask): Codex round 1 — a terminal prompt gives up at its timeout, every attempt closes its questions (FOL-654, FOL-655) ([3860223](https://github.com/foldrun-io/foldrun-core/commit/3860223))
- fix(ask): an earlier attempt's wait does not lengthen this one's timeout: (FOL-654) ([ba05b95](https://github.com/foldrun-io/foldrun-core/commit/ba05b95))
- fix(ask): an ended attempt closes the questions it left unanswered (FOL-655) ([530f5bf](https://github.com/foldrun-io/foldrun-core/commit/530f5bf))
- fix(ask): a wait for a person's answer no longer counts against timeout: (FOL-654) ([844800a](https://github.com/foldrun-io/foldrun-core/commit/844800a))

## [37.3.0] — 2026-12-02

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `liveMcpServers` from `@foldrun/core`

### New in the public API

- `vendorKeySites` from `@foldrun/core`
- `grantStdioBound` from `@foldrun/core`
- `buildFlowRun` from `@foldrun/core`

- fix(egress): a stdio server's env-only bound secret is granted to its sites; hostless check narrowed ([0b6ee6e](https://github.com/foldrun-io/foldrun-core/commit/0b6ee6e))
- fix(egress): a remote MCP server with no absolute URL never carries a bound secret into the sandbox ([1260dc4](https://github.com/foldrun-io/foldrun-core/commit/1260dc4))
- fix(egress): site-bound secrets stay at their sites, in every path (fix-secret-binding-2) ([ee62d5e](https://github.com/foldrun-io/foldrun-core/commit/ee62d5e))
- fix(egress): a site-bound secret is filled only at its sites, and never crosses without a proxy ([66f2e51](https://github.com/foldrun-io/foldrun-core/commit/66f2e51))

### fix

- one transaction starts a shared turn; unknown outcome keeps the claim (FOL-690, Codex r2) ([c1f833b](https://github.com/foldrun-io/foldrun-core/commit/c1f833b))

## [37.2.0] — 2026-12-02

### New in the public API

- `liveMcpServers` from `@foldrun/core`
- `isRecipeValue` from `@foldrun/core`

- fix(mcp): an MCP server gets the live token, never a stored secret recipe ([2844189](https://github.com/foldrun-io/foldrun-core/commit/2844189))

## [37.1.1] — 2026-12-02

- fix(runner): a dependency floor in the runner's own package.json (FOL-670) (#262) ([fd3f68a](https://github.com/foldrun-io/foldrun-core/commit/fd3f68a))

## [37.1.0] — 2026-12-01

- feat(runner): one layer per browser engine in the base (FOL-405 follow-up) ([1253b7f](https://github.com/foldrun-io/foldrun-core/commit/1253b7f))

## [37.0.1] — 2026-12-01

- fix(runner): npm 11 in the runner OS image; npm 10 bundled cross-spawn 7.0.6 (CVE-2026-137199) ([eecb86e](https://github.com/foldrun-io/foldrun-core/commit/eecb86e))

### ci

- security gate header synced from foldrun-infra (no CircleCI mention) ([ce8c92f](https://github.com/foldrun-io/foldrun-core/commit/ce8c92f))

### test

- sandbox-size control tolerates a macOS with no profile limit (FOL-498) ([9dd91cd](https://github.com/foldrun-io/foldrun-core/commit/9dd91cd))

## [37.0.0] — 2026-12-01

### Breaking changes

- `FlowInfo` from `@foldrun/core` — signature changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `mcpConfig` from `@foldrun/core`
- `signatureHeaders` from `@foldrun/core`

### feat

- Standard Webhooks — outgoing webhooks signed to the spec, signature: standard (#253) ([4d619ad](https://github.com/foldrun-io/foldrun-core/commit/4d619ad))
- shared-agent turns get no secrets (FOL-550) (#254) ([fe8cadf](https://github.com/foldrun-io/foldrun-core/commit/fe8cadf))

## [36.0.0] — 2026-12-01

### Breaking changes

- `HookDelivery` from `@foldrun/core` — outcome changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `FlowInfo` from `@foldrun/core`

### New in the public API

- `@foldrun/core/door`
- `DoorRequest` from `@foldrun/core/door`
- `DoorResponse` from `@foldrun/core/door`
- `DoorAnswer` from `@foldrun/core/door`
- `DOOR_LIMITS` from `@foldrun/core/door`
- `DOOR_CONTENT_TYPES` from `@foldrun/core/door`
- `DOOR_FIXED_HEADERS` from `@foldrun/core/door`
- `doorBusy` from `@foldrun/core/door`
- `runDoorHook` from `@foldrun/core/door`
- `readAnswer` from `@foldrun/core/door`
- `runDoorHooks` from `@foldrun/core/door`
- `doorRequest` from `@foldrun/core/door`
- `DOOR_TIMEOUT` from `@foldrun/core/hooks`

### feat

- delivery hooks — customer code at a webhook's door (#251) ([66cdbdd](https://github.com/foldrun-io/foldrun-core/commit/66cdbdd))

## [35.9.0] — 2026-12-01

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `FlowInfo` from `@foldrun/core`
- `HookDef` from `@foldrun/core/hooks`

### New in the public API

- `holdRunInputBytes` from `@foldrun/core`

### feat

- webhook delivery: file, and secrets: on hooks (#249) ([7206682](https://github.com/foldrun-io/foldrun-core/commit/7206682))

## [35.8.1] — 2026-12-01

- feat(operator): session_send for a cloud job; fix(sandbox): a vanished nested repository is skipped (#247) ([cc84d78](https://github.com/foldrun-io/foldrun-core/commit/cc84d78))

## [35.8.0] — 2026-12-01

- feat(tool-titles): code_run is Run (FOL-303) (#245) ([f41aef8](https://github.com/foldrun-io/foldrun-core/commit/f41aef8))

## [35.7.0] — 2026-12-01

- fix(runner): the watchdog spares uvx/pipx MCP servers, long command lines and language servers; one kill at a time ([b11c303](https://github.com/foldrun-io/foldrun-core/commit/b11c303))
- feat(runner): a step's memory watchdog stops the largest command, not the step ([1d318b6](https://github.com/foldrun-io/foldrun-core/commit/1d318b6))
- feat(engine): each command's limits, the same on both loops ([6efffaa](https://github.com/foldrun-io/foldrun-core/commit/6efffaa))

## [35.6.1] — 2026-12-01

### deps

- cross-spawn 7.1.2 (GHSA-ghv9-86vm-4v8m, critical) (#241) ([fe2b986](https://github.com/foldrun-io/foldrun-core/commit/fe2b986))

## [35.6.0] — 2026-12-01

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RunEvent` from `@foldrun/core`
- `ToolTitle` from `@foldrun/core/tool-titles`
- `toolTitle` from `@foldrun/core/tool-titles`

### New in the public API

- `ToolMeta` from `@foldrun/core/tool-titles`
- `ResolvedTitle` from `@foldrun/core/tool-titles`
- `GrantTitle` from `@foldrun/core/tool-titles`
- `grantTitles` from `@foldrun/core/tool-titles`
- `DisplayRecord` from `@foldrun/core/tool-titles`
- `validDisplayName` from `@foldrun/core/tool-titles`
- `DisplayDeclared` from `@foldrun/core/tool-titles`
- `validDisplay` from `@foldrun/core/tool-titles`

- feat(tool-titles): one resolver contract {id, variant, params, hue}, declared names only, and a display on every recorded tool call (FOL-608) (#239) ([47abd74](https://github.com/foldrun-io/foldrun-core/commit/47abd74))

## [35.5.1] — 2026-12-01

- build(deps): bump the minor-and-patch group across 1 directory with 2 updates ([8925aa1](https://github.com/foldrun-io/foldrun-core/commit/8925aa1))

## [35.5.0] — 2026-11-30

- feat(engine): docs_read's allowed_libraries rides along to the gateway; foldrun_docs leaves the tool titles (FOL-628) ([56e633f](https://github.com/foldrun-io/foldrun-core/commit/56e633f))

## [35.4.0] — 2026-11-30

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RunSummary` from `@foldrun/core`
- `agentContext` from `@foldrun/core`

### New in the public API

- `compactionStepOf` from `@foldrun/core`
- `isCheckpointRun` from `@foldrun/core`
- `withoutGrants` from `@foldrun/core`
- `stepHookOpts` from `@foldrun/core`

- feat(conversation): compaction checkpoints — a summary turn that later turns start from, and automatic compaction instead of dropping old turns (#234) ([0d4c133](https://github.com/foldrun-io/foldrun-core/commit/0d4c133))

## [35.3.0] — 2026-11-30

- feat(engine): <area>_<verb>_<date> server tools pass as type and name (FOL-303) ([57514c4](https://github.com/foldrun-io/foldrun-core/commit/57514c4))
- fix(sandbox): no dotAll regex flag, web compiles core at ES2017 (FOL-623) ([2491ebc](https://github.com/foldrun-io/foldrun-core/commit/2491ebc))

## [35.2.0] — 2026-11-30

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `LocalSandbox` from `@foldrun/core/local-sandbox`

### New in the public API

- `WriteRefusal` from `@foldrun/core/local-sandbox`
- `WallRefusal` from `@foldrun/core/local-sandbox`
- `readRefusals` from `@foldrun/core/local-sandbox`

- feat(koder): a command the sandbox refused says so, from the sandbox's own record (FOL-620) (#231) ([5211d66](https://github.com/foldrun-io/foldrun-core/commit/5211d66))

## [35.1.1] — 2026-11-30

- docs(starter): the gallery skills comment points at foldrun gallery for the full list (FOL-621) ([ca2d7e1](https://github.com/foldrun-io/foldrun-core/commit/ca2d7e1))

## [35.1.0] — 2026-11-30

### New in the public API

- `compactDeny` from `@foldrun/core/local-sandbox`

- fix(koder): a folder of many repos no longer breaks the macOS sandbox (FOL-498) ([22c6283](https://github.com/foldrun-io/foldrun-core/commit/22c6283))

### test

- build fake keys at run time so the snapshot scan finds none ([5a4b035](https://github.com/foldrun-io/foldrun-core/commit/5a4b035))

## [35.0.0] — 2026-11-30

### Breaking changes

- `costOf` from `@foldrun/core` — parameter 2 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `TokenPrice` from `@foldrun/core`

### New in the public API

- `PromptTokenPrice` from `@foldrun/core`

- feat(pricing): a token price may carry a longer prompt's card; costOf prices each call on its own prompt's card (FOL-604) ([35f0f8d](https://github.com/foldrun-io/foldrun-core/commit/35f0f8d))

## [34.1.0] — 2026-11-30

### New in the public API

- `@foldrun/core/tool-titles`
- `ToolHue` from `@foldrun/core/tool-titles`
- `ToolPlace` from `@foldrun/core/tool-titles`
- `ToolRow` from `@foldrun/core/tool-titles`
- `TOOL_TITLES` from `@foldrun/core/tool-titles`
- `ToolTitle` from `@foldrun/core/tool-titles`
- `nameInWords` from `@foldrun/core/tool-titles`
- `toolRowsForGrant` from `@foldrun/core/tool-titles`
- `toolTitle` from `@foldrun/core/tool-titles`
- `ToolWhere` from `@foldrun/core/tool-titles`
- `toolPlace` from `@foldrun/core/tool-titles`
- `toolTag` from `@foldrun/core/tool-titles`

- feat(tool-titles): one table of every tool's title, colour group and place tag (FOL-608) ([58229ac](https://github.com/foldrun-io/foldrun-core/commit/58229ac))

## [34.0.1] — 2026-11-30

- test(data-import): the deep verify checks its own temp folder, not the shared one (FOL-605) ([09db650](https://github.com/foldrun-io/foldrun-core/commit/09db650))

## [34.0.0] — 2026-11-30

### Breaking changes

- `PlatformHooks` from `@foldrun/core` — enqueueFlowRun changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RunRecord` from `@foldrun/core`
- `createFlowRun` from `@foldrun/core`

- feat(runs): a run records which member pays for it; archived ledgers are sealed (FOL-595) ([725bbb4](https://github.com/foldrun-io/foldrun-core/commit/725bbb4))

## [33.6.0] — 2026-11-29

- feat(ops-log): fields for one gateway call's shape (FOL-581) ([c7ad183](https://github.com/foldrun-io/foldrun-core/commit/c7ad183))

## [33.5.0] — 2026-11-29

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`

- fix(cloud jobs): each snapshot run keeps its own patch, never via the shared outputs/ (FOL-496) (#221) ([6241c59](https://github.com/foldrun-io/foldrun-core/commit/6241c59))

## [33.4.0] — 2026-11-29

- feat(engine): any foldrun_<name>_<date> server tool is sent, as its type and name alone (FOL-519) ([5d01ac8](https://github.com/foldrun-io/foldrun-core/commit/5d01ac8))

## [33.3.0] — 2026-11-29

- feat(engine): canReadOpened gets a pass — one for all the files a Grep asks about, new for each Read (FOL-504) ([7672e41](https://github.com/foldrun-io/foldrun-core/commit/7672e41))

## [33.2.1] — 2026-11-29

- fix(engine): inside the walls, canReadOpened is asked of the descriptor read, not the path after (FOL-504) ([ff37c73](https://github.com/foldrun-io/foldrun-core/commit/ff37c73))

## [33.2.0] — 2026-11-29

### New in the public API

- `OpenedIdentity` from `@foldrun/core/engine-loop`

- feat(engine): canReadOpened — Read and Grep ask the caller about the file as it was opened (FOL-504) ([a950aea](https://github.com/foldrun-io/foldrun-core/commit/a950aea))

## [33.1.1] — 2026-11-29

- fix(data-import): carry the account shelf (account AGENTS.md + library/) as @library (FOL-517) ([425abc7](https://github.com/foldrun-io/foldrun-core/commit/425abc7))

## [33.1.0] — 2026-11-29

### New in the public API

- `globMatcher` from `@foldrun/core/engine-loop`
- `globProblem` from `@foldrun/core/engine-loop`

- feat(engine-loop): export the Grep/Glob file filter (globMatcher, globProblem) (FOL-491) ([ceafdbf](https://github.com/foldrun-io/foldrun-core/commit/ceafdbf))

## [33.0.1] — 2026-11-29

- fix(delegate): the message for a job that is no longer running says so, not that the worker restarted (FOL-457) (#213) ([7edc036](https://github.com/foldrun-io/foldrun-core/commit/7edc036))

## [33.0.0] — 2026-11-28

### Breaking changes

- `deleteRun` from `@foldrun/core` — parameter 4 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RunRecord` from `@foldrun/core`
- `RunSummary` from `@foldrun/core`
- `createFlowRun` from `@foldrun/core`

- feat(runs): a start's request id on the run record, its summary and the runs filter; deleteRun {undone} (FOL-482) ([512e529](https://github.com/foldrun-io/foldrun-core/commit/512e529))

## [32.2.0] — 2026-11-28

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`

### New in the public API

- `keepInterruptedCalls` from `@foldrun/core`

- fix(runs): a sub-agent step a restart cut off keeps its calls' tokens, and their cost when the door metered them (FOL-458) ([d3d29a7](https://github.com/foldrun-io/foldrun-core/commit/d3d29a7))
- fix(delegate): a worker restart re-attaches a running own-sandbox sub-agent instead of failing it (FOL-457) ([85cbc8a](https://github.com/foldrun-io/foldrun-core/commit/85cbc8a))
- fix(ci): a wrong attestations answer at registry.npmjs.org is checked through registry.npmjs.com ([bacb79d](https://github.com/foldrun-io/foldrun-core/commit/bacb79d))

## [32.1.4] — 2026-11-28

- fix(ci): the signature check keeps no shared cache, and says what a wrong registry answer is ([9ed7bf9](https://github.com/foldrun-io/foldrun-core/commit/9ed7bf9))

## [32.1.3] — 2026-11-28

- fix(ci): the pinned npm in a folder of the run's own, its bytes pinned ([5291d71](https://github.com/foldrun-io/foldrun-core/commit/5291d71))

## [32.1.2] — 2026-11-28

- fix(ci): verify registry signatures with a pinned npm that has the missing-key fix ([99ff622](https://github.com/foldrun-io/foldrun-core/commit/99ff622))

## [32.1.1] — 2026-11-28

- ci(security): ask the registry again on any answer that is not a verdict ([5a59bb3](https://github.com/foldrun-io/foldrun-core/commit/5a59bb3))

## [32.1.0] — 2026-11-27

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `PlatformHooks` from `@foldrun/core`

### New in the public API

- `priceWithoutCatalogue` from `@foldrun/core`
- `subagentPrices` from `@foldrun/core`

- fix(steps): a step on the platform's credential is priced from the platform's price list (FOL-460) ([8b28351](https://github.com/foldrun-io/foldrun-core/commit/8b28351))

## [32.0.2] — 2026-11-27

- fix(second): debate and review on the platform's operator door, and the prompt names only what was granted (FOL-444) ([e6a1819](https://github.com/foldrun-io/foldrun-core/commit/e6a1819))

## [32.0.1] — 2026-11-27

- docs(starter): the guide foldrun init writes names FOLDRUN_STEP_ATTEMPT_ID and FOLDRUN_FAIL_RUN_FILE (FOL-449, FOL-450) ([a455ea9](https://github.com/foldrun-io/foldrun-core/commit/a455ea9))

## [32.0.0] — 2026-11-27

### Breaking changes

- `buildSubagentSpecs` from `@foldrun/core` — parameter 1 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`

### New in the public API

- `FAIL_RUN_REASON_MAX` from `@foldrun/core`
- `runEndedByCheck` from `@foldrun/core`
- `secondSpentOf` from `@foldrun/core`
- `paidSecondRan` from `@foldrun/core`

- feat(second): tools: [debate, review] in cloud steps (FOL-444) ([8cecb17](https://github.com/foldrun-io/foldrun-core/commit/8cecb17))
- feat(verify): a shell check can end the whole run (FOL-450) ([25d353a](https://github.com/foldrun-io/foldrun-core/commit/25d353a))

## [31.0.0] — 2026-11-27

### Breaking changes

- `buildSubagentSpecs` from `@foldrun/core` — parameter 1 changed
- `agentContext` from `@foldrun/core` — parameter 4 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`

### New in the public API

- `ATTEMPT_ID_ENV` from `@foldrun/core`
- `withAttemptId` from `@foldrun/core`

- feat(steps): FOLDRUN_STEP_ATTEMPT_ID, new for each attempt of each step (FOL-449) ([73db257](https://github.com/foldrun-io/foldrun-core/commit/73db257))

## [30.1.0] — 2026-11-27

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`

### New in the public API

- `SECOND_MODEL_TOOLS` from `@foldrun/core`
- `SecondModelTool` from `@foldrun/core`
- `SECOND_MODEL_RE` from `@foldrun/core`
- `builtinToolNames` from `@foldrun/core`
- `linkedToolNames` from `@foldrun/core`
- `secondModelProblems` from `@foldrun/core`
- `SECOND_MODEL_TOOLS` from `@foldrun/core/tool-names`
- `SecondModelTool` from `@foldrun/core/tool-names`
- `SECOND_MODEL_RE` from `@foldrun/core/tool-names`
- `builtinToolNames` from `@foldrun/core/tool-names`
- `linkedToolNames` from `@foldrun/core/tool-names`
- `secondModelProblems` from `@foldrun/core/tool-names`
- `PROVIDER_NAME_ALIASES` from `@foldrun/core/model-names`
- `providerOfName` from `@foldrun/core/model-names`

- feat(delegate): a job ended for want of memory says why, and the next asks a size class up (FOL-438) ([97e0ba3](https://github.com/foldrun-io/foldrun-core/commit/97e0ba3))

### FOL-418

- second_model: and tools: [debate, review] (#197) ([ca39091](https://github.com/foldrun-io/foldrun-core/commit/ca39091))

## [30.0.0] — 2026-11-27

### Breaking changes

- `connectMcp` from `@foldrun/core/engine-mcp` — parameter 2 changed

- feat(engine): the caller's name as the User-Agent of remote MCP requests (FOL-415, Codex) ([228770d](https://github.com/foldrun-io/foldrun-core/commit/228770d))
- feat(engine): a caller's MCP client name, and a User-Agent with a comment (FOL-415) ([a900e01](https://github.com/foldrun-io/foldrun-core/commit/a900e01))

## [29.7.1] — 2026-11-26

- chore(hooks): hooks synced from foldrun-infra — CircleCI removed (FOL-404) ([a14b5ec](https://github.com/foldrun-io/foldrun-core/commit/a14b5ec))

## [29.7.0] — 2026-11-26

- feat(ops-log): country and reqBytes fields for gateway call lines ([9879c66](https://github.com/foldrun-io/foldrun-core/commit/9879c66))

## [29.6.1] — 2026-11-26

- test(local-sandbox): the git-cache test keeps its files in a folder of its own ([08feb80](https://github.com/foldrun-io/foldrun-core/commit/08feb80))

## [29.6.0] — 2026-11-26

### New in the public API

- `INSIDE_NODE_ENV` from `@foldrun/core/local-sandbox`
- `INSIDE_NO_PROXY_LINES` from `@foldrun/core/local-sandbox`

- fix(local-sandbox): [::1] kept off the proxy inside the walls; the FOL-353 test proves routing through the walls' proxy (Codex review) ([0dc7f55](https://github.com/foldrun-io/foldrun-core/commit/0dc7f55))
- fix(local-sandbox): Node's own fetch goes through the walls' proxy — NODE_USE_ENV_PROXY=1 inside, as the cloud sets it (FOL-353) ([d04ce12](https://github.com/foldrun-io/foldrun-core/commit/d04ce12))

## [29.5.1] — 2026-11-26

- fix(runner): the driver's last line reaches the log whole, and is kept in done.json (FOL-374) ([408d157](https://github.com/foldrun-io/foldrun-core/commit/408d157))

## [29.5.0] — 2026-11-26

- fix(local-sandbox): git folders the scan missed or refused — dangling .git links, bare repositories, linked worktrees (commondir), link loops (FOL-334) ([8d62a03](https://github.com/foldrun-io/foldrun-core/commit/8d62a03))
- feat(engine): jobs option — the caller's map of Bash background jobs, so a host can show them (FOL-343) ([b1cc6a2](https://github.com/foldrun-io/foldrun-core/commit/b1cc6a2))

## [29.4.0] — 2026-11-26

### New in the public API

- `MODEL_RUNTIME_ENV` from `@foldrun/core`
- `declaredEnv` from `@foldrun/core`

- feat(runner): the model process reserves every name it reads — ANTHROPIC_*, CLAUDE_*, OTEL_* and its request switches — in the sandbox and in-process alike (FOL-338) ([8b27eda](https://github.com/foldrun-io/foldrun-core/commit/8b27eda))

## [29.3.0] — 2026-11-26

- feat(ops-log): a beta field — a provider beta name the gateway did not send on (FOL-337) ([a34045e](https://github.com/foldrun-io/foldrun-core/commit/a34045e))

## [29.2.2] — 2026-11-26

- build(deps): Bump the minor-and-patch group across 1 directory with 2 updates (#153) ([1e7d254](https://github.com/foldrun-io/foldrun-core/commit/1e7d254))
- chore(deps): bump actions/create-github-app-token (#152) ([70e6a8e](https://github.com/foldrun-io/foldrun-core/commit/70e6a8e))

## [29.2.1] — 2026-11-25

- fix(local-sandbox): a project that is no git repository runs commands on Linux (FOL-333) ([7a4721f](https://github.com/foldrun-io/foldrun-core/commit/7a4721f))

## [29.2.0] — 2026-11-25

### New in the public API

- `apparmorHint` from `@foldrun/core/local-sandbox`

- fix(local-sandbox): the Ubuntu fix that works — a profile for bwrap alone, not Ubuntu's restrict profile (FOL-214, tried on 24.04) ([b5cede0](https://github.com/foldrun-io/foldrun-core/commit/b5cede0))

## [29.1.0] — 2026-11-25

### New in the public API

- `inContainer` from `@foldrun/core/local-sandbox`
- `CONTAINER_HINT` from `@foldrun/core/local-sandbox`

- fix(local-sandbox): the hint says what applies — install first; in a container, its runtime, not Ubuntu's AppArmor ([1c3c01f](https://github.com/foldrun-io/foldrun-core/commit/1c3c01f))

## [29.0.0] — 2026-11-25

### Breaking changes

- `ResourceRow` from `@foldrun/core/local-resources` — held changed

- feat(local-resources): "by priority" as a way a limit is held — CPU on macOS (FOL-240) ([8448a33](https://github.com/foldrun-io/foldrun-core/commit/8448a33))

## [28.2.0] — 2026-11-25

### New in the public API

- `serverToolsOf` from `@foldrun/core/engine-loop`
- `@foldrun/core/frontmatter-read`
- `frontmatterOf` from `@foldrun/core/frontmatter-read`

### feat

- engine-loop exports serverToolsOf — foldrun code checks the engine sends server tools from a public entry (FOL-304) ([52794b1](https://github.com/foldrun-io/foldrun-core/commit/52794b1))
- light entry points for foldrun code — step-limits (the class figures and resources:, re-exported by run-container) and frontmatter-read (public), so a laptop session reads an agent's ask without loading the container machinery (FOL-240) ([01a42b1](https://github.com/foldrun-io/foldrun-core/commit/01a42b1))

## [28.1.0] — 2026-11-25

### New in the public API

- `@foldrun/core/local-resources`
- `BudgetChoice` from `@foldrun/core/local-resources`
- `BUDGET_CHOICES` from `@foldrun/core/local-resources`
- `Computer` from `@foldrun/core/local-resources`
- `Budget` from `@foldrun/core/local-resources`
- `detectComputer` from `@foldrun/core/local-resources`
- `budgetFor` from `@foldrun/core/local-resources`
- `parseBudget` from `@foldrun/core/local-resources`
- `agentAsks` from `@foldrun/core/local-resources`
- `ResourceRow` from `@foldrun/core/local-resources`
- `resolveLocal` from `@foldrun/core/local-resources`
- `formatMi` from `@foldrun/core/local-resources`
- `formatCpu` from `@foldrun/core/local-resources`
- `SessionHold` from `@foldrun/core/local-resources`
- `recordHold` from `@foldrun/core/local-resources`
- `readHolds` from `@foldrun/core/local-resources`

### feat

- local-resources — this computer's CPU and memory, the budget a person chooses, what an agent's size:/resources: ask (the cloud's own resolveResources), the lower in force, and a record per open session (FOL-240 slice 1) ([3046298](https://github.com/foldrun-io/foldrun-core/commit/3046298))

### fix

- local-resources loads the cloud's resolver only when an agent's ask is read — an idle foldrun code session stays under its module ceiling (FOL-240) ([5b202ed](https://github.com/foldrun-io/foldrun-core/commit/5b202ed))
- a session's hold is written whole (renamed into place), never read half-written (Codex, FOL-240) ([c4060d4](https://github.com/foldrun-io/foldrun-core/commit/c4060d4))

## [28.0.0] — 2026-11-25

### Breaking changes

- on a Docker install, a step held to its list no longer starts with (224e304)
- `buildRequest` from `@foldrun/core/engine-loop` — parameter 1 changed

- feat(engine): server tools the gateway runs — serverTools sent first in tools (known web_search/web_fetch/web_browse types only), server_tool_use input parsed, the gateway's foldrun-server-tools announcement passed up once (FOL-304) ([74026c3](https://github.com/foldrun-io/foldrun-core/commit/74026c3))
- fix(run-container): a Docker step held to its network list gets its own network with no route out; a relay is its one way to the egress proxy (FOL-215) ([224e304](https://github.com/foldrun-io/foldrun-core/commit/224e304))

## [27.13.0] — 2026-11-25

### feat

- tools: [symbols] in a step — definitions and references by a language server in the step's own sandbox, confined to what the file tools may read (FOL-297) ([527387f](https://github.com/foldrun-io/foldrun-core/commit/527387f))

### fix

- symbols in a step — Go's read-only module cache made writable before the step's folder is removed (Codex, FOL-297) ([ef8b38a](https://github.com/foldrun-io/foldrun-core/commit/ef8b38a))
- symbols in a step — its own server folder per step, removed after; the read rule checked on the real file behind a link (Codex, FOL-297) ([bc57b4a](https://github.com/foldrun-io/foldrun-core/commit/bc57b4a))

## [27.12.0] — 2026-11-25

- fix(engine): Symbols checks each file again after reading it, and a stopped turn ends a server's wait (Codex, FOL-297) ([62c486c](https://github.com/foldrun-io/foldrun-core/commit/62c486c))
- fix(engine): Symbols reads bounded — head -c inside the walls, a regular file read to a limit outside them; a malformed settings request is answered, not thrown (Codex, FOL-297) ([3b79101](https://github.com/foldrun-io/foldrun-core/commit/3b79101))
- fix(engine): Symbols drops a server message that is not an object, and reads location text from regular files only (Codex, FOL-297) ([1da60a3](https://github.com/foldrun-io/foldrun-core/commit/1da60a3))
- fix(engine): Symbols reads nothing without a read rule and a place for its servers; a server's message is capped (Codex, FOL-297) ([b8b3ea8](https://github.com/foldrun-io/foldrun-core/commit/b8b3ea8))
- fix(engine): Symbols says a location from the folder whichever spelling of it the server used (FOL-297) ([0fd96cb](https://github.com/foldrun-io/foldrun-core/commit/0fd96cb))
- feat(engine): Symbols — definition and references from a language server (TypeScript 7 tsc --lsp, pyright, gopls), foldrun's pinned servers installed on first use into the client's tools folder, run only where programs run unasked; every location checked before it is shown (FOL-297) ([03c6daf](https://github.com/foldrun-io/foldrun-core/commit/03c6daf))

## [27.11.0] — 2026-11-25

- feat(egress): grant.network.deny — sites refused whatever the level, for a browse job's blocked domains (FOL-313) ([800147c](https://github.com/foldrun-io/foldrun-core/commit/800147c))

## [27.10.0] — 2026-11-25

### New in the public API

- `browseSettingsEnv` from `@foldrun/core`
- `checkBashInput` from `@foldrun/core`
- `browseSettingsEnv` from `@foldrun/core/providers`

- docs(engine): the put-back's window, said (FOL-294) ([b79f8c2](https://github.com/foldrun-io/foldrun-core/commit/b79f8c2))
- fix(engine): Edit edits — a file's growth capped, each file checked again just before its write, put back only while it holds this call's text (Codex, FOL-294) ([e6cc608](https://github.com/foldrun-io/foldrun-core/commit/e6cc608))
- feat(engine): Edit edits — one change across files, all or nothing; each file Read and unchanged, every match checked and the syntax guard run before any write, written files put back on a failed write; every file confined in the cloud (FOL-294) ([903fb4f](https://github.com/foldrun-io/foldrun-core/commit/903fb4f))
- fix(engine): Bash jobs — no write that carries on into the next (trailing \\, open quote), no more input past 1 MB unread (Codex, FOL-293) ([e5fad1a](https://github.com/foldrun-io/foldrun-core/commit/e5fad1a))
- fix(engine): Bash jobs — whole lines to a job in the cloud, a write the job never reads gives up after 5 s, stop ends the group after the shell exited, ids never reused (Codex, FOL-293) ([77733ed](https://github.com/foldrun-io/foldrun-core/commit/77733ed))
- feat(engine): Bash run_in_background — a job id at once, then job: read new output, stdin, wait, stop the group; ends with the step; stdin checked as a command is (FOL-293) ([ee06e47](https://github.com/foldrun-io/foldrun-core/commit/ee06e47))
- feat(providers): browseSettingsEnv — the web.browse block's defaults in one place, for the runner and a browser on a person's computer (FOL-267) ([06554e2](https://github.com/foldrun-io/foldrun-core/commit/06554e2))
- feat(egress): a lease for one job with no run — purpose browse-job, absolute expiresAt (FOL-313) ([6575883](https://github.com/foldrun-io/foldrun-core/commit/6575883))
- fix(agents): media: as-is — the text-first note leaves out the images to be looked at (FOL-268, Codex) ([4b9d9d3](https://github.com/foldrun-io/foldrun-core/commit/4b9d9d3))
- feat(agents): media: text | as-is — what an image handed to an agent becomes; as-is tells the step to look at its images itself (FOL-268) ([08c98f9](https://github.com/foldrun-io/foldrun-core/commit/08c98f9))

## [27.9.0] — 2026-11-25

- fix(engine): a large image told from its header, a damaged or oversized image refused, prompt images checked (FOL-295, FOL-268, Codex) ([c4d1a73](https://github.com/foldrun-io/foldrun-core/commit/c4d1a73))
- feat(engine): Read shows an image to the model (FOL-295); the person's images go with the prompt (images option, FOL-268) ([1b29fad](https://github.com/foldrun-io/foldrun-core/commit/1b29fad))

## [27.8.2] — 2026-11-25

### test

- the looping job may print before the shell's own line (flaky in the dev gate) ([5d81bec](https://github.com/foldrun-io/foldrun-core/commit/5d81bec))

## [27.8.1] — 2026-11-25

- fix(edit-check): type the checker's environment as foldrun-web's typecheck reads it ([6d2bb67](https://github.com/foldrun-io/foldrun-core/commit/6d2bb67))

## [27.8.0] — 2026-11-25

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `openLocalSandbox` from `@foldrun/core/local-sandbox`

### New in the public API

- `AskSite` from `@foldrun/core/local-sandbox`

- fix(local-sandbox): askSite is a trailing argument, not a new member of the inline options (a widening, not a break) ([a487f2b](https://github.com/foldrun-io/foldrun-core/commit/a487f2b))
- docs(local-sandbox): a yes to a site holds for every handle of the same walls (FOL-312) ([0308d17](https://github.com/foldrun-io/foldrun-core/commit/0308d17))
- fix(local-sandbox): only the open that brings the walls up may install the asker (FOL-312, Codex) ([5138a1d](https://github.com/foldrun-io/foldrun-core/commit/5138a1d))
- fix(local-sandbox): the handle that brought the asker keeps it until it closes (FOL-312, Codex) ([fcfdae8](https://github.com/foldrun-io/foldrun-core/commit/fcfdae8))
- feat(local-sandbox): askSite — a site not on the list is asked about while the command runs, a yes lets that connection through (FOL-312) ([959ce0c](https://github.com/foldrun-io/foldrun-core/commit/959ce0c))

## [27.7.0] — 2026-11-25

- fix(engine): syntax guard — JSX in .js let through unchecked; the newest system Python checks, its version named in a refusal (FOL-292, Codex) ([0e1e383](https://github.com/foldrun-io/foldrun-core/commit/0e1e383))
- fix(engine): syntax guard — tsconfig/jsconfig not judged (TypeScript reads them looser; FOL-297), line separators end a comment (FOL-292, Codex) ([7e7842e](https://github.com/foldrun-io/foldrun-core/commit/7e7842e))
- fix(engine): syntax guard — nested trailing commas, CR-ended comments and a BOM are accepted (FOL-292, Codex) ([7787732](https://github.com/foldrun-io/foldrun-core/commit/7787732))
- fix(engine): syntax guard — unclosed comments and {,} stay errors; Babel's JSON5 files not judged (FOL-292, Codex) ([0c1188d](https://github.com/foldrun-io/foldrun-core/commit/0c1188d))
- fix(engine): syntax guard — JSON held to comments-and-trailing-commas JSON except package.json, lock files and composer (FOL-292, Codex) ([5207a73](https://github.com/foldrun-io/foldrun-core/commit/5207a73))
- fix(engine): syntax guard — deno.json, biome.json, turbo.json, tslint.json, api-extractor allow comments (FOL-292, Codex) ([4c198b9](https://github.com/foldrun-io/foldrun-core/commit/4c198b9))
- fix(engine): syntax guard — the package scope stops at node_modules, as node's does (FOL-292, Codex) ([05a5f16](https://github.com/foldrun-io/foldrun-core/commit/05a5f16))
- fix(engine): syntax guard — inside the walls the nearest package.json is read there, so .js is checked in node's grammar (FOL-292, Codex) ([c5c2a12](https://github.com/foldrun-io/foldrun-core/commit/c5c2a12))
- fix(engine): syntax guard — bounded descriptor reads (head -c inside the walls), no package.json read inside the walls, no string sentinel (FOL-292, Codex) ([1fd3a3c](https://github.com/foldrun-io/foldrun-core/commit/1fd3a3c))
- fix(engine): syntax guard — package.json read through a non-blocking descriptor; Write reads the old file only when the new content fails, capped (FOL-292, Codex) ([f329eea](https://github.com/foldrun-io/foldrun-core/commit/f329eea))
- fix(engine): syntax guard — package.json read only as a plain file the walls allow; .js with no type accepts either grammar; empty JSON refused; a file removed meanwhile is not brought back (FOL-292, Codex) ([eb80bb5](https://github.com/foldrun-io/foldrun-core/commit/eb80bb5))
- feat(engine): Edit and Write refuse a change that would make a file that parses stop parsing (FOL-292) ([861514b](https://github.com/foldrun-io/foldrun-core/commit/861514b))

## [27.6.0] — 2026-11-24

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `gitProtected` from `@foldrun/core/local-sandbox`

### New in the public API

- `GitCache` from `@foldrun/core/local-sandbox`

- fix(local-sandbox): kept git answers — not kept when git cannot say where its config files are (older git); folders holding the top accepted as the person's (Codex round 30) ([87fd7d6](https://github.com/foldrun-io/foldrun-core/commit/87fd7d6))
- fix(local-sandbox): git's folder paths keep a trailing space (only its newline is taken off); work tree folders changed while asked are not kept (Codex round 29) ([b71c0da](https://github.com/foldrun-io/foldrun-core/commit/b71c0da))
- fix(local-sandbox): kept git answers — git's paths read whole (a name with a newline is never kept); git folders changed while asked are not kept (Codex round 28) ([c22ba9d](https://github.com/foldrun-io/foldrun-core/commit/c22ba9d))
- fix(local-sandbox): kept git answers — collection pinned to the probed repository (--git-dir/--work-tree); folders above stored from the lstat that passed the age check (Codex round 27) ([98d5437](https://github.com/foldrun-io/foldrun-core/commit/98d5437))
- fix(local-sandbox): kept git answers — not kept when a folder between the start and the top changed while asked (Codex round 26) ([f97d209](https://github.com/foldrun-io/foldrun-core/commit/f97d209))
- fix(local-sandbox): kept git answers — the top's .git pointer is watched too (Codex round 25) ([579caeb](https://github.com/foldrun-io/foldrun-core/commit/579caeb))
- fix(local-sandbox): kept git answers — program paths found not the project's are judged again on every hit, as a fresh answer would; git re-asked before an answer is kept (Codex round 24) ([c4ddaf8](https://github.com/foldrun-io/foldrun-core/commit/c4ddaf8))
- fix(local-sandbox): kept git answers — each folder of a looked-at path as written, before .. removes it (Codex round 23) ([479d7de](https://github.com/foldrun-io/foldrun-core/commit/479d7de))
- fix(local-sandbox): kept git answers — a folder's age and identity read from one lstat (Codex round 22) ([cdae1d3](https://github.com/foldrun-io/foldrun-core/commit/cdae1d3))
- fix(local-sandbox): kept git answers — keyed on the git program that answers; a folder above a looked-at path changed while asked is not trusted (Codex round 21) ([c964e38](https://github.com/foldrun-io/foldrun-core/commit/c964e38))
- fix(local-sandbox): kept git answers — which repository a folder is is asked of git on every launch; a path watched both ways gets both checks (Codex round 20) ([f6608e2](https://github.com/foldrun-io/foldrun-core/commit/f6608e2))
- fix(local-sandbox): kept git answers — a nearer repository made between the project and its top, and a folder above a looked-at program path made a link, are seen (Codex round 19) ([a51dede](https://github.com/foldrun-io/foldrun-core/commit/a51dede))
- fix(local-sandbox): kept git answers — never for a folder that is no repository, stat what links lead to, keep against the program paths looked at too (Codex round 18) ([f601a1e](https://github.com/foldrun-io/foldrun-core/commit/f601a1e))
- perf(local-sandbox): keep git's answers per repository for the sandbox's life, asked again when any file they came from changes (FOL-214 follow-up) ([9db9fb1](https://github.com/foldrun-io/foldrun-core/commit/9db9fb1))

## [27.5.1] — 2026-11-24

- fix(local-sandbox): folders read at the depth boundary count toward the folder cap (FOL-214, Codex round 17) ([fded4e0](https://github.com/foldrun-io/foldrun-core/commit/fded4e0))
- fix(local-sandbox): search every folder again, node_modules included — the depth cap of 64 is the fix, the package-root shortcut left repositories unseen (FOL-214, Codex round 16) ([8bc6796](https://github.com/foldrun-io/foldrun-core/commit/8bc6796))
- fix(local-sandbox): pnpm's store searched; one folder count for the whole search (FOL-214, Codex round 15) ([8d0fe76](https://github.com/foldrun-io/foldrun-core/commit/8d0fe76))
- fix(local-sandbox): the depth cap is 64, not 10 — a Next.js project's .next was refused; package roots only in node_modules (nested ones too), caches searched in full; bare repositories inside an unread .git are asked about (FOL-214, Codex round 14) ([ed7612b](https://github.com/foldrun-io/foldrun-core/commit/ed7612b))
- fix(local-sandbox): a deep node_modules no longer refuses the sandbox — package and build folders are searched at package roots; a .git git does not read as a repository is passed over (FOL-214) ([68475e1](https://github.com/foldrun-io/foldrun-core/commit/68475e1))

## [27.5.0] — 2026-11-24

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `LocalSandboxPolicy` from `@foldrun/core/local-sandbox`
- `LocalSandbox` from `@foldrun/core/local-sandbox`

### New in the public API

- `replyLineFor` from `@foldrun/core`
- `packageCacheEnv` from `@foldrun/core/local-sandbox`
- `cacheProblem` from `@foldrun/core/local-sandbox`

- fix(core): writable() on LocalSandbox and the sandbox's fetch for connectMcp are optional — added, not changed, so no major (FOL-222, FOL-271) ([4c2a0c2](https://github.com/foldrun-io/foldrun-core/commit/4c2a0c2))
- feat(conversation): turnsMore on a listed conversation whose count was capped; the names lock's remaining limit said (FOL-236, Codex round 12) ([c6ee606](https://github.com/foldrun-io/foldrun-core/commit/c6ee606))
- fix(conversation): a names write whose lock another writer took over is refused, not written over theirs; proxy-fetch.ts in the raw-fetch list (FOL-264, FOL-222, Codex round 11) ([ba4549d](https://github.com/foldrun-io/foldrun-core/commit/ba4549d))
- fix(conversation): conversation names on files are written under a lock — two renames at once both stay (FOL-264, Codex round 10) ([f0ff8c6](https://github.com/foldrun-io/foldrun-core/commit/f0ff8c6))
- feat(conversation): a conversation has a name, kept with the project by its key; listSessions shows it (FOL-264) ([5fc0d70](https://github.com/foldrun-io/foldrun-core/commit/5fc0d70))
- fix(proxy-fetch): 205 and other bodiless statuses, a Response that cannot be made, no listener left on the caller's signal; feat(conversation): listSessions (FOL-222, FOL-236) ([49ab21b](https://github.com/foldrun-io/foldrun-core/commit/49ab21b))
- feat(local-sandbox): a remote MCP server (HTTP or SSE) inside the walls goes through their site proxy (FOL-222) ([ee72693](https://github.com/foldrun-io/foldrun-core/commit/ee72693))
- fix(engine): Bash returns when the shell ends, even if a background job keeps its output open (FOL-273) ([eed3175](https://github.com/foldrun-io/foldrun-core/commit/eed3175))
- feat(runner): a Reply language line ahead of a person's message when language: is set (FOL-275) ([42e28ad](https://github.com/foldrun-io/foldrun-core/commit/42e28ad))
- fix(local-sandbox): a macOS access list that lets others write a folder on the cache's path is refused too ([46b392a](https://github.com/foldrun-io/foldrun-core/commit/46b392a))
- fix(local-sandbox): no folder others can write on a package cache's path, unless sticky ([9f268e8](https://github.com/foldrun-io/foldrun-core/commit/9f268e8))
- fix(local-sandbox): no link but the system's on a package cache's path, anywhere; no folder another user owns ([67e645d](https://github.com/foldrun-io/foldrun-core/commit/67e645d))
- fix(local-sandbox): the package cache is checked before it is writable — not in the project, not behind a link, counted for helpers (FOL-272, Codex) ([aeac82f](https://github.com/foldrun-io/foldrun-core/commit/aeac82f))
- feat(local-sandbox): a package cache per project, named to npm, yarn, pnpm, bun, pip, uv and go (FOL-272) ([08b1821](https://github.com/foldrun-io/foldrun-core/commit/08b1821))
- fix(local-sandbox): say what the walls do in plain words, list writable folders apart (FOL-271) ([bfc6e1d](https://github.com/foldrun-io/foldrun-core/commit/bfc6e1d))

### fix

- Bash's timeout stops at the shell's exit; reply language takes code out of the whole message before reading its end ([15c624a](https://github.com/foldrun-io/foldrun-core/commit/15c624a))
- reply language reads in linear time and keeps a question above an error line; Bash keeps reading a background job's output instead of closing it ([ce2d90b](https://github.com/foldrun-io/foldrun-core/commit/ce2d90b))
- reply language passes over file names, pasted errors, negated and quoted asks, a rescuer's failure note; ACLs checked on root-owned folders too ([e0eb655](https://github.com/foldrun-io/foldrun-core/commit/e0eb655))

## [27.4.0] — 2026-11-24

### New in the public API

- `@foldrun/core/model-names`
- `EFFORT_LEVELS` from `@foldrun/core/model-names`
- `MODEL_TIERS` from `@foldrun/core/model-names`
- `Tier` from `@foldrun/core/model-names`
- `resolveTier` from `@foldrun/core/model-names`
- `resolveModel` from `@foldrun/core/model-names`
- `Effort` from `@foldrun/core/model-names`
- `resolveEffort` from `@foldrun/core/model-names`
- `isEffortWord` from `@foldrun/core/model-names`

- fix(core): re-export EFFORT_LEVELS from where it is defined, so the public surface reads it as the same const (FOL-265) ([21e28f6](https://github.com/foldrun-io/foldrun-core/commit/21e28f6))
- test(core): light-imports passes file URLs to the child, so a # or a drive letter in the path works (FOL-265, Codex) ([c6e3eab](https://github.com/foldrun-io/foldrun-core/commit/c6e3eab))
- feat(core): a turn loads what it uses — MCP only with a server, model words alone (FOL-265) ([a59a2b8](https://github.com/foldrun-io/foldrun-core/commit/a59a2b8))

## [27.3.0] — 2026-11-24

### New in the public API

- `takesEffort` from `@foldrun/core/engine-loop`
- `effortFor` from `@foldrun/core/engine-loop`
- `effortParam` from `@foldrun/core/engine-loop`
- `fitEffortFor` from `@foldrun/core/engine-loop`

- feat(engine): send the agent's effort as output_config.effort (FOL-256) ([2495171](https://github.com/foldrun-io/foldrun-core/commit/2495171))

## [27.2.0] — 2026-11-24

### New in the public API

- `showsThinking` from `@foldrun/core/engine-loop`
- `thinkingParam` from `@foldrun/core/engine-loop`

- fix(engine): keep buildRequest as it was — the thinking field is added by the turn ([da42ff6](https://github.com/foldrun-io/foldrun-core/commit/da42ff6))
- feat(engine): thinkingDisplay — ask the model for a summary of its thinking ([414f681](https://github.com/foldrun-io/foldrun-core/commit/414f681))

## [27.1.1] — 2026-11-24

- fix(language): a person is answered in the language they wrote in; language: is for what the agent produces ([e8a248e](https://github.com/foldrun-io/foldrun-core/commit/e8a248e))

## [27.1.0] — 2026-11-23

### New in the public API

- `@foldrun/core/engine-mcp`
- `grantedServer` from `@foldrun/core/engine-mcp`
- `McpSpec` from `@foldrun/core/engine-mcp`
- `ENGINE_MCP_FEATURES` from `@foldrun/core/engine-mcp`
- `checkMcpSpecs` from `@foldrun/core/engine-mcp`
- `McpConnection` from `@foldrun/core/engine-mcp`
- `shellLine` from `@foldrun/core/engine-mcp`
- `outcomeOf` from `@foldrun/core/engine-mcp`
- `connectMcp` from `@foldrun/core/engine-mcp`
- `treePids` from `@foldrun/core/local-sandbox`

- feat(engine-mcp): public for a host that keeps servers for a session; killOnClose, maxTools, redirect: error, kill() ([7fccc5d](https://github.com/foldrun-io/foldrun-core/commit/7fccc5d))
- fix(models): with own keys off, a no-plan account is told it needs a plan, not an API key ([1c57947](https://github.com/foldrun-io/foldrun-core/commit/1c57947))

## [27.0.0] — 2026-11-23

### Breaking changes

- `stepBillsTokens` from `@foldrun/core` — parameter 1 changed
- `billedTokenCost` from `@foldrun/core` — parameter 1 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepAttempt` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`
- `PlatformHooks` from `@foldrun/core`

- fix(model-env): a host job's lease reaches its model and nothing else ([a7bf3ca](https://github.com/foldrun-io/foldrun-core/commit/a7bf3ca))
- feat(supply): the door is the one meter for the operator's credential; host jobs through it ([131d86a](https://github.com/foldrun-io/foldrun-core/commit/131d86a))
- feat(supply): steps can call foldrun's one door instead of the provider's host ([2cfe1cf](https://github.com/foldrun-io/foldrun-core/commit/2cfe1cf))

## [26.0.0] — 2026-11-23

### Breaking changes

- `buildSubagentSpecs` from `@foldrun/core` — parameter 1 changed
- `PlatformHooks` from `@foldrun/core` — modelSupply changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `agentContext` from `@foldrun/core`

- feat(model): a step may name any model behind foldrun's proxy (provider/model) ([6b28e2b](https://github.com/foldrun-io/foldrun-core/commit/6b28e2b))

## [25.1.0] — 2026-11-23

- feat(engine): believe x-should-retry; name the caller in User-Agent ([a5f12e4](https://github.com/foldrun-io/foldrun-core/commit/a5f12e4))

## [25.0.1] — 2026-11-23

### chore

- old dev names out of tests and comments ([49cc02b](https://github.com/foldrun-io/foldrun-core/commit/49cc02b))

## [25.0.0] — 2026-11-23

### Breaking changes

- links core builds (webhooks, events, approvals, (9c727e2)

- feat(platform)!: platform links are /v1 — one URL format ([9c727e2](https://github.com/foldrun-io/foldrun-core/commit/9c727e2))

### feat

- accept an account's own Claude subscription token as a model key ([cabaaba](https://github.com/foldrun-io/foldrun-core/commit/cabaaba))

## [24.13.0] — 2026-11-22

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `PlatformHooks` from `@foldrun/core`
- `ScanOptions` from `@foldrun/core/scan`

### New in the public API

- `OWN_KEYS_OFF` from `@foldrun/core`
- `ownKeyBlockers` from `@foldrun/core`

- feat(models): own model keys can be switched off by the platform (ownModelKeys hook) — a provider: is refused at run, deploy and check (config/own-model-key), a stored key is never read ([37c5a02](https://github.com/foldrun-io/foldrun-core/commit/37c5a02))

## [24.12.0] — 2026-11-22

### New in the public API

- `@foldrun/core/local-sandbox`
- `DENY_READ` from `@foldrun/core/local-sandbox`
- `LAUNCHER` from `@foldrun/core/local-sandbox`
- `SandboxBackend` from `@foldrun/core/local-sandbox`
- `LocalSandboxPolicy` from `@foldrun/core/local-sandbox`
- `LocalSandbox` from `@foldrun/core/local-sandbox`
- `SandboxRefusal` from `@foldrun/core/local-sandbox`
- `isRefusal` from `@foldrun/core/local-sandbox`
- `realish` from `@foldrun/core/local-sandbox`
- `trustedPath` from `@foldrun/core/local-sandbox`
- `linkHops` from `@foldrun/core/local-sandbox`
- `chainOutside` from `@foldrun/core/local-sandbox`
- `helperFolder` from `@foldrun/core/local-sandbox`
- `gitProtected` from `@foldrun/core/local-sandbox`
- `shellWords` from `@foldrun/core/local-sandbox`
- `remoteHelper` from `@foldrun/core/local-sandbox`
- `fileRules` from `@foldrun/core/local-sandbox`
- `appArmorRestrictsUserns` from `@foldrun/core/local-sandbox`
- `APPARMOR_HINT` from `@foldrun/core/local-sandbox`
- `killTree` from `@foldrun/core/local-sandbox`
- `q` from `@foldrun/core/local-sandbox`
- `bareEnv` from `@foldrun/core/local-sandbox`
- `carry` from `@foldrun/core/local-sandbox`
- `openLocalSandbox` from `@foldrun/core/local-sandbox`

- test(local-sandbox): a merged-/usr /bin is /usr/bin in the trusted PATH ([3d2be8e](https://github.com/foldrun-io/foldrun-core/commit/3d2be8e))
- feat(local-sandbox): walls for runs on a person's own machine (FOL-214, part 1) ([37f5f29](https://github.com/foldrun-io/foldrun-core/commit/37f5f29))

### deps

- sandbox-runtime uses the root zod (4.6.7), not its own 3.25.76 ([3e6183d](https://github.com/foldrun-io/foldrun-core/commit/3e6183d))

## [24.11.0] — 2026-11-22

### New in the public API

- `agentDisk` from `@foldrun/core`

- feat(runtime): the runtime plan carries the most disk its agents may write ([aac3b71](https://github.com/foldrun-io/foldrun-core/commit/aac3b71))

## [24.10.0] — 2026-11-22

### New in the public API

- `ENGINE_FEATURES` from `@foldrun/core/engine-loop`

- feat(engine): steering — messages a person sends while the turn runs (FOL-213) ([6d6a2fd](https://github.com/foldrun-io/foldrun-core/commit/6d6a2fd))

## [24.9.1] — 2026-11-22

- chore(lint): drop unused parameters; shellcheck the env file source ([58ffc0f](https://github.com/foldrun-io/foldrun-core/commit/58ffc0f))

## [24.9.0] — 2026-11-22

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `buildRequest` from `@foldrun/core/engine-loop`

- feat(engine): compaction on foldrun's own loop, after Pi (FOL-213) ([9b35a19](https://github.com/foldrun-io/foldrun-core/commit/9b35a19))
- feat(engine): MCP servers on foldrun's own loop (FOL-213) ([9f0d03d](https://github.com/foldrun-io/foldrun-core/commit/9f0d03d))

## [24.8.1] — 2026-11-21

- fix(engine): what the Pi trial found, held on foldrun's own loop (FOL-213) ([81436bf](https://github.com/foldrun-io/foldrun-core/commit/81436bf))

## [24.8.0] — 2026-11-21

### New in the public API

- `UnfinishedReply` from `@foldrun/core`
- `endOf` from `@foldrun/core/engine-loop`

- fix(engine): only a reply the model ended itself is a finished step (FOL-211) ([e851022](https://github.com/foldrun-io/foldrun-core/commit/e851022))

## [24.7.2] — 2026-11-21

- fix(starter): the starter's agents ask for size: small ([b74ede3](https://github.com/foldrun-io/foldrun-core/commit/b74ede3))

## [24.7.1] — 2026-11-20

- fix(failure): an account with no model key is its own setting, not a platform error ([9b227d6](https://github.com/foldrun-io/foldrun-core/commit/9b227d6))

## [24.7.0] — 2026-11-19

- fix(engine): `**` stops at a line break, as the regular expression it replaced did (Codex) ([11bce54](https://github.com/foldrun-io/foldrun-core/commit/11bce54))
- fix(engine): globs are matched in bounded time, not as backtracking regular expressions ([bffdc62](https://github.com/foldrun-io/foldrun-core/commit/bffdc62))
- fix(engine): bound Glob's wildcards and the walk's folders; the Grep worker runs in ESM hosts ([7fbd773](https://github.com/foldrun-io/foldrun-core/commit/7fbd773))
- feat(engine): Grep matches in a worker with a time limit; extraTools for a host's own tools ([8f1b1ce](https://github.com/foldrun-io/foldrun-core/commit/8f1b1ce))

## [24.6.0] — 2026-11-19

- feat(engine): shellEnv — what the tools get, apart from the model's key ([6e5cf8f](https://github.com/foldrun-io/foldrun-core/commit/6e5cf8f))

## [24.5.0] — 2026-11-19

### New in the public API

- `@foldrun/core/engine-loop`
- `Engine` from `@foldrun/core/engine-loop`
- `buildRequest` from `@foldrun/core/engine-loop`
- `foldrunQuery` from `@foldrun/core/engine-loop`

- fix(engine): history's role is a string to the compiler too ([94d2a08](https://github.com/foldrun-io/foldrun-core/commit/94d2a08))
- feat(engine): the loop takes an earlier conversation, and is a public subpath ([9f7b541](https://github.com/foldrun-io/foldrun-core/commit/9f7b541))

## [24.4.2] — 2026-11-19

- fix(runner): a snapshot step speaks of the person's folder, not snapshot/ ([6fb0049](https://github.com/foldrun-io/foldrun-core/commit/6fb0049))

## [24.4.1] — 2026-11-19

- fix(flow-patterns): setFrontmatterScalar replaces the whole value ([8e15f1d](https://github.com/foldrun-io/foldrun-core/commit/8e15f1d))

## [24.4.0] — 2026-11-19

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RunRecord` from `@foldrun/core`
- `createFlowRun` from `@foldrun/core`

### New in the public API

- `newRunId` from `@foldrun/core`

- feat(conversation): session messages a turn includes, as data ([452e6f2](https://github.com/foldrun-io/foldrun-core/commit/452e6f2))

## [24.3.1] — 2026-11-18

- fix(ops-log): keep the model gateway's client and request-shape fields ([a0e159a](https://github.com/foldrun-io/foldrun-core/commit/a0e159a))

## [24.3.0] — 2026-11-17

- chore(hooks): pre-push links console/node_modules into the worktree it checks ([e36d7fe](https://github.com/foldrun-io/foldrun-core/commit/e36d7fe))
- fix(engine): the engine is the caller's choice, a call is checked just before it runs ([d779e84](https://github.com/foldrun-io/foldrun-core/commit/d779e84))
- Disable optional SDK traffic for evaluation judges ([89790a2](https://github.com/foldrun-io/foldrun-core/commit/89790a2))

### feat

- foldrun's own agent loop behind FOLDRUN_ENGINE, first slice ([4cfe01f](https://github.com/foldrun-io/foldrun-core/commit/4cfe01f))

## [24.2.3] — 2026-11-17

### fix

- messages say "project", not "workspace" ([c96f122](https://github.com/foldrun-io/foldrun-core/commit/c96f122))

## [24.2.2] — 2026-11-17

- chore(deps): bump @anthropic-ai/claude-agent-sdk (#126) ([88af409](https://github.com/foldrun-io/foldrun-core/commit/88af409))

## [24.2.1] — 2026-11-16

- ci(security): ask the registry again when it leaves out a signing key ([dc66777](https://github.com/foldrun-io/foldrun-core/commit/dc66777))

## [24.2.0] — 2026-11-16

### New in the public API

- `deployPathProblems` from `@foldrun/core`

- fix(deploy): a path that names no file, or is also a folder, is an issue, not an EISDIR ([a3d8960](https://github.com/foldrun-io/foldrun-core/commit/a3d8960))

## [24.1.1] — 2026-11-16

- test(sweeper): the test clock starts at the real time, not 8 Nov ([e22a111](https://github.com/foldrun-io/foldrun-core/commit/e22a111))

## [24.1.0] — 2026-11-15

- feat(model-supply): a run can go on the account's Claude subscription (via "login") ([0190ab7](https://github.com/foldrun-io/foldrun-core/commit/0190ab7))

## [24.0.0] — 2026-11-15

### Breaking changes

- `RefusedOutput` from `@foldrun/core` — reason changed

### fix

- open output files with O_NOFOLLOW and fstat instead of lstat then open ([3a7fc2a](https://github.com/foldrun-io/foldrun-core/commit/3a7fc2a))
- stored run events get the credential-pattern and private-key masking captured calls have ([60c96f9](https://github.com/foldrun-io/foldrun-core/commit/60c96f9))

## [23.4.0] — 2026-11-15

- feat(backfill): stream large outputs instead of reading them whole, cap one file at 32 GiB (FOL-126 M6) ([7a05790](https://github.com/foldrun-io/foldrun-core/commit/7a05790))

### fix

- mask the piece of a secret a cut leaves at the end of a text (S3) ([be8957d](https://github.com/foldrun-io/foldrun-core/commit/be8957d))

## [23.3.0] — 2026-11-15

- perf(mirror): skip the per-workspace head reads when allHeads says the copy is current ([fa8c8ca](https://github.com/foldrun-io/foldrun-core/commit/fa8c8ca))

## [23.2.0] — 2026-11-15

- feat(revisions): syncAllFromHeads says how many workspaces it looked at; the ops log keeps failed/removed/total ([13eed21](https://github.com/foldrun-io/foldrun-core/commit/13eed21))

## [23.1.3] — 2026-11-15

- chore(deps): bump hono from 4.13.13 to 4.13.18 ([cfcec40](https://github.com/foldrun-io/foldrun-core/commit/cfcec40))

## [23.1.2] — 2026-11-15

### ci

- a push to main whose checks passed deploys staging (sibling-push to foldrun-infra) ([ee9e930](https://github.com/foldrun-io/foldrun-core/commit/ee9e930))

## [23.1.1] — 2026-11-14

- test(path-safety): the disk probe never writes outside its own folder ([95dd2d0](https://github.com/foldrun-io/foldrun-core/commit/95dd2d0))

## [23.1.0] — 2026-11-14

### New in the public API

- `landsInside` from `@foldrun/core`
- `assertLandsInside` from `@foldrun/core`

### fix

- path safety — name clashes, 255-byte names, library/bundle links, proto-named outputs, test-writes (property tests) ([08457d8](https://github.com/foldrun-io/foldrun-core/commit/08457d8))

## [23.0.4] — 2026-11-13

- fix(revisions): the mirror's .mirror-tmp files are platform files, never published or listed (FOL-126) ([e761dd5](https://github.com/foldrun-io/foldrun-core/commit/e761dd5))
- fix(revisions): syncTenantFromHeads — one account's folders level with the heads, on demand ([df6dd5f](https://github.com/foldrun-io/foldrun-core/commit/df6dd5f))

### fix

- mask a secret's form-encoded and lower-case percent spellings in captured calls ([2a96535](https://github.com/foldrun-io/foldrun-core/commit/2a96535))
- on a pod's own disk a failed outputs publish or call write no longer falls back to the volume ([76e4afb](https://github.com/foldrun-io/foldrun-core/commit/76e4afb))
- tenantsWithRevisionState, for sweeps that must not remove an account with revision state (FOL-126) ([4bc58d8](https://github.com/foldrun-io/foldrun-core/commit/4bc58d8))
- do not publish a stale folder as the first revision of a workspace deleted on another pod ([fa92000](https://github.com/foldrun-io/foldrun-core/commit/fa92000))

## [23.0.3] — 2026-11-13

- fix(revisions, capture): a pod's own disk is not the truth; secrets masked when printed encoded ([86f4682](https://github.com/foldrun-io/foldrun-core/commit/86f4682))

## [23.0.2] — 2026-11-13

- test(revisions): the shared contract covers the account shelf's scope "@library" on every store ([fa7c37b](https://github.com/foldrun-io/foldrun-core/commit/fa7c37b))

## [23.0.1] — 2026-11-13

- chore(comments): the ops log's destination is CloudWatch Logs, not Grafana Cloud ([e8f2c6e](https://github.com/foldrun-io/foldrun-core/commit/e8f2c6e))

## [23.0.0] — 2026-11-13

### Breaking changes

- a step that makes more than 1,000 tool calls, or the same (4287dc2)

### New in the public API

- `DEFAULT_STEP_LIMITS` from `@foldrun/core/limits`
- `REFUSALS_BEFORE_STOP` from `@foldrun/core/limits`

- feat(limits)!: every step has default call limits, and a step refused 20 times is stopped ([4287dc2](https://github.com/foldrun-io/foldrun-core/commit/4287dc2))

### test

- two flaky core tests fixed at their cause (red CI) ([9b5b6f2](https://github.com/foldrun-io/foldrun-core/commit/9b5b6f2))

## [22.4.0] — 2026-11-13

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RevisionView` from `@foldrun/core`
- `RevisionView` from `@foldrun/core/history`

- feat(history): mirrored pods keep no local history; the account shelf's history is read from the store (FOL-126) ([eb0cbfb](https://github.com/foldrun-io/foldrun-core/commit/eb0cbfb))

## [22.3.0] — 2026-11-13

- feat(runs): a test run's diverted writes kept off the worker's disk (FOL-126) ([9d07118](https://github.com/foldrun-io/foldrun-core/commit/9d07118))
- fix(revisions): a blob that does not hash to its name is refused on every read; no file path in ops lines (FOL-126 security review) ([2761fed](https://github.com/foldrun-io/foldrun-core/commit/2761fed))

## [22.2.0] — 2026-11-13

- feat(revisions): the account shelf (account AGENTS.md + library/) as a scope of its own; backfillCall (FOL-126) ([1eb441e](https://github.com/foldrun-io/foldrun-core/commit/1eb441e))

## [22.1.0] — 2026-11-13

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `DiscoveredSkill` from `@foldrun/core`

### New in the public API

- `gallerySkillFile` from `@foldrun/core`
- `toolSites` from `@foldrun/core/network`
- `toolSiteProblems` from `@foldrun/core/network`

- feat(revisions): each pod's workspace folders as a copy of the heads (FOL-126) ([1239857](https://github.com/foldrun-io/foldrun-core/commit/1239857))

### feat

- a tool's network: field, and gallery skills named by skills: ([5be1bc5](https://github.com/foldrun-io/foldrun-core/commit/5be1bc5))

## [22.0.0] — 2026-11-13

### Breaking changes

- `writeCapturedCall` from `@foldrun/core` — it takes fewer parameters

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `registerRunRemovedHook` from `@foldrun/core`

- fix(calls): calls kept as rows on dev still read and go with their run; the blob path needs stepRuns (FOL-126) ([7e3ae10](https://github.com/foldrun-io/foldrun-core/commit/7e3ae10))
- Write a call once, at completion; release its pin with the run and the workspace ([1cd8d9d](https://github.com/foldrun-io/foldrun-core/commit/1cd8d9d))
- Keep captured tool calls in the blob store ([17c93cf](https://github.com/foldrun-io/foldrun-core/commit/17c93cf))
- Let more than one store hook on a deleted run: a named registry, each failure isolated ([078f1a2](https://github.com/foldrun-io/foldrun-core/commit/078f1a2))

## [21.2.0] — 2026-11-13

### New in the public API

- `vaultFileScopes` from `@foldrun/core`
- `vaultRecordOpens` from `@foldrun/core`

- feat(secrets): vaultFileScopes and vaultRecordOpens, for a fleet check of the vault (FOL-126) ([1a98e26](https://github.com/foldrun-io/foldrun-core/commit/1a98e26))
- test(secrets): vault contract — OAuth replace, lost races, refusing store, canary (FOL-126) ([a1185ea](https://github.com/foldrun-io/foldrun-core/commit/a1185ea))
- fix(secrets): a change a store runs again reports about the retry, not the first try (FOL-126) ([0a65d8c](https://github.com/foldrun-io/foldrun-core/commit/0a65d8c))

## [21.1.0] — 2026-11-12

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `writeCapturedCall` from `@foldrun/core`

- feat(records): a workspace's small state as rows, not files on the volume (FOL-126) ([c64ff9c](https://github.com/foldrun-io/foldrun-core/commit/c64ff9c))

## [21.0.0] — 2026-11-12

### Breaking changes

- `registerRunRemovedHook` from `@foldrun/core` — parameter 1 changed
- `registerRunDeletionListener` from `@foldrun/core` — parameter 1 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `registerTreeReader` from `@foldrun/core`
- `registerTreeReader` from `@foldrun/core/history`

- fix(platform): what the boot registers is one per process, not one per module copy (FOL-126) ([aee212d](https://github.com/foldrun-io/foldrun-core/commit/aee212d))
- fix(revisions): a head holds every file of the workspace, binaries too (FOL-126) ([da213d5](https://github.com/foldrun-io/foldrun-core/commit/da213d5))

## [20.3.0] — 2026-11-12

- feat(runtime): a marker for entries unpacked from a store, and the snapshot key in the system-install status (FOL-126) ([abd4aa7](https://github.com/foldrun-io/foldrun-core/commit/abd4aa7))

## [20.2.0] — 2026-11-12

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `VaultStore` from `@foldrun/core`

### New in the public API

- `vaultFilePath` from `@foldrun/core`
- `readVaultFile` from `@foldrun/core`

- feat(secrets): a store is told when a scope's file is written behind it; file helpers for the store ([49f477e](https://github.com/foldrun-io/foldrun-core/commit/49f477e))

## [20.1.0] — 2026-11-12

### New in the public API

- `SecretsFile` from `@foldrun/core`
- `VaultStore` from `@foldrun/core`
- `setVaultStore` from `@foldrun/core`

- feat(secrets): a vault scope can live in a platform store (FOL-126 phase 6, step 1) ([6b14a9f](https://github.com/foldrun-io/foldrun-core/commit/6b14a9f))

## [20.0.0] — 2026-11-12

### Breaking changes

- `listRunOutputs` from `@foldrun/core` is gone (it was never deprecated)
- `runOutputPath` from `@foldrun/core` is gone (it was never deprecated)

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RunRecord` from `@foldrun/core`
- `PlatformHooks` from `@foldrun/core`

### New in the public API

- `RefusedOutput` from `@foldrun/core`
- `registerRunRemovedHook` from `@foldrun/core`
- `listRunOutputsOnVolume` from `@foldrun/core`
- `runOutputPathOnVolume` from `@foldrun/core`
- `ExtractTextAsk` from `@foldrun/core`

- fix(step-state): a failed baseline read is an error; a write with the switch off drops the stale row ([970f36f](https://github.com/foldrun-io/foldrun-core/commit/970f36f))
- fix(run-outputs): review fixes — __proto__ names, pin release, move, streaming ([35911b9](https://github.com/foldrun-io/foldrun-core/commit/35911b9))
- test(revisions): space the journal test's writes a few ms apart ([8e7dabc](https://github.com/foldrun-io/foldrun-core/commit/8e7dabc))
- fix(input-text): the budget timer keeps the process alive while it is awaited ([c44d4b6](https://github.com/foldrun-io/foldrun-core/commit/c44d4b6))
- feat(text): built-in `text` tool (extract_text) and text beside media run inputs ([c0e859e](https://github.com/foldrun-io/foldrun-core/commit/c0e859e))
- fix(ops-log): one boundary per process, shared by every copy of the module ([0c06603](https://github.com/foldrun-io/foldrun-core/commit/0c06603))
- feat(ops-log): user, key, requestId and surface fields — who a refusal was for ([fe2b975](https://github.com/foldrun-io/foldrun-core/commit/fe2b975))
- Archive run outputs through the store ([29bfce4](https://github.com/foldrun-io/foldrun-core/commit/29bfce4))
- Publish run outputs to the blob store ([747c989](https://github.com/foldrun-io/foldrun-core/commit/747c989))
- Allow run-output manifests ([29d6a17](https://github.com/foldrun-io/foldrun-core/commit/29d6a17))
- Keep step state in rows when the database has them ([a531a88](https://github.com/foldrun-io/foldrun-core/commit/a531a88))

## [19.3.0] — 2026-11-11

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `s3Config` from `@foldrun/core`

### New in the public API

- `storeOrigin` from `@foldrun/core`

- feat(storage): storeOrigin() — the object store origin the presigned URLs use ([9dc2151](https://github.com/foldrun-io/foldrun-core/commit/9dc2151))

## [19.2.0] — 2026-11-11

- fix(data-import): refuse a linked projects/ home, read the whole history, real-path report check (review of #80) ([b6bec06](https://github.com/foldrun-io/foldrun-core/commit/b6bec06))
- fix(data-import): a repeated transition is a new import; projects/ wins; verify rereads the folder (review of #80) ([c823335](https://github.com/foldrun-io/foldrun-core/commit/c823335))
- Test importer on local stores ([8915284](https://github.com/foldrun-io/foldrun-core/commit/8915284))
- Add importer test fixture ([102abfc](https://github.com/foldrun-io/foldrun-core/commit/102abfc))
- Add workspace data importer ([733c96b](https://github.com/foldrun-io/foldrun-core/commit/733c96b))

## [19.1.0] — 2026-11-11

- feat(runner): an end customer's open runs, counted from the run records (FOL-168 phase 2) ([a0a0e7c](https://github.com/foldrun-io/foldrun-core/commit/a0a0e7c))

## [19.0.0] — 2026-11-11

### Breaking changes

- `toChatCompletions` from `@foldrun/core` — parameter 2 changed
- `toResponses` from `@foldrun/core` — parameter 2 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`
- `RunRecord` from `@foldrun/core`
- `RunSummary` from `@foldrun/core`
- `createFlowRun` from `@foldrun/core`
- `ProviderPreset` from `@foldrun/core`
- `TranslatorSpec` from `@foldrun/core`
- `PlatformHooks` from `@foldrun/core`
- `ProviderPreset` from `@foldrun/core/providers`

### New in the public API

- `TranslatorMedia` from `@foldrun/core`
- `NOT_SHOWN` from `@foldrun/core`
- `RUN_INPUTS_PREFIX` from `@foldrun/core`
- `isReservedPath` from `@foldrun/core`
- `assertNotReserved` from `@foldrun/core`
- `RunInputFile` from `@foldrun/core`
- `MissingInput` from `@foldrun/core`
- `resolveRunInputs` from `@foldrun/core`
- `holdRunInputs` from `@foldrun/core`
- `releaseRunInputs` from `@foldrun/core`
- `sweepHeldInputs` from `@foldrun/core`
- `stageRunInputs` from `@foldrun/core`

- feat(runner): an end customer's id on a run, carried to the egress lease (FOL-168) ([e5730f5](https://github.com/foldrun-io/foldrun-core/commit/e5730f5))
- feat(runner): inputs on a run — files staged into the step, held as they were; images and PDFs reach the model (FOL-163) ([861d978](https://github.com/foldrun-io/foldrun-core/commit/861d978))

## [18.5.0] — 2026-11-11

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`
- `RunRecord` from `@foldrun/core`
- `RunSummary` from `@foldrun/core`
- `createFlowRun` from `@foldrun/core`

- feat(runner): conversations — a run's context gives its first step the earlier turns (FOL-162) ([a88d85b](https://github.com/foldrun-io/foldrun-core/commit/a88d85b))

## [18.4.0] — 2026-11-11

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `sendPlainNotification` from `@foldrun/core`
- `sendPlainNotificationOutcome` from `@foldrun/core`

### New in the public API

- `unbindMcpHeaders` from `@foldrun/core`
- `mcpConfig` from `@foldrun/core`

- refactor(notify): question fields as a trailing optional argument, so the release is a minor (FOL-159) ([8f4d5b5](https://github.com/foldrun-io/foldrun-core/commit/8f4d5b5))
- fix(mcp): a site-bound secret in a remote MCP server's URL or headers never enters the sandbox (FOL-160) ([4820949](https://github.com/foldrun-io/foldrun-core/commit/4820949))
- feat(notify): a question's webhook says it is one; events: [asking] subscribes to questions alone (FOL-159) ([d9c219f](https://github.com/foldrun-io/foldrun-core/commit/d9c219f))

## [18.3.2] — 2026-11-11

- fix(scan): bidi marks keeping Latin in order in RTL text, and a Persian suffix after a Latin word, are spelling (cloudhost, 11 Nov 2026) ([a063de6](https://github.com/foldrun-io/foldrun-core/commit/a063de6))

## [18.3.1] — 2026-11-11

- fix(scan): a Persian half-space is spelling, not hidden text — joiners inside a word of a joining script, or an emoji sequence, are not flagged ([e17e05d](https://github.com/foldrun-io/foldrun-core/commit/e17e05d))

## [18.3.0] — 2026-11-10

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RunRecord` from `@foldrun/core`
- `createFlowRun` from `@foldrun/core`
- `PlatformHooks` from `@foldrun/core`

- Bump @anthropic-ai/claude-agent-sdk (#76) ([337dd66](https://github.com/foldrun-io/foldrun-core/commit/337dd66))
- build(deps): Bump softprops/action-gh-release (#75) ([d596a42](https://github.com/foldrun-io/foldrun-core/commit/d596a42))
- refactor(snapshot): additive shapes — createFlowRun takes snapshot as a trailing argument, holdsSnapshot is a platform hook ([287e717](https://github.com/foldrun-io/foldrun-core/commit/287e717))
- feat(scan): a foldrun key is a secret (secret/hardcoded, warn) — fr_api_/fr_gw_/fr_a2a_/fr_dep_ and mda_/mdk_ (FOL-154) ([d7824ff](https://github.com/foldrun-io/foldrun-core/commit/d7824ff))
- feat(snapshot): a run can carry a snapshot; only an executor that can hold one runs it (Part B3) ([84cc28f](https://github.com/foldrun-io/foldrun-core/commit/84cc28f))

## [18.2.0] — 2026-11-10

### New in the public API

- `uploadSecretFindings` from `@foldrun/core/scan`
- `@foldrun/core/snapshot-archive`
- `SnapshotEntry` from `@foldrun/core/snapshot-archive`
- `SnapshotLimits` from `@foldrun/core/snapshot-archive`
- `SNAPSHOT_LIMITS` from `@foldrun/core/snapshot-archive`
- `SnapshotRefused` from `@foldrun/core/snapshot-archive`
- `snapshotPathProblem` from `@foldrun/core/snapshot-archive`
- `packSnapshot` from `@foldrun/core/snapshot-archive`
- `unpackSnapshot` from `@foldrun/core/snapshot-archive`

- feat(snapshot-archive): a strict, deterministic archive for folders sent to foldrun (Part B3) ([3d6e3f0](https://github.com/foldrun-io/foldrun-core/commit/3d6e3f0))
- feat(scan): uploadSecretFindings — secrets in files about to leave the machine, with nothing the files can turn off ([943c309](https://github.com/foldrun-io/foldrun-core/commit/943c309))

## [18.1.0] — 2026-11-10

- feat(model-supply): Z.ai GLM, Alibaba Qwen, MiniMax and Xiaomi MiMo as foldrun's models ([9418a0b](https://github.com/foldrun-io/foldrun-core/commit/9418a0b))

## [18.0.1] — 2026-11-10

- fix(translator): a failed or cut-off Responses stream ends in an error, not a normal stop ([b00c260](https://github.com/foldrun-io/foldrun-core/commit/b00c260))

## [18.0.0] — 2026-11-09

### Breaking changes

- `RevisionView` from `@foldrun/core` — list changed
- `RevisionView` from `@foldrun/core/history` — list changed

- fix(blobs): multipart checks the whole object's sha256; every s3 request has a deadline (FOL-152) ([7e937cc](https://github.com/foldrun-io/foldrun-core/commit/7e937cc))
- fix(blobs): an empty object downloads; a failed cache fill leaves no temp file (FOL-152) ([30560b2](https://github.com/foldrun-io/foldrun-core/commit/30560b2))
- fix(sweeper): stop on an unreadable new manifest, charge the shared budget from the report (FOL-152) ([5011f1e](https://github.com/foldrun-io/foldrun-core/commit/5011f1e))
- fix(revisions): partial retries, whole snapshots, all of history, reads that match ifMatch (FOL-152) ([3d5df5d](https://github.com/foldrun-io/foldrun-core/commit/3d5df5d))

## [17.4.0] — 2026-11-09

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `PlatformHooks` from `@foldrun/core`
- `resolveRevision` from `@foldrun/core`
- `listRevisions` from `@foldrun/core`
- `resolveRevision` from `@foldrun/core/history`
- `listRevisions` from `@foldrun/core/history`

### New in the public API

- `deleteWorkspaceAsync` from `@foldrun/core`
- `renameWorkspaceAsync` from `@foldrun/core`
- `readRunAsync` from `@foldrun/core`
- `writeRunAsync` from `@foldrun/core`
- `runStamp` from `@foldrun/core`
- `runUpdatedMs` from `@foldrun/core`
- `readRunText` from `@foldrun/core`
- `runsStartedSince` from `@foldrun/core`
- `liveRunsAsync` from `@foldrun/core`
- `listRunSummariesAsync` from `@foldrun/core`
- `currentTree` from `@foldrun/core`
- `registerJournal` from `@foldrun/core`
- `registerWorkspaceGone` from `@foldrun/core`
- `workspaceGone` from `@foldrun/core`
- `WorkspaceLifecycle` from `@foldrun/core`
- `registerWorkspaceLifecycle` from `@foldrun/core`
- `workspaceLifecycle` from `@foldrun/core`
- `workspaceMoved` from `@foldrun/core`
- `hasSnapshotLocal` from `@foldrun/core`
- `snapshotAtLocal` from `@foldrun/core`
- `headRevisionLocal` from `@foldrun/core`
- `ensureBaselineLocal` from `@foldrun/core`
- `resolveRevisionLocal` from `@foldrun/core`
- `listRevisionsLocal` from `@foldrun/core`
- `readRevisionLocal` from `@foldrun/core`
- `changedPathsBetweenLocal` from `@foldrun/core`
- `latestRevisionIdLocal` from `@foldrun/core`
- `RevisionView` from `@foldrun/core`
- `registerRevisionView` from `@foldrun/core`
- `listRevisionsRestorable` from `@foldrun/core`
- `S3Config` from `@foldrun/core`
- `S3StreamBody` from `@foldrun/core`
- `S3RequestOptions` from `@foldrun/core`
- `s3Request` from `@foldrun/core`
- `withFileStoreLock` from `@foldrun/core`
- `withFileLock` from `@foldrun/core`
- `currentTree` from `@foldrun/core/history`
- `registerJournal` from `@foldrun/core/history`
- `registerWorkspaceGone` from `@foldrun/core/history`
- `workspaceGone` from `@foldrun/core/history`
- …and 16 more

- fix(revisions): a mark set while a repair publishes survives it (FOL-126) ([34dd1a9](https://github.com/foldrun-io/foldrun-core/commit/34dd1a9))
- fix(revisions): reconcile reads the heads before the folder, keeps its mark until it publishes, and keys its op id on the heads (FOL-126) ([bd544bf](https://github.com/foldrun-io/foldrun-core/commit/bd544bf))
- Test sweeper and orphans ([4b00799](https://github.com/foldrun-io/foldrun-core/commit/4b00799))
- Test guard and store queries ([80cb84f](https://github.com/foldrun-io/foldrun-core/commit/80cb84f))
- Guard commits, clean orphans ([982ab82](https://github.com/foldrun-io/foldrun-core/commit/982ab82))
- Add blob sweeper ([3ae7166](https://github.com/foldrun-io/foldrun-core/commit/3ae7166))
- List objects in stores ([e8ca067](https://github.com/foldrun-io/foldrun-core/commit/e8ca067))
- Pins list live refs ([60455e0](https://github.com/foldrun-io/foldrun-core/commit/60455e0))
- Commit guard and gone result ([4859d3d](https://github.com/foldrun-io/foldrun-core/commit/4859d3d))
- Test pinned base, retention ([6e81140](https://github.com/foldrun-io/foldrun-core/commit/6e81140))
- Pin run base at stage-in ([b5c002b](https://github.com/foldrun-io/foldrun-core/commit/b5c002b))
- Add state retention ([15657a3](https://github.com/foldrun-io/foldrun-core/commit/15657a3))
- Test delete and rename ([0e9df49](https://github.com/foldrun-io/foldrun-core/commit/0e9df49))
- History follows delete and rename ([33bff57](https://github.com/foldrun-io/foldrun-core/commit/33bff57))
- Async delete and rename ([2a4d9ce](https://github.com/foldrun-io/foldrun-core/commit/2a4d9ce))
- Journal store move ([1a8a86f](https://github.com/foldrun-io/foldrun-core/commit/1a8a86f))
- Pins beyond revisions, purge tenant ([3599ca0](https://github.com/foldrun-io/foldrun-core/commit/3599ca0))
- Add drop move prune ([e332db0](https://github.com/foldrun-io/foldrun-core/commit/e332db0))
- Test step outputs and journal ([4100e72](https://github.com/foldrun-io/foldrun-core/commit/4100e72))
- Test async run write ([ab8a24e](https://github.com/foldrun-io/foldrun-core/commit/ab8a24e))
- Add async run write ([5391934](https://github.com/foldrun-io/foldrun-core/commit/5391934))
- Record step outputs as revision ([1b925d4](https://github.com/foldrun-io/foldrun-core/commit/1b925d4))
- Clear journal on workspace delete ([d415c24](https://github.com/foldrun-io/foldrun-core/commit/d415c24))
- Journal through a store ([09929cb](https://github.com/foldrun-io/foldrun-core/commit/09929cb))
- Add journal store seam ([c0b9bc0](https://github.com/foldrun-io/foldrun-core/commit/c0b9bc0))
- Async reads on records port ([b326b2d](https://github.com/foldrun-io/foldrun-core/commit/b326b2d))
- History from revisions, async ([74cd983](https://github.com/foldrun-io/foldrun-core/commit/74cd983))
- Durable revision journal and reconcile ([084d283](https://github.com/foldrun-io/foldrun-core/commit/084d283))
- Let publish carry restoredFrom ([e764454](https://github.com/foldrun-io/foldrun-core/commit/e764454))
- Add blob benchmark script ([41ffa5d](https://github.com/foldrun-io/foldrun-core/commit/41ffa5d))
- Run contract suite on MinIO ([151a424](https://github.com/foldrun-io/foldrun-core/commit/151a424))
- Add MinIO s3 driver tests ([0e8c12e](https://github.com/foldrun-io/foldrun-core/commit/0e8c12e))
- Add node-local blob cache ([4492cc3](https://github.com/foldrun-io/foldrun-core/commit/4492cc3))
- Wire s3 driver into blob store ([3cf6a80](https://github.com/foldrun-io/foldrun-core/commit/3cf6a80))
- Add s3 blob store driver ([07ae959](https://github.com/foldrun-io/foldrun-core/commit/07ae959))
- Add blob types and errors ([6447eb0](https://github.com/foldrun-io/foldrun-core/commit/6447eb0))
- Add S3 streaming and query hooks ([de09561](https://github.com/foldrun-io/foldrun-core/commit/de09561))
- Test workspace revisions ([56fd05e](https://github.com/foldrun-io/foldrun-core/commit/56fd05e))
- Add revision journal and history reads ([ed73476](https://github.com/foldrun-io/foldrun-core/commit/ed73476))
- Serve files-mode workspaces from files ([d8be17d](https://github.com/foldrun-io/foldrun-core/commit/d8be17d))
- Add records contract tests ([1ac86d1](https://github.com/foldrun-io/foldrun-core/commit/1ac86d1))
- Route storage index through port ([20c132c](https://github.com/foldrun-io/foldrun-core/commit/20c132c))
- Route trigger log through port ([d9de637](https://github.com/foldrun-io/foldrun-core/commit/d9de637))
- Route runs through records port ([25ee555](https://github.com/foldrun-io/foldrun-core/commit/25ee555))
- Add records port seam ([5a2e9ef](https://github.com/foldrun-io/foldrun-core/commit/5a2e9ef))
- Fix ops-log frames path check ([a5c3795](https://github.com/foldrun-io/foldrun-core/commit/a5c3795))
- Add revision contract tests ([dc0c980](https://github.com/foldrun-io/foldrun-core/commit/dc0c980))
- Add blob and revision stores ([40abd2d](https://github.com/foldrun-io/foldrun-core/commit/40abd2d))
- Add manifest and publish ([ad43fb9](https://github.com/foldrun-io/foldrun-core/commit/ad43fb9))
- Lock file index writers ([db88d2c](https://github.com/foldrun-io/foldrun-core/commit/db88d2c))

## [17.3.0] — 2026-11-08

- feat(browse): a held vendor browser through foldrun's vendor door — admission (FOL-145) ([dd599e2](https://github.com/foldrun-io/foldrun-core/commit/dd599e2))
- feat(egress): grant.vendorDoor — a held vendor browser's door (FOL-145) ([1a305bd](https://github.com/foldrun-io/foldrun-core/commit/1a305bd))

## [17.2.0] — 2026-11-08

- feat(runner): certutil in the full image — a held Firefox trusts the egress CA (FOL-144) ([898c0dc](https://github.com/foldrun-io/foldrun-core/commit/898c0dc))

## [17.1.1] — 2026-11-08

- fix(docs): every Settings → … names a tab or section that exists ([bae2351](https://github.com/foldrun-io/foldrun-core/commit/bae2351))

## [17.1.0] — 2026-11-07

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `ScanRule` from `@foldrun/core/scan`

- fix(check): check's own rules link to their section on the checks page ([9e3401c](https://github.com/foldrun-io/foldrun-core/commit/9e3401c))

## [17.0.1] — 2026-11-05

- fix(run-container): pack a script-free copy of the installed core ([3a46532](https://github.com/foldrun-io/foldrun-core/commit/3a46532))
- fix(step): the model process sends no nonessential traffic (FOL-49) ([e3efc7a](https://github.com/foldrun-io/foldrun-core/commit/e3efc7a))
- fix(container): the docker entry gives the job folder to root first — from a laptop every container step stopped at root-env.sh: Permission denied ([3a246a5](https://github.com/foldrun-io/foldrun-core/commit/3a246a5))
- fix(container): pack the installed core without its scripts — container steps from an installed CLI failed with "npm pack failed" and deleted the install's dist/ ([3e9782d](https://github.com/foldrun-io/foldrun-core/commit/3e9782d))

## [17.0.0] — 2026-11-05

### Breaking changes

- `AgentInfo` from `@foldrun/core` — network changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `PlatformHooks` from `@foldrun/core`

- docs(starter): a held step searches through the search door; name search at none (FOL-128) ([712b22b](https://github.com/foldrun-io/foldrun-core/commit/712b22b))
- refactor(search): drop an unused env-based helper that misread a model provider's search (FOL-128, Codex review) ([3a4714c](https://github.com/foldrun-io/foldrun-core/commit/3a4714c))
- feat(search): a step walled to its network: list searches through the proxy's search door (FOL-128) ([f16c077](https://github.com/foldrun-io/foldrun-core/commit/f16c077))
- feat(run-container): the runner's OS part is its own Dockerfile, buildable as a base image (FOL-50) ([6765025](https://github.com/foldrun-io/foldrun-core/commit/6765025))

## [16.0.0] — 2026-11-05

### Breaking changes

- span names in an exported trace change — run <flow> is (bf33b76)

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RunEvent` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`
- `deleteRun` from `@foldrun/core`
- `RunSummaryStep` from `@foldrun/core`
- `A2aPublication` from `@foldrun/core/a2a-publish`

### New in the public API

- `RunFailure` from `@foldrun/core`
- `@foldrun/core/a2a-reach`
- `AgentReach` from `@foldrun/core/a2a-reach`
- `ReachContext` from `@foldrun/core/a2a-reach`
- `agentReach` from `@foldrun/core/a2a-reach`
- `reachWidening` from `@foldrun/core/a2a-reach`
- `flowAgents` from `@foldrun/core/a2a-reach`
- `acceptedRisk` from `@foldrun/core/a2a-reach`
- `publishedFlow` from `@foldrun/core/a2a-reach`
- `SecretCodeExposure` from `@foldrun/core/a2a-reach`
- `secretCodeExposures` from `@foldrun/core/a2a-reach`
- `secretCodeSentence` from `@foldrun/core/a2a-reach`
- `TreeFile` from `@foldrun/core/a2a-reach`
- `A2aTree` from `@foldrun/core/a2a-reach`
- `a2aTree` from `@foldrun/core/a2a-reach`
- `flowSecretCode` from `@foldrun/core/a2a-reach`
- `A2aWriteEffect` from `@foldrun/core/a2a-reach`
- `a2aWriteEffect` from `@foldrun/core/a2a-reach`

- fix(browse): the hosted trace line no longer claims DNS either way (FOL-128) ([92de4de](https://github.com/foldrun-io/foldrun-core/commit/92de4de))
- feat(run-event): a run's wide event, its SLO outcome and its ops trace (FOL-122) ([0c644b4](https://github.com/foldrun-io/foldrun-core/commit/0c644b4))
- fix(run-container): root's start-up never holds the step's environment (FOL-130) ([50abb5d](https://github.com/foldrun-io/foldrun-core/commit/50abb5d))
- fix(runtime): read a snapshot's seal and base bounded (FOL-129, Codex review) ([1509d66](https://github.com/foldrun-io/foldrun-core/commit/1509d66))
- fix(runtime): seal system-package snapshots; root never trusts the agent's cache (FOL-129) ([5802389](https://github.com/foldrun-io/foldrun-core/commit/5802389))
- fix(a2a): install is every agent's — dropping its deny or plan mode widens (FOL-112, Codex review) ([a2eadf9](https://github.com/foldrun-io/foldrun-core/commit/a2eadf9))
- fix(runtime): apt snapshot generations per base under a stable key (FOL-50) ([b91f9c8](https://github.com/foldrun-io/foldrun-core/commit/b91f9c8))
- fix(a2a): reach matches the runner — scripts by spec, every named tool's secrets, folder-tool specs, web actions (FOL-112, Codex review) ([0071820](https://github.com/foldrun-io/foldrun-core/commit/0071820))
- fix(failure): the runs list says the same as the run page for budget and schema failures (FOL-124) ([ce173f3](https://github.com/foldrun-io/foldrun-core/commit/ce173f3))
- feat(failure): one customer-facing reason for a failed run (FOL-124) ([ddb7c61](https://github.com/foldrun-io/foldrun-core/commit/ddb7c61))
- fix(otel): no gen_ai.provider.name on a step retried on its fallback model (FOL-73) ([2ff1537](https://github.com/foldrun-io/foldrun-core/commit/2ff1537))
- fix(otel): the run's error.type is the step that failed it; a stop cancels the run, not earlier failures (FOL-73) ([50a99ed](https://github.com/foldrun-io/foldrun-core/commit/50a99ed))
- feat(otel)!: spans follow the OpenTelemetry GenAI semantic conventions (FOL-73) ([bf33b76](https://github.com/foldrun-io/foldrun-core/commit/bf33b76))
- feat(a2a): the answer is a way out — reach, widening and secret-and-code for published flows (FOL-112) ([aeb5888](https://github.com/foldrun-io/foldrun-core/commit/aeb5888))

### ci

- re-run cli, platform and web against core main when it passes (FOL-92) ([f1a0096](https://github.com/foldrun-io/foldrun-core/commit/f1a0096))

## [15.1.0] — 2026-11-05

- fix(ops-log): the guard sees a call with comments between its tokens; frames from the published package count (FOL-121) ([503e9d0](https://github.com/foldrun-io/foldrun-core/commit/503e9d0))
- feat(ops-log): no account content in a platform log line, by construction (FOL-121) ([0f461da](https://github.com/foldrun-io/foldrun-core/commit/0f461da))

## [15.0.0] — 2026-11-05

### Breaking changes

- `AgentInfo` from `@foldrun/core` — network changed
- `PlatformHooks` from `@foldrun/core` — rollbackTrigger changed

- feat(network): hold a browsing step to its network: list where the platform walls it (FOL-110 phase 3) ([eead367](https://github.com/foldrun-io/foldrun-core/commit/eead367))
- feat(triggers): queue-full outcome; rollbackTrigger takes the refusal's code (FOL-100) ([b9a14fd](https://github.com/foldrun-io/foldrun-core/commit/b9a14fd))

## [14.5.0] — 2026-11-05

- feat(startup): startupBreakdown, one overlap-aware reading of a step's start-up marks (FOL-74) ([980115b](https://github.com/foldrun-io/foldrun-core/commit/980115b))

## [14.4.0] — 2026-11-04

### New in the public API

- `assertDeletable` from `@foldrun/core`
- `SHAREABLE_KINDS` from `@foldrun/core`
- `moveToLibrary` from `@foldrun/core`

- feat(library): moveToLibrary — Move to shared in one call, all or nothing ([d1dc8eb](https://github.com/foldrun-io/foldrun-core/commit/d1dc8eb))

## [14.3.5] — 2026-11-04

- fix(approvals): a decision naming no step leaves wait: event steps waiting ([c79521e](https://github.com/foldrun-io/foldrun-core/commit/c79521e))

## [14.3.4] — 2026-11-04

- ci(release): retry GitHub 5xx; a failed merge hint no longer turns ci red ([7adae9e](https://github.com/foldrun-io/foldrun-core/commit/7adae9e))

## [14.3.3] — 2026-11-04

- chore(deps): bump @hono/node-server from 2.1.1 to 2.1.6 (#56) ([1e9bdad](https://github.com/foldrun-io/foldrun-core/commit/1e9bdad))

## [14.3.2] — 2026-11-04

- chore(deps): bump the minor-and-patch group across 1 directory with 2 updates (#40) ([efac52b](https://github.com/foldrun-io/foldrun-core/commit/efac52b))

## [14.3.1] — 2026-11-03

- ci(release): publish with npm provenance ([663417c](https://github.com/foldrun-io/foldrun-core/commit/663417c))

## [14.3.0] — 2026-11-03

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `AgentInfo` from `@foldrun/core`
- `FlowStep` from `@foldrun/core`
- `FlowInfo` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`
- `ScanOptions` from `@foldrun/core/scan`

### New in the public API

- `MAX_OUTPUT_TOKENS_CAP` from `@foldrun/core`
- `parseMaxOutputTokens` from `@foldrun/core`

- feat(format): max_output_tokens — the longest one model reply may be, on every provider; attribution only to Anthropic ([864d3a7](https://github.com/foldrun-io/foldrun-core/commit/864d3a7))

## [14.2.1] — 2026-11-03

- fix(models): what the e2e check found — Gemini's effort, no retry on the platform's refusals, the SDK's extras ([43df8f1](https://github.com/foldrun-io/foldrun-core/commit/43df8f1))

## [14.2.0] — 2026-11-03

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `ScanOptions` from `@foldrun/core/scan`

- feat(check): config/effort-fitted — an effort level the account's model does not have is warned, not refused ([3edd957](https://github.com/foldrun-io/foldrun-core/commit/3edd957))

## [14.1.0] — 2026-11-03

### New in the public API

- `MODEL_EFFORTS` from `@foldrun/core`
- `effortsOf` from `@foldrun/core`
- `fitEffort` from `@foldrun/core`

- feat(translator): each model is sent the effort levels it takes; images in tool results on Responses ([9a47bef](https://github.com/foldrun-io/foldrun-core/commit/9a47bef))

## [14.0.1] — 2026-11-03

- fix(models): each provider is sent what its API documents; OpenAI over the Responses API ([5926632](https://github.com/foldrun-io/foldrun-core/commit/5926632))

## [14.0.0] — 2026-11-03

### Breaking changes

- feat(model-supply): DeepSeek and Moonshot Kimi directly, in place of OpenRouter (c47e4d8)
- `toChatCompletions` from `@foldrun/core` — parameter 2 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `fromChatCompletion` from `@foldrun/core`

### New in the public API

- `ToolCallExtras` from `@foldrun/core`

- fix(translator): a tool call's provider extras go back with it — Gemini's thought signatures ([4552afa](https://github.com/foldrun-io/foldrun-core/commit/4552afa))
- feat(model-supply)!: DeepSeek and Moonshot Kimi directly, in place of OpenRouter ([c47e4d8](https://github.com/foldrun-io/foldrun-core/commit/c47e4d8))

## [13.1.1] — 2026-11-03

- docs(starter): the account AGENTS.md template names foldrun's models ([f767b89](https://github.com/foldrun-io/foldrun-core/commit/f767b89))

## [13.1.0] — 2026-11-03

- refactor(model-supply): the platform's provider keys are not environment variables ([0538f76](https://github.com/foldrun-io/foldrun-core/commit/0538f76))

## [13.0.0] — 2026-11-02

### Breaking changes

- `stepBillsTokens` from `@foldrun/core` — parameter 1 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepAttempt` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`
- `PlatformHooks` from `@foldrun/core`

### New in the public API

- `StepSupply` from `@foldrun/core`
- `supplyBillsTokens` from `@foldrun/core`
- `billedTokenCost` from `@foldrun/core`

- feat(runner): foldrun's models — a step on the platform's key, metered at the proxy ([f9002fe](https://github.com/foldrun-io/foldrun-core/commit/f9002fe))

## [12.2.0] — 2026-11-02

- feat(egress): supply grants and the provider table for foldrun's models ([341e9c6](https://github.com/foldrun-io/foldrun-core/commit/341e9c6))

## [12.1.0] — 2026-11-02

### New in the public API

- `stepBillsTokens` from `@foldrun/core`

- fix(runner): a fallback-only provider: block no longer runs free on the platform key ([fb9dac5](https://github.com/foldrun-io/foldrun-core/commit/fb9dac5))

## [12.0.3] — 2026-11-02

- chore(hooks): pre-push names where the suites run now (each repo's CI, the dev pipeline) ([e899b11](https://github.com/foldrun-io/foldrun-core/commit/e899b11))

## [12.0.2] — 2026-11-02

### ci

- one security gate in every repo (.githooks/security.sh) ([87769c2](https://github.com/foldrun-io/foldrun-core/commit/87769c2))

## [12.0.1] — 2026-11-02

- chore(hooks): foldrun.checksHost github — the suites run on GitHub CI ([3a7aa2b](https://github.com/foldrun-io/foldrun-core/commit/3a7aa2b))

## [12.0.0] — 2026-11-02

### Breaking changes

- `AgentInfo` from `@foldrun/core` — network changed
- `BrowserApi` from `@foldrun/core` — egress is new and required
- `BrowserApi` from `@foldrun/core/providers` — egress is new and required

- feat(network): say when a browsing step is not held to network: (FOL-110 phase 1) ([d684047](https://github.com/foldrun-io/foldrun-core/commit/d684047))

## [11.2.2] — 2026-11-01

- ci(hooks): box checks use a short TMPDIR and install nested packages ([aacb4c3](https://github.com/foldrun-io/foldrun-core/commit/aacb4c3))

## [11.2.1] — 2026-11-01

- ci(hooks): pre-push can run the repo checks on another machine (foldrun.checksHost) ([4c78348](https://github.com/foldrun-io/foldrun-core/commit/4c78348))

## [11.2.0] — 2026-11-01

### New in the public API

- `judgeSdkEnv` from `@foldrun/core`

- fix(evals): judges on an account's provider start with PATH and HOME; a dead model process answers one line (FOL-107) ([b5edc2b](https://github.com/foldrun-io/foldrun-core/commit/b5edc2b))

## [11.1.0] — 2026-11-01

### New in the public API

- `egressRefusal` from `@foldrun/core/a2a-client`

- fix(a2a): an egress-shaped 403's words stay behind the untrusted fence ([895900d](https://github.com/foldrun-io/foldrun-core/commit/895900d))
- fix(a2a): name the egress refusal for a remote, and log refused cards (FOL-114) ([d192065](https://github.com/foldrun-io/foldrun-core/commit/d192065))

## [11.0.0] — 2026-11-01

### Breaking changes

- `PlatformHooks` from `@foldrun/core` — fetchUntrusted changed
- `SecretKind` from `@foldrun/core` — its declaration changed
- `tokenCacheKey` from `@foldrun/core` — parameter 1 changed
- `tokenAuthProblem` from `@foldrun/core` — parameter 1 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `OAuth2Config` from `@foldrun/core`
- `TokenClient` from `@foldrun/core`

### New in the public API

- `TOKEN_EXCHANGE_GRANT` from `@foldrun/core`
- `TokenExchangeConfig` from `@foldrun/core`
- `setTokenExchangeSecret` from `@foldrun/core`
- `isTokenExchangeValue` from `@foldrun/core`
- `generateDpopKey` from `@foldrun/core`
- `dpopHtu` from `@foldrun/core`
- `dpopAth` from `@foldrun/core`
- `dpopProof` from `@foldrun/core`
- `dpopJkt` from `@foldrun/core`
- `noteDpopNonce` from `@foldrun/core`
- `dpopNonceFor` from `@foldrun/core`
- `wantsDpopNonce` from `@foldrun/core`

- feat(oauth): token exchange as a secret kind (part I) ([bd01a58](https://github.com/foldrun-io/foldrun-core/commit/bd01a58))
- feat(oauth): DPoP and mutual-TLS client auth — sender-constrained tokens (part H) ([0e0f454](https://github.com/foldrun-io/foldrun-core/commit/0e0f454))

## [10.1.0] — 2026-11-01

### New in the public API

- `DEVICE_GRANT` from `@foldrun/core`
- `DeviceStart` from `@foldrun/core`
- `startDeviceAuthorization` from `@foldrun/core`
- `DevicePoll` from `@foldrun/core`
- `pollDeviceToken` from `@foldrun/core`
- `waitForDeviceToken` from `@foldrun/core`

- feat(oauth): MCP client credentials marked supported (part G) ([c5b00f5](https://github.com/foldrun-io/foldrun-core/commit/c5b00f5))
- feat(oauth): device authorization — start, poll, wait (part F) ([0d32973](https://github.com/foldrun-io/foldrun-core/commit/0d32973))

## [10.0.0] — 2026-11-01

### Breaking changes

- `tokenAuthProblem` from `@foldrun/core` — parameter 1 changed
- `oauthTokenRequest` from `@foldrun/core` — parameter 3 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `OAuth2Config` from `@foldrun/core`
- `TokenClient` from `@foldrun/core`

### New in the public API

- `Jwk` from `@foldrun/core`
- `ASSERTION_TYPE` from `@foldrun/core`
- `ASSERTION_ALGS` from `@foldrun/core`
- `AssertionAlg` from `@foldrun/core`
- `ASSERTION_MAX_SECONDS` from `@foldrun/core`
- `algForKey` from `@foldrun/core`
- `readPrivateKey` from `@foldrun/core`
- `jwkThumbprint` from `@foldrun/core`
- `publicJwkOf` from `@foldrun/core`
- `generateClientKey` from `@foldrun/core`
- `AssertionSigner` from `@foldrun/core`
- `signClientAssertion` from `@foldrun/core`
- `assertionKeyProblem` from `@foldrun/core`
- `VerifiedAssertion` from `@foldrun/core`
- `verifyClientAssertion` from `@foldrun/core`

- feat(oauth): private_key_jwt — signed client assertions, sign and verify (part E) ([16557c9](https://github.com/foldrun-io/foldrun-core/commit/16557c9))

## [9.5.0] — 2026-11-01

- feat(oauth): one capability list for every kind of OAuth, and provider fixtures (part D) ([f102739](https://github.com/foldrun-io/foldrun-core/commit/f102739))

## [9.4.0] — 2026-11-01

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `OAuth2Config` from `@foldrun/core`
- `oauthTokenRequest` from `@foldrun/core`

### New in the public API

- `oauth2ValueAt` from `@foldrun/core`
- `oauthGrantSharedElsewhere` from `@foldrun/core`
- `OAuthRevokeResult` from `@foldrun/core`
- `revokeOAuth2Value` from `@foldrun/core`
- `OAuthServerMetadata` from `@foldrun/core`
- `DiscoveredClientConfig` from `@foldrun/core`
- `isSecureUrl` from `@foldrun/core`
- `metadataUrls` from `@foldrun/core`
- `issuerProblem` from `@foldrun/core`
- `fetchOAuthMetadata` from `@foldrun/core`
- `clientConfigFromMetadata` from `@foldrun/core`
- `pickTokenAuth` from `@foldrun/core`
- `discoverOAuth` from `@foldrun/core`

- feat(oauth): discovery from an issuer, revocation, PAR support (parts B, C) ([c6cad03](https://github.com/foldrun-io/foldrun-core/commit/c6cad03))

## [9.3.0] — 2026-11-01

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `OAuth2Config` from `@foldrun/core`

### New in the public API

- `TOKEN_AUTH_METHODS` from `@foldrun/core`
- `TokenAuth` from `@foldrun/core`
- `parseTokenAuth` from `@foldrun/core`
- `TokenClient` from `@foldrun/core`
- `tokenAuthProblem` from `@foldrun/core`
- `oauthTokenRequest` from `@foldrun/core`
- `TokenResponse` from `@foldrun/core`
- `readTokenResponse` from `@foldrun/core`

- feat(oauth): client_secret_basic, and one token request builder and reader ([cd1bd52](https://github.com/foldrun-io/foldrun-core/commit/cd1bd52))

## [9.2.1] — 2026-11-01

- docs(starter): name /v1/mcp and `foldrun mcp` in the account CLAUDE.md ([ca325d4](https://github.com/foldrun-io/foldrun-core/commit/ca325d4))

## [9.2.0] — 2026-11-01

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `AgentInfo` from `@foldrun/core`
- `FlowInfo` from `@foldrun/core`
- `RunRecord` from `@foldrun/core`
- `RunSummary` from `@foldrun/core`
- `createFlowRun` from `@foldrun/core`
- `subagentPrompt` from `@foldrun/core/subagents`

### New in the public API

- `stoppedByText` from `@foldrun/core`
- `lockFileExclusive` from `@foldrun/core`
- `materializeCurrent` from `@foldrun/core`
- `@foldrun/core/a2a-client`
- `A2A_PROTOCOL_VERSION` from `@foldrun/core/a2a-client`
- `A2A_VERSION_HEADER` from `@foldrun/core/a2a-client`
- `JSONRPC_BINDING` from `@foldrun/core/a2a-client`
- `TASK_STATES` from `@foldrun/core/a2a-client`
- `TaskState` from `@foldrun/core/a2a-client`
- `TERMINAL_STATES` from `@foldrun/core/a2a-client`
- `INTERRUPTED_STATES` from `@foldrun/core/a2a-client`
- `A2A_ERRORS` from `@foldrun/core/a2a-client`
- `MAX_CARD_BYTES` from `@foldrun/core/a2a-client`
- `MAX_REPLY_BYTES` from `@foldrun/core/a2a-client`
- `REQUEST_TIMEOUT_MS` from `@foldrun/core/a2a-client`
- `MAX_REPLY_TEXT` from `@foldrun/core/a2a-client`
- `stateWord` from `@foldrun/core/a2a-client`
- `A2APart` from `@foldrun/core/a2a-client`
- `A2AMessage` from `@foldrun/core/a2a-client`
- `A2ATask` from `@foldrun/core/a2a-client`
- `A2AConnection` from `@foldrun/core/a2a-client`
- `A2AEndpoint` from `@foldrun/core/a2a-client`
- `A2AError` from `@foldrun/core/a2a-client`
- `plainToken` from `@foldrun/core/a2a-client`
- `stripHidden` from `@foldrun/core/a2a-client`
- `routeFor` from `@foldrun/core/a2a-client`
- `validateCard` from `@foldrun/core/a2a-client`
- `fetchCard` from `@foldrun/core/a2a-client`
- `validateTask` from `@foldrun/core/a2a-client`
- `rpc` from `@foldrun/core/a2a-client`
- `SendResult` from `@foldrun/core/a2a-client`
- `OutgoingMessage` from `@foldrun/core/a2a-client`
- `messageBody` from `@foldrun/core/a2a-client`
- `sendMessage` from `@foldrun/core/a2a-client`
- `getTask` from `@foldrun/core/a2a-client`
- `cancelTask` from `@foldrun/core/a2a-client`
- `replyText` from `@foldrun/core/a2a-client`
- `untrustedBlock` from `@foldrun/core/a2a-client`
- `@foldrun/core/a2a-publish`
- `A2aPublication` from `@foldrun/core/a2a-publish`
- …and 26 more

- fix(a2a): keep core's public signatures additive ([20551d5](https://github.com/foldrun-io/foldrun-core/commit/20551d5))
- feat(a2a): call outside A2A agents (remotes:) and publish flows over A2A 1.0 ([55c6da8](https://github.com/foldrun-io/foldrun-core/commit/55c6da8))

## [9.1.0] — 2026-10-30

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `setSecret` from `@foldrun/core`
- `SecretEntry` from `@foldrun/core`
- `setOAuth2Secret` from `@foldrun/core`
- `setServiceAccountSecret` from `@foldrun/core`
- `setFileSecret` from `@foldrun/core`
- `setSshSecret` from `@foldrun/core`
- `setClientCertSecret` from `@foldrun/core`
- `setIdentitySecret` from `@foldrun/core`
- `setApiSecret` from `@foldrun/core`
- `accountMail` from `@foldrun/core`
- `notifyMail` from `@foldrun/core`
- `eventToken` from `@foldrun/core`
- `eventUrl` from `@foldrun/core`

### New in the public API

- `CATALOG_RETRY_MS` from `@foldrun/core`
- `refreshCatalogSoon` from `@foldrun/core`
- `signingSecretShown` from `@foldrun/core`
- `SecretLimit` from `@foldrun/core`
- `accountSecretUsableIn` from `@foldrun/core`
- `setSecretWorkspaces` from `@foldrun/core`
- `retargetSecretWorkspaces` from `@foldrun/core`
- `EventGate` from `@foldrun/core`
- `eventGatesFor` from `@foldrun/core`

- feat(secrets): limit an account secret to selected workspaces; check warns on never-firing crons and literal signing secrets ([a053e98](https://github.com/foldrun-io/foldrun-core/commit/a053e98))

## [9.0.0] — 2026-10-30

### Breaking changes

- writeWorkspaceFile throws (status 404) for a workspace (94d63d9)
- `Driver` from `@foldrun/core` — presignPut changed
- `registerUpload` from `@foldrun/core` — parameter 5 changed

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `setWorkspaceDescription` from `@foldrun/core`
- `uploadUrl` from `@foldrun/core`
- `webhookTarget` from `@foldrun/core`

### New in the public API

- `isOneSegment` from `@foldrun/core`
- `assertCommitId` from `@foldrun/core`
- `requireWorkspace` from `@foldrun/core`
- `storedSize` from `@foldrun/core`
- `openFile` from `@foldrun/core`
- `purgeWorkspaceStorage` from `@foldrun/core`
- `moveWorkspaceStorage` from `@foldrun/core`
- `assertCommitId` from `@foldrun/core/history`
- `isHookName` from `@foldrun/core/hooks`

- fix(security)!: refuse path-like agent and hook names, writes into a missing workspace, off-site notify secrets ([94d63d9](https://github.com/foldrun-io/foldrun-core/commit/94d63d9))

## [8.0.1] — 2026-10-30

### chore

- remove dead code, and refuse unused locals at typecheck ([4afd8d6](https://github.com/foldrun-io/foldrun-core/commit/4afd8d6))

## [8.0.0] — 2026-10-29

### Breaking changes

- `PlatformHooks` from `@foldrun/core` — setting is new and required

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `RunRecord` from `@foldrun/core`

### New in the public API

- `PriceSnapshot` from `@foldrun/core`

- feat(platform): a setting hook for operator settings; runs carry their price snapshot ([c0a1c9f](https://github.com/foldrun-io/foldrun-core/commit/c0a1c9f))

## [7.0.2] — 2026-10-29

- fix(store): a first write under a linked data folder is not read as leaving (FOL-83 review) ([37ed5b3](https://github.com/foldrun-io/foldrun-core/commit/37ed5b3))

## [7.0.1] — 2026-10-29

- fix(store): refuse paths that lead out of the workspace through a symlink (FOL-83) ([bf60162](https://github.com/foldrun-io/foldrun-core/commit/bf60162))

## [7.0.0] — 2026-10-29

### Breaking changes

- `materializeSecrets` from `@foldrun/core` — parameter 2 changed

### New in the public API

- `sealVaultBindings` from `@foldrun/core`
- `vaultWritesBound` from `@foldrun/core`

- feat(security): secrets sealed for their place (vault v2), behind a switch ([dbbd2a8](https://github.com/foldrun-io/foldrun-core/commit/dbbd2a8))

## [6.0.0] — 2026-10-29

### Breaking changes

- `TranslatorWire` from `@foldrun/core` — its declaration changed
- `PlatformHooks` from `@foldrun/core` — checkUntrustedUrl is new and required

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `TranslatorSpec` from `@foldrun/core`

### New in the public API

- `guardsUntrustedUrls` from `@foldrun/core`
- `hostUrlProblem` from `@foldrun/core`

- fix(translator): a provider's own credential header wins on the Anthropic passthrough (Codex review) ([36d88f5](https://github.com/foldrun-io/foldrun-core/commit/36d88f5))

### fix

- host-side model calls go through the URL guard; refused hook deliveries leave workspace metadata alone (FOL-95, FOL-102) ([350bfac](https://github.com/foldrun-io/foldrun-core/commit/350bfac))

## [5.0.0] — 2026-10-28

### Breaking changes

- `---js` (and coffee/cson) frontmatter no longer parses; (28c12a7)

- fix(security)!: no tenant code on the shared worker/web pod; bounded matching; platform mail caps ([28c12a7](https://github.com/foldrun-io/foldrun-core/commit/28c12a7))

## [4.0.0] — 2026-10-28

### Breaking changes

- a mid-step install of a package with no wheel, or one (d774aa5)

- fix(install)!: no pip or npm package runs its own code on the way in (FOL-98) ([d774aa5](https://github.com/foldrun-io/foldrun-core/commit/d774aa5))

## [3.0.0] — 2026-10-28

### Breaking changes

- `SUBAGENT_IMPORT_DIRS` from `@foldrun/core` — was a const, now a value
- `KindMeta` from `@foldrun/core/kinds` — copyBack is new and required

### Widened in the public API

Declarations that only widened — optional members or trailing parameters added, nothing removed or retyped. Any other change to a declaration is counted as a break (scripts/surface-change.mjs).

- `StepRecord` from `@foldrun/core`
- `Roots` from `@foldrun/core`

### New in the public API

- `CopyBackClass` from `@foldrun/core/kinds`
- `WORKSPACE_CONFIG_FILES` from `@foldrun/core/kinds`
- `SUBAGENT_IMPORT_DIRS` from `@foldrun/core/kinds`

- test(copy-back): drop an assertion about the library — read-only is the mount's, not checkPaths' ([daa28fa](https://github.com/foldrun-io/foldrun-core/commit/daa28fa))
- feat(copy-back): a step a person approved may change config and code; every handed-back hash counts (FOL-96 review) ([7ca19c7](https://github.com/foldrun-io/foldrun-core/commit/7ca19c7))

### feat

- copy-back keeps data only; config and code a step changes are refused (FOL-96) ([423928c](https://github.com/foldrun-io/foldrun-core/commit/423928c))

## [2.14.3] — 2026-10-28

- fix(schema): idempotency: false passes foldrun check (FOL-94 review) ([b46ff9f](https://github.com/foldrun-io/foldrun-core/commit/b46ff9f))
- fix(triggers): dedupe GitHub deliveries by default (FOL-94) ([2c624f4](https://github.com/foldrun-io/foldrun-core/commit/2c624f4))

## [2.14.2] — 2026-10-27

- ci(release): a changed declaration is judged, not listed; release recovers from a half-done run ([227eec9](https://github.com/foldrun-io/foldrun-core/commit/227eec9))

## [2.14.1] — 2026-10-27

- ci(release): release-merge looks for its own evidence — ci's hint, a 10-minute schedule ([cb4d86a](https://github.com/foldrun-io/foldrun-core/commit/cb4d86a))
- ci(release): merge the release PR once ci passes on its exact head; tell the CLI when a core is out ([489c3d4](https://github.com/foldrun-io/foldrun-core/commit/489c3d4))

## [2.14.0] — 2026-10-27

### Changed in the public API

Declarations whose shape changed. Check that each still accepts what it did; one that does not is a break, and needs a `!` commit before this merges.

- `FlowInfo` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`
- `RunRecord` from `@foldrun/core`
- `PlatformHooks` from `@foldrun/core`

### New in the public API

- `RoomLevel` from `@foldrun/core`

- feat(compute): disk, and compute: for a flow — each run's pool ([7280639](https://github.com/foldrun-io/foldrun-core/commit/7280639))
- feat(room): a step with no room waits — no time limit — and its run waits in the queue ([df9a801](https://github.com/foldrun-io/foldrun-core/commit/df9a801))
- fix(resume): the orphan sweep keeps the sandboxes its siblings re-attach to ([23f4ec4](https://github.com/foldrun-io/foldrun-core/commit/23f4ec4))

## [2.13.1] — 2026-10-26

- fix(run): a docker step's record holds the cores Docker gave it ([debea64](https://github.com/foldrun-io/foldrun-core/commit/debea64))

## [2.13.0] — 2026-10-26

### Changed in the public API

Declarations whose shape changed. Check that each still accepts what it did; one that does not is a break, and needs a `!` commit before this merges.

- `StepRecord` from `@foldrun/core`

- feat(run): a step's container is capped at its class's cores, and records throttled time ([9df43fc](https://github.com/foldrun-io/foldrun-core/commit/9df43fc))
- fix(run): the docker executor passes memory in a spelling docker accepts ([a02ab00](https://github.com/foldrun-io/foldrun-core/commit/a02ab00))

### feat

- compute: in the account's AGENTS.md, and step.holding — what a sandbox holds while it exists ([267f757](https://github.com/foldrun-io/foldrun-core/commit/267f757))
- resources: {cpu, memory, disk} on an agent, over its size class key by key ([191cc3f](https://github.com/foldrun-io/foldrun-core/commit/191cc3f))

### fix

- a refused credential-less container step does not also say it will fall back to a login ([cf8cc4f](https://github.com/foldrun-io/foldrun-core/commit/cf8cc4f))
- self-hosting tells you what to set — a full Docker disk, no model credential ([0798444](https://github.com/foldrun-io/foldrun-core/commit/0798444))

## [2.12.1] — 2026-10-25

### deps

- claude-agent-sdk 0.3.309 (#1) ([62d8b02](https://github.com/foldrun-io/foldrun-core/commit/62d8b02))

## [2.12.0] — 2026-10-25

### ci

- GitHub's hosted runners, now that this repository is public ([44f8f60](https://github.com/foldrun-io/foldrun-core/commit/44f8f60))

### docs

- the README says foldrun is source-available and self-hostable ([4b78086](https://github.com/foldrun-io/foldrun-core/commit/4b78086))

### licence

- Functional Source License 1.1 (Apache 2.0 future licence) ([1f9d550](https://github.com/foldrun-io/foldrun-core/commit/1f9d550))

### test

- test names and comments name no customer desk ([524dbb2](https://github.com/foldrun-io/foldrun-core/commit/524dbb2))
- fixtures and comments name no customer ([a877388](https://github.com/foldrun-io/foldrun-core/commit/a877388))

## [2.11.1] — 2026-10-25

- fix(build): clear dist before compiling, so a release ships only today's code ([73170f0](https://github.com/foldrun-io/foldrun-core/commit/73170f0))

## [2.11.0] — 2026-10-25

### Changed in the public API

Declarations whose shape changed. Check that each still accepts what it did; one that does not is a break, and needs a `!` commit before this merges.

- `FlowInfo` from `@foldrun/core`
- `EvalInfo` from `@foldrun/core`
- `AssertionResult` from `@foldrun/core`
- `CaseResult` from `@foldrun/core`
- `runEval` from `@foldrun/core`
- `TriggerAdmission` from `@foldrun/core`
- `PlatformHooks` from `@foldrun/core`

### New in the public API

- `assertEditablePath` from `@foldrun/core`
- `MAX_GRADER_JUDGES` from `@foldrun/core`
- `EvalRunOptions` from `@foldrun/core`
- `JUDGE_TIMEOUT_MS` from `@foldrun/core`
- `judgeCall` from `@foldrun/core`
- `checkAssertion` from `@foldrun/core`
- `GRADE_WINDOW_MS` from `@foldrun/core`
- `GRADE_KEEP_MS` from `@foldrun/core`
- `GRADE_KEEP_LINES` from `@foldrun/core`
- `GradeAssertion` from `@foldrun/core`
- `GradeCheck` from `@foldrun/core`
- `Grade` from `@foldrun/core`
- `listGraders` from `@foldrun/core`
- `evalRevision` from `@foldrun/core`
- `sampled` from `@foldrun/core`
- `gradedOutput` from `@foldrun/core`
- `gradeRun` from `@foldrun/core`
- `recordGrade` from `@foldrun/core`
- `readGrades` from `@foldrun/core`
- `gradesOfRun` from `@foldrun/core`
- `GradeSummary` from `@foldrun/core`
- `summariseGrades` from `@foldrun/core`
- `graderSince` from `@foldrun/core`
- `graderLastServed` from `@foldrun/core`
- `GRADE_RETRY_MS` from `@foldrun/core`
- `GRADE_TRIES` from `@foldrun/core`
- `gradeCandidates` from `@foldrun/core`
- `pruneGrades` from `@foldrun/core`
- `gradeWorkspace` from `@foldrun/core`
- `MAX_CONFIGS` from `@foldrun/core`
- `MAX_REPEAT` from `@foldrun/core`
- `MAX_TRIALS` from `@foldrun/core`
- `DEFAULT_MAX_USD` from `@foldrun/core`
- `MAX_MAX_USD` from `@foldrun/core`
- `CompareConfig` from `@foldrun/core`
- `ComparePlan` from `@foldrun/core`
- `CompareCaseRow` from `@foldrun/core`
- `CompareConfigResult` from `@foldrun/core`
- `EvalComparison` from `@foldrun/core`
- `configLabel` from `@foldrun/core`
- …and 10 more

- fix(deps): zod 4.6.7, body-parser 2.4, fast-uri (npm audit) ([eaeb9b2](https://github.com/foldrun-io/foldrun-core/commit/eaeb9b2))

### feat

- graders, model comparisons and trigger filters ([7beca99](https://github.com/foldrun-io/foldrun-core/commit/7beca99))

### fix

- SSRF guard on tool test + server-side model calls, body cap (FOL-85) (#46) ([1463b0a](https://github.com/foldrun-io/foldrun-core/commit/1463b0a))

## [2.10.1] — 2026-10-23

### fix

- web.fetch: anthropic is answered by foldrun's own fetch ([93ead76](https://github.com/foldrun-io/foldrun-core/commit/93ead76))

## [2.10.0] — 2026-10-23

### feat

- copy a sandbox: own job's files back into the delegating step's sandbox ([940b022](https://github.com/foldrun-io/foldrun-core/commit/940b022))

## [2.9.0] — 2026-10-23

### New in the public API

- `sameSupply` from `@foldrun/core`

- fix(deps): runner base on Node 22.23.4 (21 Oct security release), ip-address 10.7.4 ([ca550de](https://github.com/foldrun-io/foldrun-core/commit/ca550de))

### fix

- no retry after the model usage cap is reached ([7da83c8](https://github.com/foldrun-io/foldrun-core/commit/7da83c8))
- no on-fail rescue on the same model supply after a spent window or refused credential ([0cc4903](https://github.com/foldrun-io/foldrun-core/commit/0cc4903))

## [2.8.0] — 2026-10-22

### Changed in the public API

Declarations whose shape changed. Check that each still accepts what it did; one that does not is a break, and needs a `!` commit before this merges.

- `AgentInfo` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`
- `PlatformHooks` from `@foldrun/core`

### Deprecated

Still here and still working; to be removed in a later major. Move off them now.

- `OAUTH_PRESETS` from `@foldrun/core`
- `OAUTH_PRESET_NAMES` from `@foldrun/core`

### New in the public API

- `StepDelegation` from `@foldrun/core`
- `isSplicedRecord` from `@foldrun/core`
- `buildDelegateSpecs` from `@foldrun/core`
- `DelegateSpec` from `@foldrun/core/subagents`
- `ownSandbox` from `@foldrun/core/subagents`
- `delegateToolName` from `@foldrun/core/subagents`

- feat(subagents): sandbox: own — a sub-agent that works in its own sandbox ([214ac2d](https://github.com/foldrun-io/foldrun-core/commit/214ac2d))

### deprecate OAUTH_PRESETS

- a runner keeps no provider list ([93609ff](https://github.com/foldrun-io/foldrun-core/commit/93609ff))

## [2.7.0] — 2026-10-22

### Changed in the public API

Declarations whose shape changed. Check that each still accepts what it did; one that does not is a break, and needs a `!` commit before this merges.

- `SecretKind` from `@foldrun/core`
- `OAuth2Config` from `@foldrun/core`
- `ServiceAccountConfig` from `@foldrun/core`
- `ApiConfig` from `@foldrun/core`

### New in the public API

- `tokenCacheKey` from `@foldrun/core`
- `replaceOAuth2RefreshToken` from `@foldrun/core`
- `ClientCertConfig` from `@foldrun/core`
- `setClientCertSecret` from `@foldrun/core`
- `IdentityConfig` from `@foldrun/core`
- `setIdentitySecret` from `@foldrun/core`
- `isIdentityValue` from `@foldrun/core`
- `identityOf` from `@foldrun/core`
- `isClientCertValue` from `@foldrun/core`
- `withoutHeldCerts` from `@foldrun/core`
- `clientCertOf` from `@foldrun/core`
- `basicAuthorization` from `@foldrun/core`

- feat(identity): keyless cloud identity — a step's token file, kept fresh by the driver ([0aaab50](https://github.com/foldrun-io/foldrun-core/commit/0aaab50))
- feat(secrets): client certificates for mutual TLS ([2f8dfd3](https://github.com/foldrun-io/foldrun-core/commit/2f8dfd3))
- feat(secrets): service accounts act as a user (JWT bearer subject); Basic from a username and password ([b9aaddb](https://github.com/foldrun-io/foldrun-core/commit/b9aaddb))
- feat(oauth): public clients refresh with no secret; rotated refresh tokens are saved back ([a5d7476](https://github.com/foldrun-io/foldrun-core/commit/a5d7476))
- fix(secrets): token caches keyed by account and the whole credential, not by names ([1b89d42](https://github.com/foldrun-io/foldrun-core/commit/1b89d42))

## [2.6.0] — 2026-10-21

### Changed in the public API

Declarations whose shape changed. Check that each still accepts what it did; one that does not is a break, and needs a `!` commit before this merges.

- `frontmatterErrorText` from `@foldrun/core` (was a function, now a value)
- `StepRecord` from `@foldrun/core`
- `parseEval` from `@foldrun/core`

### New in the public API

- `RESCUE_MARKER` from `@foldrun/core`
- `isRescueRecord` from `@foldrun/core`
- `judgeDefaults` from `@foldrun/core`
- `judgeProcessEnv` from `@foldrun/core`
- `regexProblem` from `@foldrun/core`
- `keySpan` from `@foldrun/core/agents-md`
- `STRICT_FRONTMATTER_PATH` from `@foldrun/core/scan`

- fix(runner): no TypeScript in the driver template — every step on v2026.10.21.5 died loading it ([75e00ee](https://github.com/foldrun-io/foldrun-core/commit/75e00ee))
- fix(core): judges reason first and give PASS or FAIL last ([aecb510](https://github.com/foldrun-io/foldrun-core/commit/aecb510))
- fix(runner): one rescue per failure, and a stop that stays stopped ([9593708](https://github.com/foldrun-io/foldrun-core/commit/9593708))
- feat(check): report a matches: that is not a valid JavaScript regex ([1781e93](https://github.com/foldrun-io/foldrun-core/commit/1781e93))
- feat(check): config/invalid-frontmatter for skills and library files ([b608b18](https://github.com/foldrun-io/foldrun-core/commit/b608b18))
- fix(evals): the judge reads the live model credential ([cedf091](https://github.com/foldrun-io/foldrun-core/commit/cedf091))

### feat

- the four jobs — governance, guardrail, observability, evaluation blocks ([8fab481](https://github.com/foldrun-io/foldrun-core/commit/8fab481))

## [2.5.0] — 2026-10-21

### Changed in the public API

Declarations whose shape changed. Check that each still accepts what it did; one that does not is a break, and needs a `!` commit before this merges.

- `AgentInfo` from `@foldrun/core`
- `FlowInfo` from `@foldrun/core`
- `RunEvent` from `@foldrun/core`
- `StepMessage` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`
- `RunRecord` from `@foldrun/core`
- `RunSummaryStep` from `@foldrun/core`
- `RunSummary` from `@foldrun/core`
- `reconcileRuns` from `@foldrun/core`
- `reconcileAllRuns` from `@foldrun/core`
- `promoteRunToEval` from `@foldrun/core`
- `ProviderPreset` from `@foldrun/core`
- `TranslatorSpec` from `@foldrun/core`
- `toChatCompletions` from `@foldrun/core`
- `toResponses` from `@foldrun/core`
- `translatorSpecFor` from `@foldrun/core`
- `TriggerAdmission` from `@foldrun/core`
- `readTree` from `@foldrun/core`
- `ProviderPreset` from `@foldrun/core/providers`
- `ScanFinding` from `@foldrun/core/scan`

### New in the public API

- `frontmatterErrorText` from `@foldrun/core`
- `OwnerSource` from `@foldrun/core`
- `resolveOwner` from `@foldrun/core`
- `ModelCall` from `@foldrun/core`
- `CAPTURE_CAP` from `@foldrun/core`
- `CapturedCall` from `@foldrun/core`
- `PromptLayerRecord` from `@foldrun/core`
- `promptLayersChanged` from `@foldrun/core`
- `promptCacheNote` from `@foldrun/core`
- `writeCapturedCall` from `@foldrun/core`
- `readCapturedCall` from `@foldrun/core`
- `MODEL_ENV_NAMES` from `@foldrun/core`
- `DECLARED_ENV_PREFIX` from `@foldrun/core`
- `isModelEnvName` from `@foldrun/core`
- `modelSecretCollision` from `@foldrun/core`
- `markResponding` from `@foldrun/core`
- `untilFirstReply` from `@foldrun/core`
- `warmGate` from `@foldrun/core`
- `ReconcileEnd` from `@foldrun/core`
- `changedPathsBetween` from `@foldrun/core`
- `sendPlainNotificationOutcome` from `@foldrun/core`
- `ReadTreeOptions` from `@foldrun/core`
- `TreeTooLarge` from `@foldrun/core`
- `DEPLOY_BLOCK_MODES` from `@foldrun/core`
- `DeployBlockMode` from `@foldrun/core`
- `deployBlockMode` from `@foldrun/core`
- `deployBlockers` from `@foldrun/core`
- `changedPathsBetween` from `@foldrun/core/history`
- `REPEAT_KEY` from `@foldrun/core/limits`
- `callKeysFor` from `@foldrun/core/limits`
- `hostsInTrail` from `@foldrun/core/network`
- `networkEnforceWanted` from `@foldrun/core/network`
- `untrustedTextFindings` from `@foldrun/core/scan`
- `PER_FILE_RULE` from `@foldrun/core/scan`

- feat(core): reconcileRuns tells an onEnd callback about runs it closed or saw to the end ([c5df0c9](https://github.com/foldrun-io/foldrun-core/commit/c5df0c9))
- feat(core): telemetry: — a run as an OpenTelemetry trace (OTLP/HTTP JSON) ([23cd117](https://github.com/foldrun-io/foldrun-core/commit/23cd117))
- feat(core): behaviour alerts and limits: repeat ([4685a81](https://github.com/foldrun-io/foldrun-core/commit/4685a81))
- feat(core): alerts: stale_days, and when each agent last ran ([5ac3dca](https://github.com/foldrun-io/foldrun-core/commit/5ac3dca))
- feat(core): halted — a trigger refused because its account or workspace is paused ([dd64104](https://github.com/foldrun-io/foldrun-core/commit/dd64104))
- feat(core): network_enforce: true in an account's or workspace's AGENTS.md asks the proxy to refuse ([b56a55d](https://github.com/foldrun-io/foldrun-core/commit/b56a55d))
- feat(core): owner: — who answers for an agent or a flow, else the workspace's, else the account's ([67d5065](https://github.com/foldrun-io/foldrun-core/commit/67d5065))
- fix(core): the checks read a workspace within budgets, so a desk's state/ cannot take the worker down ([c7ef26b](https://github.com/foldrun-io/foldrun-core/commit/c7ef26b))
- build(deps): bump @anthropic-ai/claude-agent-sdk (#43) ([90af857](https://github.com/foldrun-io/foldrun-core/commit/90af857))
- feat(core): issueDoctor — what the run doctor reads for an issue ([513ddea](https://github.com/foldrun-io/foldrun-core/commit/513ddea))
- fix(core): no cache-boundary marker; the fan-out gate opens when the lead's response starts ([e4443e6](https://github.com/foldrun-io/foldrun-core/commit/e4443e6))
- fix(core): one unreadable frontmatter can no longer take the worker down ([4882040](https://github.com/foldrun-io/foldrun-core/commit/4882040))
- feat(core): tools: [peers] — steps of one parallel group message each other mid-step ([bc229d8](https://github.com/foldrun-io/foldrun-core/commit/bc229d8))
- feat(core): prompt cache layers — stable prefix first, SDK boundary, warm gate for fan-outs, cache key for OpenAI-format providers ([a99ff4b](https://github.com/foldrun-io/foldrun-core/commit/a99ff4b))
- fix(core): auto-close resets earlier acks/snoozes; 1.5k is 1500; search reads whole records (Codex review of FOL-72) ([6acd92f](https://github.com/foldrun-io/foldrun-core/commit/6acd92f))
- feat(core): a run that went wrong becomes an eval case with what it should have done (FOL-72 step 10) ([4dc5c93](https://github.com/foldrun-io/foldrun-core/commit/4dc5c93))
- feat(core): search runs by tool, tool errors, agent, model, tokens, time (FOL-72 step 9) ([fb2f408](https://github.com/foldrun-io/foldrun-core/commit/fb2f408))
- feat(core): insights — recurring problems with evidence and cost (FOL-72 step 8) ([ca59a75](https://github.com/foldrun-io/foldrun-core/commit/ca59a75))
- feat(core): alerts: thresholds — failure rate, credits a day, slow runs (FOL-72 step 7) ([e95cc46](https://github.com/foldrun-io/foldrun-core/commit/e95cc46))
- feat(core): issues regress, snooze for N more, auto-close per flow, missed schedules (FOL-72 step 7) ([bd062c6](https://github.com/foldrun-io/foldrun-core/commit/bd062c6))
- feat(core): compare two runs of a flow; RunRecord.rerunOf (FOL-72 step 6) ([b623f96](https://github.com/foldrun-io/foldrun-core/commit/b623f96))
- feat(core): a run as one tree — run, step, model call, tool call (FOL-72 step 5) ([c3b55b2](https://github.com/foldrun-io/foldrun-core/commit/c3b55b2))
- fix(core): each model call's true output tokens and stop reason (FOL-72) ([4b87d9b](https://github.com/foldrun-io/foldrun-core/commit/4b87d9b))
- feat(core): runs record each model call and each tool call's input and output (FOL-54 step 4) ([b736fe4](https://github.com/foldrun-io/foldrun-core/commit/b736fe4))
- feat(core): issues — what went wrong, open until a person resolves it (FOL-54 step 3) ([73a4daa](https://github.com/foldrun-io/foldrun-core/commit/73a4daa))
- feat(core): one way to count run outcomes (FOL-54 step 1) ([87793a9](https://github.com/foldrun-io/foldrun-core/commit/87793a9))
- feat(core): online security checks — known vulnerabilities and remote MCP tool text (FOL-58) ([8ae0b7c](https://github.com/foldrun-io/foldrun-core/commit/8ae0b7c))
- feat(core): deploy_block — refuse a deploy on security findings (FOL-58) ([a585cfa](https://github.com/foldrun-io/foldrun-core/commit/a585cfa))
- fix(core): a secret named like a model variable no longer replaces the step's model settings (FOL-19) ([cca43c2](https://github.com/foldrun-io/foldrun-core/commit/cca43c2))

### ci

- run directly in the CI VM as its runner user, not in a root container (FOL-62) (#45) ([b820f15](https://github.com/foldrun-io/foldrun-core/commit/b820f15))
- drop the deploy dispatcher — the box deploy's own schedule picks up main (FOL-62) (#44) ([246a250](https://github.com/foldrun-io/foldrun-core/commit/246a250))
- run tests on the self-hosted ci runner (FOL-62) (#42) ([98d9d96](https://github.com/foldrun-io/foldrun-core/commit/98d9d96))

## [2.4.0] — 2026-10-18

- feat(core): an eval judge runs on an OpenAI-format key through the translator (FOL-16) ([7045bf3](https://github.com/foldrun-io/foldrun-core/commit/7045bf3))

## [2.3.0] — 2026-10-18

### Changed in the public API

Declarations whose shape changed. Check that each still accepts what it did; one that does not is a break, and needs a `!` commit before this merges.

- `RunEvent` from `@foldrun/core`
- `StepAttempt` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`

- fix(core): keep a long result in a file only for an agent that can read it back ([f388e7a](https://github.com/foldrun-io/foldrun-core/commit/f388e7a))
- feat(core): a long script or API result is kept in a file and previewed, not cut ([afff830](https://github.com/foldrun-io/foldrun-core/commit/afff830))
- feat(core): record where a step's input tokens go ([5dc04fd](https://github.com/foldrun-io/foldrun-core/commit/5dc04fd))
- refactor(core): token helpers in a pure module the dashboard can bundle ([47859de](https://github.com/foldrun-io/foldrun-core/commit/47859de))

## [2.2.0] — 2026-10-17

### Changed in the public API

Declarations whose shape changed. Check that each still accepts what it did; one that does not is a break, and needs a `!` commit before this merges.

- `CatalogModel` from `@foldrun/core`

### New in the public API

- `parseModels` from `@foldrun/core`
- `TokenPrice` from `@foldrun/core`
- `tokenPriceOf` from `@foldrun/core`
- `costOf` from `@foldrun/core`

- fix(catalog): an unquoted price is unknown, not free ([49c9542](https://github.com/foldrun-io/foldrun-core/commit/49c9542))
- fix(pricing): cached tokens at the gateway's own cache prices ([03e1da6](https://github.com/foldrun-io/foldrun-core/commit/03e1da6))

## [2.1.0] — 2026-10-17

### Changed in the public API

Declarations whose shape changed. Check that each still accepts what it did; one that does not is a break, and needs a `!` commit before this merges.

- `saveWorkspace` from `@foldrun/core`
- `StepAttempt` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`
- `RunSummaryStep` from `@foldrun/core`
- `repriced` from `@foldrun/core`
- `catalogCost` from `@foldrun/core`
- `planDeploy` from `@foldrun/core`
- `DeployOptions` from `@foldrun/core`

### New in the public API

- `TokenUsage` from `@foldrun/core`
- `tokensOf` from `@foldrun/core`
- `sumTokens` from `@foldrun/core`
- `cacheHitRate` from `@foldrun/core`
- `measuredHitRate` from `@foldrun/core`
- `runTokens` from `@foldrun/core`
- `CACHE_WRITE_MULTIPLIER` from `@foldrun/core`
- `CACHE_READ_MULTIPLIER` from `@foldrun/core`
- `anthropicUsage` from `@foldrun/core`

- feat(core): count prompt-cache reads and writes beside input tokens ([1581184](https://github.com/foldrun-io/foldrun-core/commit/1581184))
- fix(store): preserving files never follows a link out of the workspace ([5689d32](https://github.com/foldrun-io/foldrun-core/commit/5689d32))
- fix(runner): a step refused for no model key never claims the platform login (FOL-14) ([c518c96](https://github.com/foldrun-io/foldrun-core/commit/c518c96))
- feat(deploy): keepUntracked — a deploy that leaves what is not editable source ([2ccb083](https://github.com/foldrun-io/foldrun-core/commit/2ccb083))

## [2.0.0] — 2026-10-17

### Breaking changes

- the exports above are gone, and so is ./git-hook from the (d419493)
- revisions recorded from now on have r-… ids, not git (228b695)
- `syncLibraryFromTree` from `@foldrun/core` is gone (it was never deprecated)
- `registerAfterCommit` from `@foldrun/core` is gone (it was never deprecated)
- `notifyCommit` from `@foldrun/core` is gone (it was never deprecated)
- `ensureImported` from `@foldrun/core` is gone (it was never deprecated)
- `repoDir` from `@foldrun/core` is gone (it was never deprecated)
- `gitAvailable` from `@foldrun/core` is gone (it was never deprecated)
- `repoExists` from `@foldrun/core` is gone (it was never deprecated)
- `ensureRepo` from `@foldrun/core` is gone (it was never deprecated)
- `headSha` from `@foldrun/core` is gone (it was never deprecated)
- `commitChanges` from `@foldrun/core` is gone (it was never deprecated)
- `listCommits` from `@foldrun/core` is gone (it was never deprecated)
- `readCommit` from `@foldrun/core` is gone (it was never deprecated)
- `RefInfo` from `@foldrun/core` is gone (it was never deprecated)
- `listRefs` from `@foldrun/core` is gone (it was never deprecated)
- `resolveRestorePoint` from `@foldrun/core` is gone (it was never deprecated)
- `listTree` from `@foldrun/core` is gone (it was never deprecated)
- `readBlob` from `@foldrun/core` is gone (it was never deprecated)
- `filesAt` from `@foldrun/core` is gone (it was never deprecated)
- `diffRefs` from `@foldrun/core` is gone (it was never deprecated)
- `mergeBranch` from `@foldrun/core` is gone (it was never deprecated)
- `deleteBranch` from `@foldrun/core` is gone (it was never deprecated)
- `pushMirror` from `@foldrun/core` is gone (it was never deprecated)
- `hookScriptPath` from `@foldrun/core` is gone (it was never deprecated)
- `installHooks` from `@foldrun/core` is gone (it was never deprecated)
- `PushNote` from `@foldrun/core` is gone (it was never deprecated)
- `pushNotePath` from `@foldrun/core` is gone (it was never deprecated)
- `readPushNote` from `@foldrun/core` is gone (it was never deprecated)
- `writePushNote` from `@foldrun/core` is gone (it was never deprecated)
- `applyPendingPush` from `@foldrun/core` is gone (it was never deprecated)
- `TarEntry` from `@foldrun/core` is gone (it was never deprecated)
- `readTarGz` from `@foldrun/core` is gone (it was never deprecated)
- `stripRoot` from `@foldrun/core` is gone (it was never deprecated)
- `filesFromTarball` from `@foldrun/core` is gone (it was never deprecated)
- `gitSecret` from `@foldrun/core` is gone (it was never deprecated)
- `gitHookPath` from `@foldrun/core` is gone (it was never deprecated)
- `verifySignature` from `@foldrun/core` is gone (it was never deprecated)
- `PushEvent` from `@foldrun/core` is gone (it was never deprecated)
- `parsePush` from `@foldrun/core` is gone (it was never deprecated)
- …and 5 more

### Changed in the public API

Declarations whose shape changed. Check that each still accepts what it did; one that does not is a break, and needs a `!` commit before this merges.

- `WorkspaceSummary` from `@foldrun/core`
- `notifyWorkspaceChanged` from `@foldrun/core`
- `StepRecord` from `@foldrun/core`
- `PlatformHooks` from `@foldrun/core`

### New in the public API

- `liveRuns` from `@foldrun/core`
- `hasSnapshot` from `@foldrun/core`
- `snapshotAt` from `@foldrun/core`
- `headRevision` from `@foldrun/core`
- `ensureBaseline` from `@foldrun/core`
- `resolveRevision` from `@foldrun/core`
- `hasSnapshot` from `@foldrun/core/history`
- `snapshotAt` from `@foldrun/core/history`
- `headRevision` from `@foldrun/core/history`
- `ensureBaseline` from `@foldrun/core/history`
- `resolveRevision` from `@foldrun/core/history`

- fix(history): a rebuilt index keeps same-millisecond revisions in the order they were written ([ffa3fda](https://github.com/foldrun-io/foldrun-core/commit/ffa3fda))
- feat(core)!: the platform's own git is gone — gitrepo, git-hook, git, tar, previews and the pending push ([d419493](https://github.com/foldrun-io/foldrun-core/commit/d419493))
- feat(history)!: the platform's own deploy history — a snapshot at every revision, no git ([228b695](https://github.com/foldrun-io/foldrun-core/commit/228b695))
- perf(store): sweeps read the run index, and the index sees same-tick rewrites ([68cd2ec](https://github.com/foldrun-io/foldrun-core/commit/68cd2ec))
- feat(runner): a room start-up phase — the wait for room on the cluster (FOL-29) ([e7b6db2](https://github.com/foldrun-io/foldrun-core/commit/e7b6db2))
- feat(runner): start-up phases on every sandboxed step (FOL-29) ([644f515](https://github.com/foldrun-io/foldrun-core/commit/644f515))

## [1.4.2] — 2026-10-17

- fix(runner): a step's caches stay in the sandbox — XDG_CACHE_HOME out of the workspace, .cache never copied back ([9e328c8](https://github.com/foldrun-io/foldrun-core/commit/9e328c8))

## [1.4.1] — 2026-10-17

- fix(scan): a run's caches are searched for keys, not read as prompts or code ([28af031](https://github.com/foldrun-io/foldrun-core/commit/28af031))

## [1.4.0] — 2026-10-17

### New in the public API

- `STEP_OPTION_KEYS` from `@foldrun/core`

- feat(schema): one list of every frontmatter field; check validates values from it, the editor offers it ([c660f62](https://github.com/foldrun-io/foldrun-core/commit/c660f62))

## [1.3.0] — 2026-10-17

### Changed in the public API

Declarations whose shape changed. Check that each still accepts what it did; one that does not is a break, and needs a `!` commit before this merges.

- `ScanOptions` from `@foldrun/core/scan`

### New in the public API

- `redactText` from `@foldrun/core/scan`

- fix(scan): redact keys in quoted lines, resolve network: the runtime's way, tolerate bad baseline entries ([e9e0481](https://github.com/foldrun-io/foldrun-core/commit/e9e0481))

## [1.2.0] — 2026-10-17

### New in the public API

- `checkFiles` from `@foldrun/core`
- `@foldrun/core/scan`
- `ScanLevel` from `@foldrun/core/scan`
- `ScanCategory` from `@foldrun/core/scan`
- `ScanRule` from `@foldrun/core/scan`
- `ScanFile` from `@foldrun/core/scan`
- `ScanFinding` from `@foldrun/core/scan`
- `ScanOptions` from `@foldrun/core/scan`
- `OWASP_URL` from `@foldrun/core/scan`
- `SCAN_RULES` from `@foldrun/core/scan`
- `CHECK_RULES` from `@foldrun/core/scan`
- `ruleForWhere` from `@foldrun/core/scan`
- `scanRule` from `@foldrun/core/scan`
- `ruleDocsUrl` from `@foldrun/core/scan`
- `findingFingerprint` from `@foldrun/core/scan`
- `redactSecret` from `@foldrun/core/scan`
- `nearestField` from `@foldrun/core/scan`
- `scanFiles` from `@foldrun/core/scan`
- `filterIgnored` from `@foldrun/core/scan`
- `ScanBaseline` from `@foldrun/core/scan`
- `makeBaseline` from `@foldrun/core/scan`
- `applyBaseline` from `@foldrun/core/scan`
- `SarifFinding` from `@foldrun/core/scan`
- `toSarif` from `@foldrun/core/scan`

- feat(scan): a security scanner for workspaces, with rule ids, ignores, a baseline and SARIF ([554568a](https://github.com/foldrun-io/foldrun-core/commit/554568a))

### chore

- proprietary licence; repository private, self-hosting guide removed ([f2d03fa](https://github.com/foldrun-io/foldrun-core/commit/f2d03fa))

### licence

- proprietary from this release; LICENSE clarified, lockfile matches (#35) ([42fa821](https://github.com/foldrun-io/foldrun-core/commit/42fa821))

## [1.1.3] — 2026-10-16

- fix(tool-loop): no nonessential traffic from the model session ([db30eca](https://github.com/foldrun-io/foldrun-core/commit/db30eca))

## [1.1.2] — 2026-10-16

- fix(tool-loop): the model session fails closed on any tool not ours, and gets its own home ([cd66017](https://github.com/foldrun-io/foldrun-core/commit/cd66017))

## [1.1.1] — 2026-10-16

- build(deps): bump actions/create-github-app-token (#31) ([df646d0](https://github.com/foldrun-io/foldrun-core/commit/df646d0))
- build(deps): bump the minor-and-patch group across 1 directory with 2 updates (#28) ([a242186](https://github.com/foldrun-io/foldrun-core/commit/a242186))

### ci

- release — Dependabot's build(deps) commits are a patch, not a feature ([f6cb036](https://github.com/foldrun-io/foldrun-core/commit/f6cb036))
- setup-node 7.1.0 in the release workflows too — Dependabot's group bump moved ci.yml only and closed #27 ([03287e9](https://github.com/foldrun-io/foldrun-core/commit/03287e9))

## [1.1.0] — 2026-10-15

### Changed in the public API

Declarations whose shape changed. Check that each still accepts what it did; one that does not is a break, and needs a `!` commit before this merges.

- `AgentInfo` from `@foldrun/core`
- `SecretEntry` from `@foldrun/core`

### New in the public API

- `setSecretSites` from `@foldrun/core`
- `secretSites` from `@foldrun/core`
- `@foldrun/core/network`
- `NetworkLevel` from `@foldrun/core/network`
- `NETWORK_LEVELS` from `@foldrun/core/network`
- `NetworkSetting` from `@foldrun/core/network`
- `NetworkPolicy` from `@foldrun/core/network`
- `TRUSTED_SITES` from `@foldrun/core/network`
- `SITE` from `@foldrun/core/network`
- `normalHost` from `@foldrun/core/network`
- `siteCovers` from `@foldrun/core/network`
- `networkAllows` from `@foldrun/core/network`
- `readNetwork` from `@foldrun/core/network`
- `networkProblems` from `@foldrun/core/network`
- `resolveNetwork` from `@foldrun/core/network`
- `networkLine` from `@foldrun/core/network`
- `refusalText` from `@foldrun/core/network`
- `proxyEnv` from `@foldrun/core/network`
- `EGRESS_CA_ENV` from `@foldrun/core/network`
- `egressCaSh` from `@foldrun/core/network`
- `networkYaml` from `@foldrun/core/network`
- `setNetworkSetting` from `@foldrun/core/network`

- docs(self-hosting): the platform image runs steps again; size; affected releases ([879a929](https://github.com/foldrun-io/foldrun-core/commit/879a929))

### ci

- pin checkout and setup-node to commit SHAs ([48514bb](https://github.com/foldrun-io/foldrun-core/commit/48514bb))

### docs

- the starter's CLAUDE.md lists POST …/assistant ([544b530](https://github.com/foldrun-io/foldrun-core/commit/544b530))

### feat

- runToolLoop — a model with only the caller's in-process tools ([0ba46f8](https://github.com/foldrun-io/foldrun-core/commit/0ba46f8))

### fix runner

- a step that may browse gets no proxy variables — Chromium failed every page through them ([74ca3b2](https://github.com/foldrun-io/foldrun-core/commit/74ca3b2))

### network

- silence Node's EnvHttpProxyAgent warning in sandboxes, so a tool's stderr is not read as an error ([d174fae](https://github.com/foldrun-io/foldrun-core/commit/d174fae))
- which sites a step's sandbox may reach; secrets bound to sites never enter it ([b469a17](https://github.com/foldrun-io/foldrun-core/commit/b469a17))

### rescue

- a rescuer is told the step's approval, and an exhausted evaluator loop reaches its on-fail ([7d7ce97](https://github.com/foldrun-io/foldrun-core/commit/7d7ce97))

## [1.0.0] — 2026-10-13

The public API is declared from this release on; the versions after it are measured against it.

### docs

- a CLI help line is marked "(deprecated — use …)" to deprecate it ([32353ec](https://github.com/foldrun-io/foldrun-core/commit/32353ec))

### hooks

- the new-hook template carries name:, like every non-OKF kind ([4e2c9f9](https://github.com/foldrun-io/foldrun-core/commit/4e2c9f9))
- your own code at every tool call, step start and step end ([e491d4f](https://github.com/foldrun-io/foldrun-core/commit/e491d4f))

### mail

- the account category also covers an API route the account calls being switched off ([7b1e5ff](https://github.com/foldrun-io/foldrun-core/commit/7b1e5ff))

### notify

- every webhook delivery says its body's version ([0ce59d7](https://github.com/foldrun-io/foldrun-core/commit/0ce59d7))

### release

- the first release to declare the public API lists no additions ([8bd2b8a](https://github.com/foldrun-io/foldrun-core/commit/8bd2b8a))
- full SemVer 2.0.0 — a declared public API, breaks found from it ([be63037](https://github.com/foldrun-io/foldrun-core/commit/be63037))

### web.browse

- state: in the block; beside cookies it needs state_key ([246a68e](https://github.com/foldrun-io/foldrun-core/commit/246a68e))

## [0.7.0] — 2026-10-11

- System package snapshots find install-script files by ctime, not mtime ([3b1fd47](https://github.com/foldrun-io/foldrun-core/commit/3b1fd47))
- build(deps): bump the minor-and-patch group across 1 directory with 2 updates (#22) ([7144c6c](https://github.com/foldrun-io/foldrun-core/commit/7144c6c))
- System package snapshots include what install scripts create ([388df9c](https://github.com/foldrun-io/foldrun-core/commit/388df9c))
- System package snapshot restore refreshes the linker cache ([d21fcfe](https://github.com/foldrun-io/foldrun-core/commit/d21fcfe))
- fix(store): retry readRun on NFS ESTALE instead of failing the poll ([16dc4bc](https://github.com/foldrun-io/foldrun-core/commit/16dc4bc))
- A tool.md body reaches the model as the tool's guide ([218f41d](https://github.com/foldrun-io/foldrun-core/commit/218f41d))
- Wait for the rotated Claude token on 'OAuth token revoked' too ([aab8eb8](https://github.com/foldrun-io/foldrun-core/commit/aab8eb8))
- A re-run starts after a carried failed step instead of stopping at it ([63b11c3](https://github.com/foldrun-io/foldrun-core/commit/63b11c3))
- Steps learn this install's API address: FOLDRUN_API_URL ([15cf8c5](https://github.com/foldrun-io/foldrun-core/commit/15cf8c5))
- Platform retries for what is not the step's fault; fewer wasted turns ([b9e17f8](https://github.com/foldrun-io/foldrun-core/commit/b9e17f8))
- Packages carry the script a single-file tool runs ([e80a94f](https://github.com/foldrun-io/foldrun-core/commit/e80a94f))
- Export and import a workspace, flow or agent as a .zip (FOL-23) ([ef0be02](https://github.com/foldrun-io/foldrun-core/commit/ef0be02))

### approvals

- deliverEvent takes { by, step } — a signed-in person can release a wait: event step, named on the trace ([6d42265](https://github.com/foldrun-io/foldrun-core/commit/6d42265))

### ci

- the App token step is not fatal — an App not yet installed on a repository mints nothing, and the job uses the token secret instead ([c48740f](https://github.com/foldrun-io/foldrun-core/commit/c48740f))
- cross-repo access through the foldrun-bot GitHub App when it is set up — a token per run, cut to the repositories and permission the job needs; the PAT secrets stay the fallback until then ([b3891b4](https://github.com/foldrun-io/foldrun-core/commit/b3891b4))

### confine

- a web URL whose path says runs/ is not the run journal ([0495b39](https://github.com/foldrun-io/foldrun-core/commit/0495b39))
- leave a workspace/ path as written when the step's link opens it ([1ca98b1](https://github.com/foldrun-io/foldrun-core/commit/1ca98b1))

### core

- blank workspaces, and importing an agent from another workspace ([bd537e9](https://github.com/foldrun-io/foldrun-core/commit/bd537e9))

### deploy

- refuse an agent.md whose frontmatter has no opening --- ([e5f336a](https://github.com/foldrun-io/foldrun-core/commit/e5f336a))
- a push to main asks the box to deploy (repository_dispatch to foldrun-infra) instead of waiting for its schedule ([776b982](https://github.com/foldrun-io/foldrun-core/commit/776b982))

### deps

- @modelcontextprotocol/sdk 1.32.1 (and sharp 0.35.5 in web) for new advisories ([169b604](https://github.com/foldrun-io/foldrun-core/commit/169b604))
- proxy-addr 2.0.8 (and source-map-js 1.2.2 in web) for new advisories ([cbde053](https://github.com/foldrun-io/foldrun-core/commit/cbde053))

### Export/import

- fixes from the audit ([a2cb89f](https://github.com/foldrun-io/foldrun-core/commit/a2cb89f))

### Import

- identical text is not 'would replace'; a package with no AGENTS.md still makes a workspace ([ccf01b2](https://github.com/foldrun-io/foldrun-core/commit/ccf01b2))

### install

- every agent installs what it finds it needs mid-step (apt, pip, npm) ([5b74e29](https://github.com/foldrun-io/foldrun-core/commit/5b74e29))

### install tool

- env casts the web app's typecheck accepts ([2c3e14c](https://github.com/foldrun-io/foldrun-core/commit/2c3e14c))

### judge

- grades the step's conclusion as the reply, the work as context ([6b1810e](https://github.com/foldrun-io/foldrun-core/commit/6b1810e))

### multi-tenant model keys

- customers bring their own API key ([c4bc270](https://github.com/foldrun-io/foldrun-core/commit/c4bc270))

### parseToolDef

- a frontmatter guide: does not stand in for the body ([2545784](https://github.com/foldrun-io/foldrun-core/commit/2545784))

### release

- a publish npm refuses as already published is a published version — tag it ([a0e892a](https://github.com/foldrun-io/foldrun-core/commit/a0e892a))
- tag without the laptop pre-push hook; actions pinned to commit SHAs ([14da9d3](https://github.com/foldrun-io/foldrun-core/commit/14da9d3))

### release-pr

- approve the release pull request's own ci run — it waits for approval, and the required checks are its jobs ([b3d1d4d](https://github.com/foldrun-io/foldrun-core/commit/b3d1d4d))

### runner

- a plain approval answers an ask: gate; step-exec: a failed tool call's reason reaches the trail ([c37e71f](https://github.com/foldrun-io/foldrun-core/commit/c37e71f))

### runs

- an on-fail rescuer inherits the step's verify ([a8eb1e9](https://github.com/foldrun-io/foldrun-core/commit/a8eb1e9))
- the agent engine's home files stay in the sandbox ([39ec684](https://github.com/foldrun-io/foldrun-core/commit/39ec684))
- a cut model connection runs the step again, unless it already acted outward ([50bbb51](https://github.com/foldrun-io/foldrun-core/commit/50bbb51))
- a re-driven run keeps what its finished steps wrote to storage/ ([24c43aa](https://github.com/foldrun-io/foldrun-core/commit/24c43aa))

### runtime

- system: packages restore from a snapshot after the first install ([98a2166](https://github.com/foldrun-io/foldrun-core/commit/98a2166))
- system log lines without a doubled runtime: prefix ([acc2412](https://github.com/foldrun-io/foldrun-core/commit/acc2412))
- system: installs Debian packages; install failures lead with the cause ([df07ebf](https://github.com/foldrun-io/foldrun-core/commit/df07ebf))

### starter

- CLAUDE.md template lists GET on agents/import ([7b9dc5e](https://github.com/foldrun-io/foldrun-core/commit/7b9dc5e))

### step-exec

- state permissionMode "default" — the SDK's auto-mode classifier was refusing granted tools ([a7931fe](https://github.com/foldrun-io/foldrun-core/commit/a7931fe))

### Tool test

- a script gets its granting agent's secrets, as in a run ([3436925](https://github.com/foldrun-io/foldrun-core/commit/3436925))

### web

- tell the agent up front when WebSearch/WebFetch answer search/fetch ([5733803](https://github.com/foldrun-io/foldrun-core/commit/5733803))

### write-back

- mergeAppends in one pass, not quadratic ([c85759b](https://github.com/foldrun-io/foldrun-core/commit/c85759b))

## [0.6.0] — 2026-10-03

### docker scripts

- workspace/… arguments work, outputs/ is writable, and a JavaScript tool gets node ([9cced0b](https://github.com/foldrun-io/foldrun-core/commit/9cced0b))
- a folder tool's tools/ is mounted, and the step's workspace link no longer breaks the copy ([a3e7a11](https://github.com/foldrun-io/foldrun-core/commit/a3e7a11))

### host env

- pass CLAUDE_CONFIG_DIR to a step's children ([c4ec796](https://github.com/foldrun-io/foldrun-core/commit/c4ec796))

### model credential

- an API key, a gateway bearer or a Claude login token — named, used, and on the record ([2f80284](https://github.com/foldrun-io/foldrun-core/commit/2f80284))

### prompts

- workspace/… for every workspace path an agent is told — skills, knowledge, memory, shared scripts, sub-agents ([c832b6a](https://github.com/foldrun-io/foldrun-core/commit/c832b6a))

### release automation

- every push to main keeps a "release X.Y.Z" pull request open; merging it publishes and tags ([46c29ae](https://github.com/foldrun-io/foldrun-core/commit/46c29ae))

### runner image

- install core in its own stage — no tarball or README in slim/full ([63ef907](https://github.com/foldrun-io/foldrun-core/commit/63ef907))

### SDK sessions

- no claude.ai connectors and no on-disk MCP config — an agent gets what foldrun grants, nothing of the person's account ([634216f](https://github.com/foldrun-io/foldrun-core/commit/634216f))

### slim browsing

- a full re-run that throws records its failed try as full, not slim ([7702e7d](https://github.com/foldrun-io/foldrun-core/commit/7702e7d))
- browse actions are read from action positions — a step's own keys and its then/else, not option values ([960ecfd](https://github.com/foldrun-io/foldrun-core/commit/960ecfd))
- a page script is a write — init= on the call, or FOLDRUN_BROWSER_INIT from the agent's web.browse block ([89cdf98](https://github.com/foldrun-io/foldrun-core/commit/89cdf98))

### templates

- write, not the retired files; workspace/memory/ and workspace/knowledge/ ([1e826fe](https://github.com/foldrun-io/foldrun-core/commit/1e826fe))

### test runs

- a later step sees what earlier steps of the run wrote ([9492016](https://github.com/foldrun-io/foldrun-core/commit/9492016))

### ts-test

- test paths are the caller's — platform's `npm run k8s` could not find its own test ([a872917](https://github.com/foldrun-io/foldrun-core/commit/a872917))

### unsubscribe

- a signature with a multibyte character is refused (401), not thrown ([0e2c62e](https://github.com/foldrun-io/foldrun-core/commit/0e2c62e))

## [0.5.0] — 2026-10-02

- workspace/ is the one spelling for the workspace root, in every tool and the shell ([6d8e15e](https://github.com/foldrun-io/foldrun-core/commit/6d8e15e))
- a person in the loop mid-step: tools: [ask] (ask_person) and messages into a running step ([f68b72c](https://github.com/foldrun-io/foldrun-core/commit/f68b72c))
- a step cut off before its closing result is charged for the turns it took ([cfa7c51](https://github.com/foldrun-io/foldrun-core/commit/cfa7c51))
- Mount the runtime cache from a per-tenant Docker volume (#18) ([e959449](https://github.com/foldrun-io/foldrun-core/commit/e959449))
- a subscription's weekly limit is a refusal the second supply answers ([e0b594d](https://github.com/foldrun-io/foldrun-core/commit/e0b594d))
- a 401 from a rotated token is waited out, not a failed run ([d8d2ce8](https://github.com/foldrun-io/foldrun-core/commit/d8d2ce8))
- Let an empty FOLDRUN_RUNNER_IMAGE or FOLDRUN_EGRESS_URL mean what the comments say it means (#17) ([6a02cb1](https://github.com/foldrun-io/foldrun-core/commit/6a02cb1))
- the model credential is read per step, not held from boot ([6dd28e4](https://github.com/foldrun-io/foldrun-core/commit/6dd28e4))
- A web key that cannot work is refused at check and at deploy, not only in the trail ([60ac110](https://github.com/foldrun-io/foldrun-core/commit/60ac110))
- A test fixture that looks like a credential stops the box deploying ([5fddc68](https://github.com/foldrun-io/foldrun-core/commit/5fddc68))
- Provider search shapes, and the files a folder entry is made of ([cee3fc3](https://github.com/foldrun-io/foldrun-core/commit/cee3fc3))
- Say why the model supply refused, in the run's own words ([4634b65](https://github.com/foldrun-io/foldrun-core/commit/4634b65))
- A step's instruction ends where the step ends ([6fcb4c8](https://github.com/foldrun-io/foldrun-core/commit/6fcb4c8))
- The scaffolded CLAUDE.md knows an agent has a calendar ([0d1f838](https://github.com/foldrun-io/foldrun-core/commit/0d1f838))
- Tests for the clock cascade, offsets and the date rolling over ([c48ae7e](https://github.com/foldrun-io/foldrun-core/commit/c48ae7e))
- A timezone nobody can read is refused where it was written ([2b0484a](https://github.com/foldrun-io/foldrun-core/commit/2b0484a))
- The clock an agent works to is resolvable at every level ([91689b6](https://github.com/foldrun-io/foldrun-core/commit/91689b6))
- readTree's rule, asked of a path that is not on this machine ([2f4a39c](https://github.com/foldrun-io/foldrun-core/commit/2f4a39c))
- One helper decides whether a folder is an account or a lone workspace ([92c0bd7](https://github.com/foldrun-io/foldrun-core/commit/92c0bd7))

### AGENTS.md

- the coding-agent block is stripped before the prose reaches an agent ([ae7fe1e](https://github.com/foldrun-io/foldrun-core/commit/ae7fe1e))

### budget

- an agent's cap is shared across its fan-out copies, not handed whole to each ([dd0eabf](https://github.com/foldrun-io/foldrun-core/commit/dd0eabf))

### check

- refuse a web.browse engine paired with what it cannot do, in the tool's words ([9e23642](https://github.com/foldrun-io/foldrun-core/commit/9e23642))
- a gate sharing its number with another step, and a gap in the step numbers ([2281309](https://github.com/foldrun-io/foldrun-core/commit/2281309))
- punctuation is not a shell operator ([ed52184](https://github.com/foldrun-io/foldrun-core/commit/ed52184))
- a prose verify: and a step whose agent does not exist are errors ([d63b64f](https://github.com/foldrun-io/foldrun-core/commit/d63b64f))
- a step that can act outward needs a verify or a gate ([9070dee](https://github.com/foldrun-io/foldrun-core/commit/9070dee))

### CLAUDE.md template

- a Node script started through workspace/ is its own main module ([797fcc8](https://github.com/foldrun-io/foldrun-core/commit/797fcc8))

### completions

- region: ([c017396](https://github.com/foldrun-io/foldrun-core/commit/c017396))

### confine

- refuse a write that would grow storage/, state/ or workspace/ inside an agent's own folder ([b27c27c](https://github.com/foldrun-io/foldrun-core/commit/b27c27c))
- workspace/ still resolves after the SDK makes the path absolute; staging keeps file times ([20c3394](https://github.com/foldrun-io/foldrun-core/commit/20c3394))

### deploy

- the plan and the save share one keep rule; the trigger log survives ([bd5a28e](https://github.com/foldrun-io/foldrun-core/commit/bd5a28e))
- expectRemoved refuses removals nobody confirmed ([1865d0e](https://github.com/foldrun-io/foldrun-core/commit/1865d0e))

### deps

- patch fast-uri and ip-address (transitive via the MCP SDK) ([78fd139](https://github.com/foldrun-io/foldrun-core/commit/78fd139))
- claude-agent-sdk ^0.3.285 (latest) ([6631aff](https://github.com/foldrun-io/foldrun-core/commit/6631aff))

### egress

- a re-granted secret takes the new value — the rotation retry sent the revoked token ([b9594d5](https://github.com/foldrun-io/foldrun-core/commit/b9594d5))

### engine limits

- pdf and webmcp in the one table; obscura prints its raster pdf ([a62743d](https://github.com/foldrun-io/foldrun-core/commit/a62743d))

### evals

- `inputs: true` marks a flow's saved inputs, never run as an eval ([4bcac51](https://github.com/foldrun-io/foldrun-core/commit/4bcac51))

### fetch

- a tenant's URL follows its redirects one hop at a time, each back through the seam ([df35dc5](https://github.com/foldrun-io/foldrun-core/commit/df35dc5))

### flow edits

- a step's options after a blank line go with it; CRLF flows parse ([6232bd0](https://github.com/foldrun-io/foldrun-core/commit/6232bd0))

### flow patterns

- duplicateStep, stepSource and pasteSteps — copy a step beside itself, copy and paste steps as markdown ([959667e](https://github.com/foldrun-io/foldrun-core/commit/959667e))

### flow rewriters

- a CRLF flow is edited as LF and stays CRLF ([b2ac9f0](https://github.com/foldrun-io/foldrun-core/commit/b2ac9f0))

### flow-patterns

- removeStep — delete one step, its options, renumber groups ([e742f9e](https://github.com/foldrun-io/foldrun-core/commit/e742f9e))
- orchestration patterns and team changes as line-level markdown edits ([90efddf](https://github.com/foldrun-io/foldrun-core/commit/90efddf))

### flows

- pause_when — a flow whose work is finished stops itself ([04965ec](https://github.com/foldrun-io/foldrun-core/commit/04965ec))

### flows/agents

- name what silently defaulted; deploy warns on an ungated outward step ([d5cf901](https://github.com/foldrun-io/foldrun-core/commit/d5cf901))

### git hooks

- pre-push checks the pushed commit in a worktree, not the working tree; a failed archive is not a clean scan ([358610c](https://github.com/foldrun-io/foldrun-core/commit/358610c))
- run pre-push checks without git's GIT_DIR ([894a34f](https://github.com/foldrun-io/foldrun-core/commit/894a34f))
- take the repo's own .gitleaks.toml when it has one ([2c6c63e](https://github.com/foldrun-io/foldrun-core/commit/2c6c63e))
- secrets, typecheck and tests before the push, not in CI ([5d4a022](https://github.com/foldrun-io/foldrun-core/commit/5d4a022))

### gitignore

- the ./data fallback, which holds a secret key ([4ffd2ee](https://github.com/foldrun-io/foldrun-core/commit/4ffd2ee))

### gitrepo

- resolveRestorePoint — a sha, ref, date or age to the commit on main a restore means ([20f20d7](https://github.com/foldrun-io/foldrun-core/commit/20f20d7))

### language

- — the language an agent works in, cascading like its clock ([aa54582](https://github.com/foldrun-io/foldrun-core/commit/aa54582))

### layout

- .foldrun-install marks an installation's data root ([de4a3be](https://github.com/foldrun-io/foldrun-core/commit/de4a3be))

### limits

- an API operation counts under the API it was built for, not the longest name it starts with ([bfcd09b](https://github.com/foldrun-io/foldrun-core/commit/bfcd09b))
- per-step call limits for every kind of tool, refused in the PreToolUse hook ([9674eb1](https://github.com/foldrun-io/foldrun-core/commit/9674eb1))

### notify

- durable webhook deliveries and one mail door with preferences and one-click unsubscribe ([8038fe4](https://github.com/foldrun-io/foldrun-core/commit/8038fe4))
- the test notification no longer names the platform in its subject ([c1eac69](https://github.com/foldrun-io/foldrun-core/commit/c1eac69))
- an account with its own sender gets all its mail from it — invites, resets, low balance too ([4aaf990](https://github.com/foldrun-io/foldrun-core/commit/4aaf990))

### operations

- allowlist fails closed ([25d4db6](https://github.com/foldrun-io/foldrun-core/commit/25d4db6))

### operator

- close an unanswered question on the proxy when ask_person times out ([2a8d91d](https://github.com/foldrun-io/foldrun-core/commit/2a8d91d))

### outward steps

- a failed verify's detail line no longer lets the step retry ([1cf315b](https://github.com/foldrun-io/foldrun-core/commit/1cf315b))

### platform hook

- syncPublicShares is asynchronous — share links are rows now, not a manifest ([fa522bf](https://github.com/foldrun-io/foldrun-core/commit/fa522bf))

### prompt

- find storage files by Read or Glob's path, never a climbing pattern ([ed684be](https://github.com/foldrun-io/foldrun-core/commit/ed684be))

### providers

- scrapingbee fetch, zenrows browser; exa description matches the fresh fetch ([da2b9a8](https://github.com/foldrun-io/foldrun-core/commit/da2b9a8))

### region

- — the country an agent works for, with everything it implies derived ([37a1474](https://github.com/foldrun-io/foldrun-core/commit/37a1474))

### retry

- an outward step whose tools ran and whose check then failed is not run again ([1f2d7be](https://github.com/foldrun-io/foldrun-core/commit/1f2d7be))

### Run verdicts

- a completed run that refused itself reads BLOCKED, not success ([a9fe528](https://github.com/foldrun-io/foldrun-core/commit/a9fe528))

### runner

- carry the step's index on its egress lease ([cea36e1](https://github.com/foldrun-io/foldrun-core/commit/cea36e1))
- the slim image ships fonts ([ed6d289](https://github.com/foldrun-io/foldrun-core/commit/ed6d289))
- a person's stop mid-step is said on the step ([a263e9c](https://github.com/foldrun-io/foldrun-core/commit/a263e9c))
- the rotation retry re-grants the model key before it commits the lease ([d88cb15](https://github.com/foldrun-io/foldrun-core/commit/d88cb15))

### runner image

- engine downloads retry; a missing engine leads the error; web.browse vendor_session; pinned UA drift warns ([905246f](https://github.com/foldrun-io/foldrun-core/commit/905246f))
- Debian 13 base, Lightpanda 0.4.1 ([dd5e1c8](https://github.com/foldrun-io/foldrun-core/commit/dd5e1c8))
- slim draws emoji, CJK, Devanagari and Thai; base pin under test ([91867ee](https://github.com/foldrun-io/foldrun-core/commit/91867ee))
- Xvfb by name, and /opt/browser/engines.json says which engines it has ([ecec5a0](https://github.com/foldrun-io/foldrun-core/commit/ecec5a0))
- pin Playwright to 1.63.0 ([ba074c5](https://github.com/foldrun-io/foldrun-core/commit/ba074c5))

### runtime

- take over an abandoned build claim atomically ([0da0fdd](https://github.com/foldrun-io/foldrun-core/commit/0da0fdd))
- a hash-pinned requirements.txt installs its pins, and the log says the hashes were not ([3b20788](https://github.com/foldrun-io/foldrun-core/commit/3b20788))
- a build claim names its holder and beats while it builds; failures end the wait ([6b429ac](https://github.com/foldrun-io/foldrun-core/commit/6b429ac))
- uv, checked cache hits, a slim image, and a shared layer ([7746263](https://github.com/foldrun-io/foldrun-core/commit/7746263))

### script tools

- a gallery program runs on the host when the library has no copy ([dd4eb1f](https://github.com/foldrun-io/foldrun-core/commit/dd4eb1f))

### secret-files

- one directory per step, so a fan-out's first finisher keeps its hands off the rest ([5aff799](https://github.com/foldrun-io/foldrun-core/commit/5aff799))

### secret-health

- a pluggable store; reads are async ([27c779d](https://github.com/foldrun-io/foldrun-core/commit/27c779d))

### secrets

- granting a script tool grants the secrets its file lists ([8bc2964](https://github.com/foldrun-io/foldrun-core/commit/8bc2964))

### Security

- SSRF guard and tenant isolation (foldrun-core) (#16) ([972b6a4](https://github.com/foldrun-io/foldrun-core/commit/972b6a4))

### self-hosting

- the runner image is built when the value is empty, not absent (#19) ([6ded4e4](https://github.com/foldrun-io/foldrun-core/commit/6ded4e4))

### slim browsing

- a full re-run after a lost slim go is the next try; a reconnect that met a closing pod is not "got through" ([96b437e](https://github.com/foldrun-io/foldrun-core/commit/96b437e))
- the slim go a lost browser pod ended is its own try; reconnect lines say when ([5324447](https://github.com/foldrun-io/foldrun-core/commit/5324447))
- a browsing step may run slim through the account's browser pod, with a safe fallback ([c32fc9c](https://github.com/foldrun-io/foldrun-core/commit/c32fc9c))

### SPEC

- a gate holds its group; check warns on a shared number or a gap ([ab41a16](https://github.com/foldrun-io/foldrun-core/commit/ab41a16))

### starter

- /v1/version and /v1/changelog in the shipped CLAUDE.md's route list ([083f312](https://github.com/foldrun-io/foldrun-core/commit/083f312))
- answer/message routes and the ask tool in the shipped CLAUDE.md ([6daa3b6](https://github.com/foldrun-io/foldrun-core/commit/6daa3b6))
- the canvas and CLI pattern verbs, and where a secret is declared, in every new account's CLAUDE.md ([5f775f0](https://github.com/foldrun-io/foldrun-core/commit/5f775f0))

### starter CLAUDE.md

- /restore, /v1/account/backups and /v1/me/onboarding in the route tables ([1f2da4c](https://github.com/foldrun-io/foldrun-core/commit/1f2da4c))
- the API conventions every call shares — Foldrun-Version, X-RateLimit-*, Idempotency-Key, /v1/openapi.json ([3b84005](https://github.com/foldrun-io/foldrun-core/commit/3b84005))
- a deploy that would delete stops; a coding agent tells the person, never adds --yes on its own ([13b1a41](https://github.com/foldrun-io/foldrun-core/commit/13b1a41))

### step-exec

- rewrite workspace/ in a PreToolUse hook, so reads reach the workspace too ([db54a46](https://github.com/foldrun-io/foldrun-core/commit/db54a46))

### storage

- a signed download's filename survives any alphabet ([dc5270b](https://github.com/foldrun-io/foldrun-core/commit/dc5270b))
- inline-safe types for more media and fonts; scaffold lists /storage/preview ([d41fc50](https://github.com/foldrun-io/foldrun-core/commit/d41fc50))
- preview types, and signed links that may say inline for them ([6da90b4](https://github.com/foldrun-io/foldrun-core/commit/6da90b4))
- the S3 driver signs with the pod's role when no static key is set ([c54c4fa](https://github.com/foldrun-io/foldrun-core/commit/c54c4fa))

### store

- seal what a move into the database leaves behind ([44385bd](https://github.com/foldrun-io/foldrun-core/commit/44385bd))
- seal billing.json, oauth-connections.json, secret-health.json and once/ in the account browser ([7b81016](https://github.com/foldrun-io/foldrun-core/commit/7b81016))

### subagents

- guard undeclared agents, keep the inbox off them, price at their model ([baa56ca](https://github.com/foldrun-io/foldrun-core/commit/baa56ca))
- every refusal names the agent that tried — path and shell checks too ([e5163d1](https://github.com/foldrun-io/foldrun-core/commit/e5163d1))
- delegate a job to a colleague with its own context and tools ([8a123b7](https://github.com/foldrun-io/foldrun-core/commit/8a123b7))

### The whole list

- SERP scrapers, Perplexity, Linkup, and web_browse: for a remote browser ([80f9b7b](https://github.com/foldrun-io/foldrun-core/commit/80f9b7b))

### tool test

- an oauth2 secret reaches the tool as a live token, as it does in a run ([afd37b9](https://github.com/foldrun-io/foldrun-core/commit/afd37b9))
- an operations: allowlist binds the tester too ([8be251c](https://github.com/foldrun-io/foldrun-core/commit/8be251c))

### tool-programs

- toolSecretNeeds — the secret names a script tool's file says it reads ([d06ce0b](https://github.com/foldrun-io/foldrun-core/commit/d06ce0b))

### tools

- retire files and bash too — write and code are the only names ([789a311](https://github.com/foldrun-io/foldrun-core/commit/789a311))
- write and code name the file and shell groups; web, fetch, WebSearch, WebFetch retired ([2d92d86](https://github.com/foldrun-io/foldrun-core/commit/2d92d86))

### translator

- every stop reason a provider can report ([8993cb0](https://github.com/foldrun-io/foldrun-core/commit/8993cb0))

### updateFlowStep

- limits — the step options panel writes {web.search: 10, calls: 300} on one line ([e4d1974](https://github.com/foldrun-io/foldrun-core/commit/e4d1974))

### vault

- every change under a cross-process lock, written atomically ([5974e66](https://github.com/foldrun-io/foldrun-core/commit/5974e66))

### verify

- no timeout: on the step, no clock on its check ([ba0c460](https://github.com/foldrun-io/foldrun-core/commit/ba0c460))
- a check gets what is left of the step's timeout, and a stop ends it ([67d6942](https://github.com/foldrun-io/foldrun-core/commit/67d6942))

### verify test

- run in a real workspace shape; escapes (../../../, absolute, workspace/../..) refused, both spellings of storage accepted ([65e9b83](https://github.com/foldrun-io/foldrun-core/commit/65e9b83))

### web

- remove web_search, web_fetch, web_browse and the SDK web aliases completely ([be223c0](https://github.com/foldrun-io/foldrun-core/commit/be223c0))
- one tool, eight actions, a web: block for who does each ([45533ae](https://github.com/foldrun-io/foldrun-core/commit/45533ae))

### web actions

- one registry of which provider does which action ([b68b8ff](https://github.com/foldrun-io/foldrun-core/commit/b68b8ff))

### web browse

- a pinned user_agent on engine chromium is compared with Chromium, not Google Chrome ([5b9d4ac](https://github.com/foldrun-io/foldrun-core/commit/5b9d4ac))

### web_browse

- live: true in the block keeps the page open between calls ([9ad07cc](https://github.com/foldrun-io/foldrun-core/commit/9ad07cc))
- version: — pick a specific build of the engine ([5e40d3e](https://github.com/foldrun-io/foldrun-core/commit/5e40d3e))
- engine: chrome is real Google Chrome, a fourth browser ([bc7534c](https://github.com/foldrun-io/foldrun-core/commit/bc7534c))
- accept headless: true|false in the agent's block ([ccaa6a7](https://github.com/foldrun-io/foldrun-core/commit/ccaa6a7))
- named identities in the browse settings, and axe-core in the runner image ([9116843](https://github.com/foldrun-io/foldrun-core/commit/9116843))
- chrome and safari, the names people use ([bdea4ce](https://github.com/foldrun-io/foldrun-core/commit/bdea4ce))
- seed localStorage, sessionStorage and IndexedDB from a secret ([617d6c3](https://github.com/foldrun-io/foldrun-core/commit/617d6c3))
- a cookie default must name its site ([95832f2](https://github.com/foldrun-io/foldrun-core/commit/95832f2))
- cookies: and cookie_domain: in the block, refused unless cookies: is a vault name ([b66fedb](https://github.com/foldrun-io/foldrun-core/commit/b66fedb))
- takes a settings block, not only a vendor name ([8c198dc](https://github.com/foldrun-io/foldrun-core/commit/8c198dc))

### web_browse block

- obscura engine, video, live_view; cdp vendor; editable file cap 512 KB ([8b30a94](https://github.com/foldrun-io/foldrun-core/commit/8b30a94))
- allowed_domains, deny, boundaries, init, extensions, webgpu, ignore_https_errors, state_key; engine lightpanda ([8884b62](https://github.com/foldrun-io/foldrun-core/commit/8884b62))

### web_search

- a settings block for the account's own engine ([e3f72f6](https://github.com/foldrun-io/foldrun-core/commit/e3f72f6))
- and web_fetch: take a search or fetch API, with your own key ([381dec7](https://github.com/foldrun-io/foldrun-core/commit/381dec7))

### web.browse.session

- what a vendor's own session is asked for, checked per vendor ([9b9b6a9](https://github.com/foldrun-io/foldrun-core/commit/9b9b6a9))

### when

- rows of <csv>, the reply for a shell verify:, and options a nested flow drops ([a2ddc55](https://github.com/foldrun-io/foldrun-core/commit/a2ddc55))

### workspace/

- a Node program started through the link is its own main module ([7535fe6](https://github.com/foldrun-io/foldrun-core/commit/7535fe6))

## [0.4.0] — 2026-09-15

- The step clocks stay referenced: a hanging tool call must not let the loop exit around them ([66be8f1](https://github.com/foldrun-io/foldrun-core/commit/66be8f1))
- A parked step's summary carries its instruction and when it last spoke ([27213c3](https://github.com/foldrun-io/foldrun-core/commit/27213c3))
- The step editor reads the option key from the regrouped option regex ([a93ea16](https://github.com/foldrun-io/foldrun-core/commit/a93ea16))
- schema:, parallel: and max_turns: — what a step returns, how wide it fans out, how long it may go ([8723c60](https://github.com/foldrun-io/foldrun-core/commit/8723c60))
- A JSON Schema validator small enough to read, with no dependency ([e9447d9](https://github.com/foldrun-io/foldrun-core/commit/e9447d9))
- A gate's notification carries one step-bound link per waiting step ([ad21a84](https://github.com/foldrun-io/foldrun-core/commit/ad21a84))
- hostSafeEnv is a ProcessEnv, so a host that requires NODE_ENV accepts it ([d993e8e](https://github.com/foldrun-io/foldrun-core/commit/d993e8e))
- A run index beside the records, so a list never parses every run ([85e4589](https://github.com/foldrun-io/foldrun-core/commit/85e4589))
- Every attempt on the record; the step's cost is their sum; a retry's share is what is left ([6c0716d](https://github.com/foldrun-io/foldrun-core/commit/6c0716d))
- An approval link decides one step, before a moment, once — and as somebody ([be7068b](https://github.com/foldrun-io/foldrun-core/commit/be7068b))
- A secret with a line break crosses into the container as a file, out loud ([3350b5e](https://github.com/foldrun-io/foldrun-core/commit/3350b5e))
- The in-process step ends at its timeout and on a stop, on a clock ([49b1ce2](https://github.com/foldrun-io/foldrun-core/commit/49b1ce2))
- One allowlisted host environment for every child a step spawns in-process ([a44ee8c](https://github.com/foldrun-io/foldrun-core/commit/a44ee8c))
- Read an option's value or refuse it; timeout: takes wait:'s units ([7983d77](https://github.com/foldrun-io/foldrun-core/commit/7983d77))
- An eval queues its run wherever a platform owns the queue ([535dd46](https://github.com/foldrun-io/foldrun-core/commit/535dd46))
- Hook tokens hang off the vault's key, made on first ask, never a dev constant ([429ea50](https://github.com/foldrun-io/foldrun-core/commit/429ea50))
- Scrub the reply, the conclusion and the data the way the events already were ([cd15270](https://github.com/foldrun-io/foldrun-core/commit/cd15270))
- csv and tsv are editable workspace files ([cbb92a0](https://github.com/foldrun-io/foldrun-core/commit/cbb92a0))
- Tell the executor a run is a test, so the cluster can deny its pod the world ([ba7c164](https://github.com/foldrun-io/foldrun-core/commit/ba7c164))
- Leave a trail when a run stops or fails between groups ([1b2ee30](https://github.com/foldrun-io/foldrun-core/commit/1b2ee30))
- Tell the platform how each oauth2 refresh went ([86f439a](https://github.com/foldrun-io/foldrun-core/commit/86f439a))
- Merge concurrent appends at write-back instead of overwriting ([f4f01f7](https://github.com/foldrun-io/foldrun-core/commit/f4f01f7))
- The platform's tools, on every account's shelf (#14) ([961d56a](https://github.com/foldrun-io/foldrun-core/commit/961d56a))
- build(deps-dev): bump @types/node from 22.20.1 to 26.5.0 (#4) ([4044fd3](https://github.com/foldrun-io/foldrun-core/commit/4044fd3))
- sdk bump zod pinned (#12) ([684b59d](https://github.com/foldrun-io/foldrun-core/commit/684b59d))
- Say what these hashes actually take (#11) ([def658f](https://github.com/foldrun-io/foldrun-core/commit/def658f))
- Bump typescript from 5.9.3 to 7.0.2 (#3) ([5ec5986](https://github.com/foldrun-io/foldrun-core/commit/5ec5986))
- Bump the actions group with 3 updates (#1) ([e6c1859](https://github.com/foldrun-io/foldrun-core/commit/e6c1859))
- The README told people to use a login the CLI refuses (#10) ([e06ff4e](https://github.com/foldrun-io/foldrun-core/commit/e06ff4e))
- Let GitHub see the licence (#8) ([8987169](https://github.com/foldrun-io/foldrun-core/commit/8987169))
- every CodeQL finding, closed ([12fc759](https://github.com/foldrun-io/foldrun-core/commit/12fc759))
- the record of why nothing happened, and whether a credential still works ([2c56e4d](https://github.com/foldrun-io/foldrun-core/commit/2c56e4d))
- the four gates between a trigger and a run, and who may answer a gate ([59ccd41](https://github.com/foldrun-io/foldrun-core/commit/59ccd41))

### audit

- what three reviewers and a re-read found ([3840300](https://github.com/foldrun-io/foldrun-core/commit/3840300))

### budget

- one grammar, a period, an agent's own cap, and unset means no limit ([418462b](https://github.com/foldrun-io/foldrun-core/commit/418462b))

### dependabot

- weekly, grouped ([064aac3](https://github.com/foldrun-io/foldrun-core/commit/064aac3))

### Dirent.parentPath only

- the deprecated .path fallback fails the box's typecheck ([a2a2dda](https://github.com/foldrun-io/foldrun-core/commit/a2a2dda))

### lint

- an address check that cannot be made slow by a flow file ([3d54582](https://github.com/foldrun-io/foldrun-core/commit/3d54582))

### platform

- edition() — the one question a commercial surface asks ([9ab0e79](https://github.com/foldrun-io/foldrun-core/commit/9ab0e79))

### release

- only stage the lockfile when git tracks it ([6fcf3c1](https://github.com/foldrun-io/foldrun-core/commit/6fcf3c1))

### Revert

- the LICENSE was never the problem (#9) ([ee516f3](https://github.com/foldrun-io/foldrun-core/commit/ee516f3))

### runner image

- build for another platform, named for it ([6fa8a26](https://github.com/foldrun-io/foldrun-core/commit/6fa8a26))

### secrets

- GCM is told its tag length ([6854fba](https://github.com/foldrun-io/foldrun-core/commit/6854fba))

### self-hosting

- ARM has no fallback, and say so ([5bde1db](https://github.com/foldrun-io/foldrun-core/commit/5bde1db))
- the platform, one container, one command — public ([120c970](https://github.com/foldrun-io/foldrun-core/commit/120c970))

### Test mode

- a run that exercises everything and changes nothing outside ([9faa9d3](https://github.com/foldrun-io/foldrun-core/commit/9faa9d3))

### three silent wrongs

- truncated instructions, markers matched in prose, the Test button ([8445735](https://github.com/foldrun-io/foldrun-core/commit/8445735))

### trailing whitespace

- trimEnd, not a regex ([3de915d](https://github.com/foldrun-io/foldrun-core/commit/3de915d))

### when

- and case: read the previous group's result, as documented ([bbcfb56](https://github.com/foldrun-io/foldrun-core/commit/bbcfb56))

## [0.3.0] — 2026-09-08

- the in-pod budget meter priced every step at Opus rates, and cache reads as fresh input ([476688f](https://github.com/foldrun-io/foldrun-core/commit/476688f))
- steps resume across drivers; retry: waits, and an evicted attempt comes back a size up ([276fd58](https://github.com/foldrun-io/foldrun-core/commit/276fd58))
- workspaceChanged fires from saveWorkspace, so a created workspace is seen too ([c57b3b1](https://github.com/foldrun-io/foldrun-core/commit/c57b3b1))
- Provider presets re-checked against every vendor's docs on 2026-09-06 ([84b7551](https://github.com/foldrun-io/foldrun-core/commit/84b7551))
- Store a run's files when it parks, not only when it ends ([11b363e](https://github.com/foldrun-io/foldrun-core/commit/11b363e))
- The platform seam lives on globalThis, one per process ([adaa40b](https://github.com/foldrun-io/foldrun-core/commit/adaa40b))
- OAuth presets in core, with LinkedIn ([93833d3](https://github.com/foldrun-io/foldrun-core/commit/93833d3))
- Evaluate every applied deploy, and say why an eval could not run ([c684f6d](https://github.com/foldrun-io/foldrun-core/commit/c684f6d))
- Platform mail is foldrun's: notifications, invites and the low-balance warning go through FOLDRUN_RESEND_API_KEY as hello@foldrun.io; agents bring their own ([84f5196](https://github.com/foldrun-io/foldrun-core/commit/84f5196))

### budget

- a hard cap — a step stops itself mid-turn at its share of the remainder ([991e95c](https://github.com/foldrun-io/foldrun-core/commit/991e95c))

### container

- host.docker.internal on run containers, so the egress proxy is reachable on Linux too ([cf694af](https://github.com/foldrun-io/foldrun-core/commit/cf694af))

### egress

- a lease is committed before each attempt; drain and release are async ([ae0772a](https://github.com/foldrun-io/foldrun-core/commit/ae0772a))
- the sandbox never holds a credential it only puts in a header ([3c33424](https://github.com/foldrun-io/foldrun-core/commit/3c33424))

### flows

- priority: high | normal | low — where a flow's runs stand in the queue ([fc6ad29](https://github.com/foldrun-io/foldrun-core/commit/fc6ad29))

### linkedin preset

- r_organization_admin, so a token can find its own pages ([2453c13](https://github.com/foldrun-io/foldrun-core/commit/2453c13))

### notify

- a gate email carries the question and the run's latest verdict line ([3d0b64e](https://github.com/foldrun-io/foldrun-core/commit/3d0b64e))
- a run notification is the account's mail, the platform's is the fallback ([da3d056](https://github.com/foldrun-io/foldrun-core/commit/da3d056))
- a test completing is nobody's news; script arguments accept a number ([de9cb90](https://github.com/foldrun-io/foldrun-core/commit/de9cb90))
- say why Resend refused, not just that it did ([9a5252e](https://github.com/foldrun-io/foldrun-core/commit/9a5252e))

### platform seam

- workspaceChanged; reconcile leaves runs another worker holds ([aa65f36](https://github.com/foldrun-io/foldrun-core/commit/aa65f36))

### preview

- named in SPEC.md and the scaffold's step table ([73118db](https://github.com/foldrun-io/foldrun-core/commit/73118db))
- on a gated step — what the approval box shows, declared ([b13fd8e](https://github.com/foldrun-io/foldrun-core/commit/b13fd8e))

### release

- publish by trusted publishing, not a stored token ([fb73350](https://github.com/foldrun-io/foldrun-core/commit/fb73350))

### release engineering

- changelog, tagged releases, CI, and the community files ([0f64c03](https://github.com/foldrun-io/foldrun-core/commit/0f64c03))

### runner

- FOLDRUN_WORKSPACE in every step's environment ([72ca745](https://github.com/foldrun-io/foldrun-core/commit/72ca745))
- wait out a busy provider before failing the step ([e72a59e](https://github.com/foldrun-io/foldrun-core/commit/e72a59e))
- a decision that lands while a gate is being parked is kept, not erased ([176f440](https://github.com/foldrun-io/foldrun-core/commit/176f440))

### runner image

- install firefox and webkit beside chromium ([d8baf83](https://github.com/foldrun-io/foldrun-core/commit/d8baf83))

### search

- an inverted index behind search_files, refreshed by mtime ([70cbffc](https://github.com/foldrun-io/foldrun-core/commit/70cbffc))

### store

- readFrontmatter, exported for the CLI ([02ee106](https://github.com/foldrun-io/foldrun-core/commit/02ee106))

### tools

- [desks] — what the account's other workspaces concluded, gathered host-side ([eaefa29](https://github.com/foldrun-io/foldrun-core/commit/eaefa29))

### translator

- Responses format driven live against api.openai.com ([f2a7b78](https://github.com/foldrun-io/foldrun-core/commit/f2a7b78))
- format responses — OpenAI's Responses API as the third wire ([d57cdc4](https://github.com/foldrun-io/foldrun-core/commit/d57cdc4))

## [0.2.0] — 2026-09-07

The first version published after the npm scope was wiped and recreated;
`0.1.x` is burned and cannot be reused.

- Agents, flows, tools, skills, evals and knowledge as one plain-text
  folder, with the parser, the checks and the run record.
- The step runner: one sandbox per step (a container, or whatever the
  platform seam registers), the workspace copied in and its changes copied
  back through a filter.
- ~30 model providers through one `provider:` block — Anthropic-shaped
  direct, Chat Completions and Responses through the in-sandbox translator.
- `foldrun check`'s rules, the eval runner, and the OKF conformance pass.

## [0.1.0] — 2026-09-05

First publish. Withdrawn with the scope wipe; do not install.

[0.2.0]: https://github.com/foldrun-io/foldrun-core/releases/tag/v0.2.0
