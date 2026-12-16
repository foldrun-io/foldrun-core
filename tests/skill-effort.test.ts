import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { platform, registerPlatform } from "../src/platform.ts";
import { startFlowRun, waitForRun } from "../src/runner.ts";
import type { RunInContainerArgs } from "../src/run-container.ts";

test("skill effort follows the engine model, endpoint, gateway and cloud catalogue clamp", async () => {
  const { fillSkillEffort, SKILL_EFFORT_TOKEN } = await import("../src/engine-loop.ts");
  const { clampEffort, parseModels } = await import("../src/catalog.ts");
  const prompt = `Do it at ${SKILL_EFFORT_TOKEN}.`;
  assert.equal(fillSkillEffort(prompt, "sonnet", "max", { ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-opus-4-5" }, false), "Do it at high.");
  assert.equal(fillSkillEffort(prompt, "kimi-k3", "medium", { ANTHROPIC_BASE_URL: "https://api.moonshot.ai/anthropic" }, false), "Do it at high.");
  assert.equal(fillSkillEffort(prompt, "moonshot/kimi-k3", "medium", {}, true), "Do it at high.");
  assert.equal(fillSkillEffort(prompt, "mimo/mimo-v2", "high", {}, true), "Do it at ${CLAUDE_EFFORT}.");
  const models = parseModels({ data: [{ id: "custom" }] });
  models[0].efforts = ["low", "medium"];
  const fitted = clampEffort({ baseUrl: "https://example.test", fetchedAt: "", models }, "custom", "max");
  assert.equal(fillSkillEffort(prompt, "custom", fitted.effort, {}, false), "Do it at medium.");
});

test("the runner fills the cloud task after fitting effort to the live catalogue", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-cloud-effort-"));
  const env = { FOLDRUN_DATA: dir, FOLDRUN_RUN_ISOLATION: "fake", ANTHROPIC_BASE_URL: "https://catalog.example" };
  const before = new Map(Object.keys(env).map((k) => [k, process.env[k]]));
  const isolation = platform.isolation;
  const calls: RunInContainerArgs[] = [];
  try {
    Object.assign(process.env, env);
    registerPlatform({ isolation: { fake: async (args) => {
      calls.push(args);
      return { status: "completed", result: "done", costUsd: 0, usage: null, timing: { sandboxMs: 1, firstOutputMs: null, totalMs: 10 } };
    } } });
    const ws = path.join(dir, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "agents/coder"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(path.join(ws, "agents/coder/agent.md"), "\uFEFF---\nname: coder\nmodel: custom\neffort: >-\n  max\n---\nWrite.\n");
    fs.mkdirSync(path.join(dir, "catalog"));
    fs.writeFileSync(path.join(dir, "catalog/catalog.example.json"), JSON.stringify({
      baseUrl: env.ANTHROPIC_BASE_URL, fetchedAt: new Date().toISOString(),
      models: [{ id: "custom", tools: true, reasoning: true, efforts: ["medium", "low"] }],
    }));
    const run = startFlowRun("acme", "desk", [{ agent: "coder", group: 1, optional: false, instruction: "Ship at ${FOLDRUN_SKILL_EFFORT}." }], "adhoc:coder");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(calls.length, 1, JSON.stringify(done?.steps[0]?.events));
    assert.equal(calls[0].input.effort, "medium");
    assert.match(calls[0].input.prompt, /Ship at medium\./);
  } finally {
    registerPlatform({ isolation });
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
