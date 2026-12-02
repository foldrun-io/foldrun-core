// FOL-709: a shell verify: that prints a short declared secret (a PIN) must not
// put it on the run record: its detail line and its run-ending reason go
// through the same scrub as every other event.
//
// Events were scrubbed on the way in — every tool line, every script's
// stdout — but the reply, the conclusion and an `output: json` value were
// copied straight off the outcome. A model that quoted a script's output
// ("the key is sk-…") put a live credential on a record the dashboard
// renders to anyone who can read a run. Same scrub, every field.
//
//   node --test tests/verify-secret.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startFlowRun, waitForRun } from "../src/runner.ts";
import { setSecret } from "../src/secrets.ts";
import { registerPlatform, platform } from "../src/platform.ts";
import type { RunInContainerArgs, ContainerStepOutcome } from "../src/run-container.ts";

const PIN = "4821";

async function withFake(fake: (args: RunInContainerArgs) => Promise<ContainerStepOutcome>, body: () => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-redact-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION };
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  const prevIso = platform.isolation;
  registerPlatform({ isolation: { fake } });
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "agents/worker"), { recursive: true });
    fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(
      path.join(ws, "agents/worker/agent.md"),
      "---\nname: worker\ndescription: works\nsecrets: [PIN]\n---\n\nWork.\n",
    );
    setSecret("acme", "PIN", PIN, "desk");
    await body();
  } finally {
    registerPlatform({ isolation: prevIso });
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("a verify: shell's output and run-ending reason mask a short declared secret, and leave other numbers", async () => {
  await withFake(
    async (args) => {
      args.emit("error", "verify `./check.sh` → exit 1", { check: true });
      args.emit("error", `pin ${PIN} rejected after 48210 ms, 4821.50 total`, { check: true });
      return { status: "failed", result: "", costUsd: 0, failRun: `the pin ${PIN} is wrong` };
    },
    async () => {
      const run = startFlowRun("acme", "desk", [{ agent: "worker", instruction: "work", group: 1, optional: false, verify: "./check.sh" }], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
      const text = done!.steps[0].events.map((e) => e.text).join("\n");
      assert.match(text, /pin \[redacted:PIN\] rejected after 48210 ms, 4821\.50 total/);
      const raw = JSON.stringify(done);
      assert.ok(!/\b4821\b(?![.\d])/.test(raw.replace(/48210|4821\.50/g, "")), "the PIN is nowhere on the record");
      assert.ok(!raw.includes("the pin 4821"), "the run-ending reason is masked too");
    },
  );
});
