// @foldrun/core — the runtime.
//
// Everything needed to read a workspace of markdown files and run the agents
// in it. No server, no database, no account: point it at a folder.
//
// The hosted platform imports these same modules. That is deliberate — if the
// local version were a reduced copy it would rot, and running on a laptop
// would behave differently from running hosted. What the platform adds — a queue and
// its worker, metering and billing, pods on a cluster, per-account keys in a
// database, previews, share links, tenancy — lives in its own private package
// and plugs in through platform.ts. Nothing here imports it.

export * from "./src/layout.ts";
export * from "./src/paths.ts";
export * from "./src/store.ts";
export { renameWorkspaceFile } from "./src/source-rename.ts";
export { globMatcher } from "./src/engine-tools.ts";
export { flowCommandPaths } from "./src/retired-tool-path.ts";
export { isSkillAsset, attachmentSent } from "./src/deploy-file.ts";
export * from "./src/model-credential.ts";
export * from "./src/starter.ts";
export * from "./src/runner.ts";
export * from "./src/okf.ts";
export * from "./src/evals.ts";
export * from "./src/grades.ts";
export * from "./src/eval-compare.ts";
export * from "./src/flow-lint.ts";
export * from "./src/trigger-filter.ts";
export * from "./src/catalog.ts";
export * from "./src/model-probe.ts";
export * from "./src/providers.ts";
export * from "./src/translator.ts";
export * from "./src/arrange.ts";
export * from "./src/flow-patterns.ts";
export * from "./src/completions.ts";
export * from "./src/confine.ts";
export * from "./src/platform.ts";
export * from "./src/library.ts";
export * from "./src/tool-programs.ts";
export * from "./src/linkable.ts";
export * from "./src/refs.ts";
export * from "./src/tool-names.ts";
export * from "./src/tool-sort.ts";
export * from "./src/history.ts";
export * from "./src/zip.ts";
export * from "./src/package.ts";
export * from "./src/storage.ts";
export * from "./src/secrets.ts";
export * from "./src/oauth-presets.ts";
export * from "./src/oauth-token.ts";
export * from "./src/oauth-discovery.ts";
export * from "./src/oauth-assertion.ts";
export * from "./src/oauth-device.ts";
export * from "./src/oauth-dpop.ts";
export * from "./src/secret-files.ts";
export * from "./src/notify.ts";
export * from "./src/webhook.ts";
export * from "./src/approvals.ts";
export * from "./src/run-budget.ts";
export * from "./src/credits.ts";
export * from "./src/deploy.ts";
export * from "./src/agent-import.ts";
export * from "./src/account.ts";

export { projectPaths } from "./src/project-inventory.ts";
export { projectVocabulary } from "./src/project-vocabulary.ts";
export { frontmatterJsonSchema } from "./src/frontmatter-json-schema.ts";
