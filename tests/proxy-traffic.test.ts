// Traffic slice 2, the runner's side of the shadow meter: a step gives every
// lease the same meter id, so the proxy keeps one receipt for it; the runner
// reads that receipt after each go and after release, and sets (never adds)
// step.proxyTraffic from it.
//
//   node --test tests/proxy-traffic.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startFlowRun, waitForRun } from "../src/runner.ts";
import { registerPlatform, platform } from "../src/platform.ts";
import type { FlowStep } from "../src/store.ts";
import type { EgressLease } from "../src/egress.ts";
import type { RunInContainerArgs, ContainerStepOutcome } from "../src/run-container.ts";

test("one meter id per step across its leases; proxyTraffic is the receipt as last read, set not added", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-proxy-traffic-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION, key: process.env.ANTHROPIC_API_KEY };
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  process.env.ANTHROPIC_API_KEY ??= "sk-ant-api03-test-key-0000000000";
  const before = { isolation: platform.isolation, egress: platform.egress };
  // The proxy's receipt for each meter id: what its relays have counted.
  const receipts = new Map<string, number>();
  const meters: (string | undefined)[] = [];
  let released = 0;
  const lease = async (a: { meter?: string }): Promise<EgressLease> => {
    meters.push(a.meter);
    return {
      url: "http://egress.test/e/tok",
      proxy: "http" + "://foldrun:tok_abcdefghijklmnop1234@egress.test:8090",
      enforce: false,
      commit: async () => {},
      drainLog: async () => [],
      traffic: async () => {
        const rx = receipts.get(a.meter!) ?? 0;
        return rx ? { rxBytes: rx, txBytes: rx / 10, exemptRxBytes: 0, exemptTxBytes: 0 } : null;
      },
      release: async () => {
        released += 1;
        // A relay the release closed flushes its last bytes after it.
        receipts.set(a.meter!, (receipts.get(a.meter!) ?? 0) + 5);
      },
    } as unknown as EgressLease;
  };
  let goes = 0;
  registerPlatform({
    isolation: {
      fake: async (args: RunInContainerArgs): Promise<ContainerStepOutcome> => {
        goes += 1;
        // Each go's relays add to the step's receipt (several goes, one meter id).
        const m = meters.at(-1)!;
        receipts.set(m, (receipts.get(m) ?? 0) + 1_000);
        void args;
        return goes === 1 ? { status: "failed", result: "no", costUsd: 0 } : { status: "completed", result: "ok", costUsd: 0 };
      },
    },
    egress: { lease } as never,
  });
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "agents", "a"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents", "a", "agent.md"), "---\nname: a\ndescription: x\n---\n\nWork.\n");
    fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    const step: FlowStep = { agent: "a", instruction: "go", group: 1, optional: false, retry: 1 };
    const run = startFlowRun("acme", "desk", [step], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 30_000);
    assert.equal(done?.status, "completed");
    assert.equal(goes, 2, "the retry: attempt ran");
    assert.ok(meters.length >= 2, `a lease per attempt: ${meters.length}`);
    assert.equal(new Set(meters).size, 1, `one meter id for the step's every lease: ${JSON.stringify(meters)}`);
    assert.match(meters[0]!, /^[0-9a-f-]{36}$/);
    const s = done!.steps[0]!;
    assert.equal(s.meterId, meters[0]);
    assert.equal(released, meters.length);
    // Two goes of 1000 bytes, plus 5 flushed after each release: the
    // receipt's own total, read after the last release.
    assert.equal(s.proxyTraffic?.rxBytes, 2_000 + 5 * released, JSON.stringify(s.proxyTraffic));
    assert.ok(s.proxyTraffic?.at, "when it was read");
  } finally {
    registerPlatform(before as never);
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso], ["ANTHROPIC_API_KEY", prev.key]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
