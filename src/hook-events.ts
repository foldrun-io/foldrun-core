import type { HookEvent } from "./frontmatter-fields.ts";
export { HOOK_EVENTS, HOOK_CAN, HOOK_ASK_EVENTS, type HookEvent } from "./frontmatter-fields.ts";

/** The events an agent fires, inside its own sandbox: a hook of another event
 *  named in an agent's `hooks:` (a start hook on an agent, for its direct runs)
 *  is not an agent hook. */
export const STEP_HOOK_EVENTS: ReadonlySet<HookEvent> = new Set([
  "tool.before", "tool.after", "agent.before", "agent.after",
  "model.before", "model.after", "subagent.before", "subagent.after",
  "memory.before", "compaction.before", "plugin",
]);
/** The events the runner asks about a run, outside any sandbox: they run where
 *  start hooks run (door.ts's engine — no filesystem, network, process or
 *  secrets), on what happened, never as the agent's process. */
export const RUN_HOOK_EVENTS: ReadonlySet<HookEvent> = new Set(["run.before", "run.after", "failure.before"]);
/** The platform's own events (platform-hooks.ts): asked by the platform where
 *  the thing happens — a gate decided, the egress proxy filling a secret or
 *  reaching a site, a notification leaving, a deploy — in the same engine as
 *  the runner's hooks, never as an agent's process. */
export const PLATFORM_HOOK_EVENTS: ReadonlySet<HookEvent> = new Set([
  "approval.before", "approval.after", "secret.before", "network.before",
  "notify.before", "deploy.before", "deploy.after",
]);
/** Runs in the sandboxed JavaScript engine, not as a process: a door's, the runner's or the platform's. */
export const isEngineHook = (on: HookEvent): boolean => on === "webhook.before" || RUN_HOOK_EVENTS.has(on) || PLATFORM_HOOK_EVENTS.has(on);
/** A hook that is not an agent's: named on an agent it does not gate its tools, and does not stop reuse. */
export const isRunHook = (on: unknown): boolean => typeof on === "string" && (RUN_HOOK_EVENTS.has(on as HookEvent) || PLATFORM_HOOK_EVENTS.has(on as HookEvent));
