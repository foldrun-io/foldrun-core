// Stop at the model and pod boundaries. Both runs load the same project from disk.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import test from "node:test";
import { platform, registerPlatform } from "../src/platform.ts";
import { workspaceDir } from "../src/store.ts";
import type { ExecOptions } from "../src/step-exec.ts";
import type { ContainerStepInput } from "../src/run-container.ts";
export * from "../src/step-exec.ts";

function settings(s: ExecOptions | ContainerStepInput) {
  return { model: s.model, effort: s.effort, allowed: s.allowed, limits: s.limits,
    maxTurns: s.maxTurns, timeoutSec: s.timeoutSec, toolSearch: s.toolSearch, capture: s.capture };
}
let local: ReturnType<typeof settings> | undefined;
export async function executeStep(opts: ExecOptions) {
  local = settings(opts);
  return { status: "completed", result: "ok", costUsd: 0 };
}

test("one project resolves the same agent settings in-process and at pod dispatch", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "field-places-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = { FOLDRUN_DATA: process.env.FOLDRUN_DATA, FOLDRUN_RUN_ISOLATION: process.env.FOLDRUN_RUN_ISOLATION,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
  t.after(() => { for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  process.env.FOLDRUN_DATA = root;
  process.env.ANTHROPIC_API_KEY = "test-only";
  const hook = registerHooks({ resolve(name, context, next) {
    if (context.parentURL?.endsWith("/src/runner.ts") && name === "./step-exec.ts") return { url: import.meta.url, shortCircuit: true };
    return next(name, context);
  } });
  t.after(() => hook.deregister());
  const { startFlowRun, waitForRun } = await import("../src/runner.ts");
  const ws = workspaceDir("team", "desk");
  const dir = path.join(ws, "agents/reader");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nmodel: sonnet\nobservability: {capture: metadata}\n---\n");
  fs.writeFileSync(path.join(dir, "agent.md"), "---\ndescription: Reads.\ntools: [read]\ntool_search: false\neffort: low\ntimeout: 37s\nmax_turns: 3\nguardrail: {limits: {read: 2}}\n---\nRead.\n");
  let cloud: ReturnType<typeof settings> | undefined;
  const isolation = platform.isolation;
  t.after(() => registerPlatform({ isolation }));
  registerPlatform({ isolation: { k8s: async ({ input }) => {
    cloud = settings(input);
    return { status: "completed", result: "ok", costUsd: 0 };
  } } });
  for (const place of ["local", "k8s"]) {
    if (place === "local") delete process.env.FOLDRUN_RUN_ISOLATION;
    else process.env.FOLDRUN_RUN_ISOLATION = place;
    const run = startFlowRun("team", "desk", [{ agent: "reader", group: 1, optional: false, instruction: "read" }], "check");
    const done = (await waitForRun("team", "desk", run.id, 10000)).run;
    assert.equal(done?.status, "completed", JSON.stringify(done?.steps[0]?.events));
  }
  assert.ok(local && cloud);
  assert.deepEqual(local, cloud);
  assert.equal(local.timeoutSec, 37);
  assert.equal(local.maxTurns, 3);
  assert.equal(local.capture, "metadata");
  assert.equal(local.toolSearch, false);
  assert.equal(local.effort, "low");
  assert.equal(local.limits?.read, 2);
});
