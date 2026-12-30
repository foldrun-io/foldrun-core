import { test } from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OVERLOAD_RETRIES, keepInterruptedCalls, createFlowRun, driveRun, reconcileAllRuns, reconcileRuns, isAuthRefusal, launchCaps, startFlowRun, waitForRun, isModelConnectionLost, dropRetrySafe, wroteToolCallAsText, TEXT_CALL_NOTE } from "../src/runner.ts";
import { parseFlow, readRun, writeRun, runComputeMeter, billedTokenCost, type FlowStep } from "../src/store.ts";
import { registerPlatform, platform } from "../src/platform.ts";
import type { RunInContainerArgs, ContainerStepOutcome } from "../src/run-container.ts";
import { fingerprint, parseRuntime } from "../src/runtime.ts";
import { setSecret } from "../src/secrets.ts";
import { readSecretHashes, readStorageBaseline, writeSecretHashes, writeStorageBaseline } from "../src/step-state.ts";
import { fakeRecords } from "./fake-records.ts";
import { getFile, listStorage, putFile, storageBaseline, readFileBytes } from "../src/storage.ts";
import { matchesRunFilter } from "../src/runs-filter.ts";

// The retry policy and the resume, exercised through a fake executor
// registered under FOLDRUN_RUN_ISOLATION=fake. The fake sees exactly what
// the k8s executor sees — the args — and answers what a cluster would.

type Fake = (args: RunInContainerArgs) => Promise<ContainerStepOutcome>;

async function withFake(fake: Fake, resumable: boolean, body: (ws: string) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-retry-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION, base: process.env.FOLDRUN_RETRY_BASE_MS };
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  process.env.FOLDRUN_RETRY_BASE_MS = "40"; // 40 ms, 80 ms, … instead of 15 s, 30 s, …
  const prevIso = platform.isolation;
  const prevRes = platform.sandboxResumable;
  registerPlatform({ isolation: { fake }, sandboxResumable: (kind) => resumable && kind === "fake" });
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "agents/worker"), { recursive: true });
    fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\nname: worker\ndescription: works\n---\n\nWork.\n");
    await body(ws);
  } finally {
    registerPlatform({ isolation: prevIso, sandboxResumable: prevRes });
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso], ["FOLDRUN_RETRY_BASE_MS", prev.base]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const step = (extra: Partial<FlowStep> = {}): FlowStep => ({ agent: "worker", instruction: "work", group: 1, optional: false, ...extra });

test("retry: waits with backoff, and an OOM-killed attempt comes back one size up", async () => {
  const seen: { size?: string; at: number }[] = [];
  const fake: Fake = async (args) => {
    seen.push({ size: args.size, at: Date.now() });
    if (seen.length === 1) return { status: "failed", result: null, costUsd: null, reason: "OOMKilled (exit 137)" };
    if (seen.length === 2) return { status: "failed", result: null, costUsd: null, reason: "Evicted: ephemeral-storage" };
    return { status: "completed", result: "done", costUsd: 0 };
  };
  await withFake(fake, false, async () => {
    const run = startFlowRun("acme", "desk", [step({ retry: 2 })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    const s = done!.steps[0];
    assert.equal(s.attempts, 3);
    assert.equal(s.sizeUp, "heavy", "large → heavy after the OOM; heavy stays heavy after the eviction");
    assert.deepEqual(seen.map((x) => x.size), ["large", "heavy", "heavy"], "the executor was asked for the bigger class");
    const waits = s.events.filter((e) => /retrying in \d+s/.test(e.text));
    assert.equal(waits.length, 2);
    assert.match(waits[0].text, /at size: heavy/);
    assert.ok(s.events.some((e) => /sandbox ended: OOMKilled/.test(e.text)), "the cluster's reason is on the record");
    // The second wait is longer than the first: backoff, not a fixed pause.
    assert.ok(seen[2].at - seen[1].at >= 60, `second wait ${seen[2].at - seen[1].at}ms should be ~80ms`);
    assert.equal(s.sandbox, null, "no sandbox left on a settled step");
  });
});

function grantWeb(ws: string, args = "{ action: which, actions: steps, live: session }") {
  fs.mkdirSync(path.join(ws, "tools/web"), { recursive: true });
  fs.writeFileSync(path.join(ws, "tools/web/tool.md"), `---\ntransport: script\nname: web\nrun: run.mjs\nargs: ${args}\n---\n`);
  fs.writeFileSync(path.join(ws, "tools/web/run.mjs"), "");
  fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\nname: worker\ntools: [web]\n---\nWork.");
}

test("a custom web script keeps the ordinary memory preset and gets no browser telemetry", async t => {
  const old = process.env.FOLDRUN_RUNNER_MEMORY;
  t.after(() => { if (old === undefined) delete process.env.FOLDRUN_RUNNER_MEMORY; else process.env.FOLDRUN_RUNNER_MEMORY = old; });
  process.env.FOLDRUN_RUNNER_MEMORY = "1Gi";
  const seen: RunInContainerArgs[] = [];
  await withFake(async args => {
    seen.push(args);
    return { status: "failed", reason: "OOMKilled", result: null, costUsd: null };
  }, false, async ws => {
    grantWeb(ws, "{ action: which }");
    const run = startFlowRun("acme", "desk", [step()], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(seen[0].input.scripts[0].name, "web");
    assert.equal(seen[0].limits?.memory, "1Gi");
    assert.equal(seen[0].env.FOLDRUN_STEP_MEMORY_BYTES, undefined);
    assert.ok(!done!.steps[0].events.some(e => e.browser));
  });
});

test("reattaching counts only the current sandbox's OOM and uses its original reservation", async () => {
  for (const mode of ["reason only", "persisted", "replayed", "legacy checkpoint"]) {
    await withFake(async args => {
      args.checkpoint?.("pod-abc", 2);
      if (mode === "replayed") args.emit("error", "OOMKilled", { browser: { kind: "browser.oom", limitBytes: 123 } });
      return { status: "failed", reason: "OOMKilled", result: null, costUsd: null };
    }, true, async ws => {
      grantWeb(ws);
      const run = createFlowRun("acme", "desk", [step()], "f", "running");
      const s = run.steps[0];
      s.status = "running";
      s.attempts = 1;
      s.holding = { cpus: 1, memGiB: 4, diskGiB: 12 };
      const since = new Date().toISOString();
      // Two goes can share a timestamp. Only old checkpoints need the clock.
      const legacy = mode === "legacy checkpoint";
      s.events.push({ t: legacy ? new Date(0).toISOString() : since, type: "error", text: "earlier sandbox", browser: { kind: "browser.oom", limitBytes: 1 } });
      s.sandbox = { kind: "fake", ref: "pod-abc", consumed: 2, since, eventsFrom: legacy ? undefined : s.events.length };
      if (mode !== "reason only") s.events.push({ t: since, type: "error", text: "OOMKilled", browser: { kind: "browser.oom", limitBytes: 456 } });
      writeRun("acme", "desk", run);
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
      const events = readRun("acme", "desk", run.id)!.steps[0].events;
      assert.deepEqual(events.flatMap(e => e.browser?.kind === "browser.oom" ? [e.browser.limitBytes] : []),
        [1, mode === "reason only" ? 4 * 2 ** 30 : 456], mode);
    });
  }
});

test("a browsing step records one confirmed OOM per sandbox, including executors that only return the reason", async () => {
  let calls = 0;
  await withFake(async args => {
    if (++calls === 2) args.emit("error", "OOMKilled", { browser: { kind: "browser.oom", limitBytes: 123 } });
    return { status: "failed", reason: "OOMKilled (exit 137)", result: null, costUsd: null };
  }, false, async ws => {
    grantWeb(ws);
    const run = startFlowRun("acme", "desk", [step({ retry: 1 })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    const limits = done!.steps[0].events.flatMap(e => e.browser?.kind === "browser.oom" ? [e.browser.limitBytes] : []);
    assert.equal(limits.length, 2);
    assert.ok(limits[0]! > 0);
    assert.equal(limits[1], 123);
  });
});

test("compute reaches the sandbox and the bill, and an OOM retry retains explicit limits", async () => {
  const seen: RunInContainerArgs["limits"][] = [];
  const heldDuring: unknown[] = [];
  const fake: Fake = async (args) => {
    seen.push(args.limits);
    // A resumable executor says its sandbox exists at checkpoint 0 (after
    // any wait for room); only then does the step hold its figures.
    heldDuring.push(readRun("acme", "desk", args.runId!)?.steps[0]?.holding ?? null);
    args.checkpoint?.("pod-x", 0);
    heldDuring.push(readRun("acme", "desk", args.runId!)?.steps[0]?.holding ?? null);
    if (seen.length === 1) return { status: "failed", result: null, costUsd: null, reason: "OOMKilled (exit 137)" };
    return { status: "completed", result: "done", costUsd: 0 };
  };
  const prev = { c: process.env.FOLDRUN_RUNNER_CPUS, m: process.env.FOLDRUN_RUNNER_MEMORY };
  process.env.FOLDRUN_RUNNER_CPUS = "2";
  process.env.FOLDRUN_RUNNER_MEMORY = "2Gi";
  try {
    await withFake(fake, true, async (ws) => {
      fs.writeFileSync(
        path.join(ws, "agents/worker/agent.md"),
        "---\nname: worker\ndescription: works\nguardrail:\n  compute: { vcpu: 1, memory: 3Gi }\n---\n\nWork.\n",
      );
      const run = startFlowRun("acme", "desk", [step({ retry: 1 })], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
      assert.equal(done?.status, "completed");
      const s = done!.steps[0];
      assert.deepEqual(seen[0], { cpus: "1", memory: "3Gi", disk: "8Gi" });
      assert.deepEqual(seen[1], { cpus: "1", memory: "3Gi", disk: "20Gi" });
      assert.deepEqual(s.reserved, { cpus: 1, memGiB: 3, diskGiB: 20 });
      assert.deepEqual(s.compute, { vcpu: 1, memory: "3Gi" });
      assert.deepEqual(readRun("acme", "desk", run.id)!.steps[0].compute, s.compute);
      assert.deepEqual(heldDuring.slice(0, 2), [null, { cpus: 1, memGiB: 3, diskGiB: 8 }]);
      assert.equal(s.holding, null, "nothing held once the attempt ended");
    });
  } finally {
    for (const [k, v] of [["FOLDRUN_RUNNER_CPUS", prev.c], ["FOLDRUN_RUNNER_MEMORY", prev.m]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("a step whose driver died can reattach to a sandbox started with legacy compute fields", async () => {
  const calls: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => {
    calls.push(args);
    return { status: "completed", result: "carried on", costUsd: 0 };
  };
  await withFake(fake, true, async (ws) => {
    fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\nname: worker\nsize: large\nresources: {cpu: 1}\n---\nWork.\n");
    // The record a rolled worker leaves behind: the step running, its pod
    // named, two lines already applied, attempt 1 of 2.
    const run = createFlowRun("acme", "desk", [step({ retry: 1 })], "f", "running");
    run.steps[0].status = "running";
    run.steps[0].attempts = 1;
    run.steps[0].sandbox = { kind: "fake", ref: "pod-abc", consumed: 2, since: new Date().toISOString() };
    run.steps[0].holding = { cpus: 1, memGiB: 4, diskGiB: 12 };
    writeRun("acme", "desk", run);
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    const done = readRun("acme", "desk", run.id)!;
    assert.equal(done.status, "completed");
    assert.equal(done.steps[0].result, "carried on");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].resume, { ref: "pod-abc", consumed: 2, diskGiB: 12 }, "the executor was given the existing sandbox and its disk allowance");
    assert.equal(done.steps[0].attempts, 1, "a resume is the same attempt, not a retry");
    assert.deepEqual(done.steps[0].reserved, { cpus: 1, memGiB: 4, diskGiB: 12 }, "reattach keeps the sandbox’s original compute");
    assert.ok(done.steps[0].events.some((e) => /re-attaching to the running sandbox \(pod-abc, 2 lines already applied\)/.test(e.text)));
    assert.equal(done.steps[0].sandbox, null);
    assert.ok(fs.existsSync(path.join(ws, "runs", `${run.id}.json`)));
  });
});

test("the same orphan is run again from the start when the executor cannot resume", async () => {
  const calls: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => {
    calls.push(args);
    return { status: "completed", result: "from scratch", costUsd: 0 };
  };
  await withFake(fake, false, async () => {
    const run = createFlowRun("acme", "desk", [step()], "f", "running");
    run.steps[0].status = "running";
    run.steps[0].sandbox = { kind: "fake", ref: "pod-abc", consumed: 2, since: new Date().toISOString() };
    writeRun("acme", "desk", run);
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    const done = readRun("acme", "desk", run.id)!;
    assert.equal(done.status, "completed");
    assert.equal(calls[0].resume ?? null, null, "no resume for an executor that cannot");
    assert.deepEqual(done.steps[0].tries?.map(t => t.ours), ["worker_lost", undefined]);
    assert.ok(done.steps[0].events.some((e) => /interrupted mid-run/.test(e.text)));
  });
});

test("reattaching without billing hooks keeps the sandbox's launch model and source after an agent edit", async () => {
  const calls: RunInContainerArgs[] = [];
  await withFake(async (args) => {
    calls.push(args);
    return { status: "completed", result: "carried on", costUsd: 0 };
  }, true, async (ws) => {
    const run = createFlowRun("acme", "desk", [step()], "f", "running");
    run.modelOverride = "haiku";
    Object.assign(run.steps[0], {
      status: "running",
      attempts: 1,
      model: "haiku",
      modelSource: "flow",
      sandbox: { kind: "fake", ref: "pod-abc", consumed: 2, since: new Date().toISOString() },
    });
    writeRun("acme", "desk", run);
    fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\nname: worker\ndescription: works\nmodel: opus\n---\n\nWork.\n");

    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    const done = readRun("acme", "desk", run.id)!;
    assert.equal(done.status, "completed");
    assert.deepEqual(calls.map(({ resume, input }) => [resume?.ref, input.model]), [["pod-abc", "haiku"]]);
    assert.deepEqual([done.steps[0].model, done.steps[0].modelSource], ["haiku", "flow"]);
    assert.deepEqual(done.steps[0].tries?.map(({ model, modelSource }) => [model, modelSource]), [["haiku", "flow"]]);
    assert.equal(matchesRunFilter(done, { model: "haiku" }), true);
    assert.equal(matchesRunFilter(done, { model: "opus" }), false);
  });
});

test("a legacy live sandbox keeps the flow settings that overrode its agent at launch", async () => {
  const calls: RunInContainerArgs[] = [];
  await withFake(async (args) => {
    calls.push(args);
    return { status: "completed", result: "carried on", costUsd: 0 };
  }, true, async (ws) => {
    fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\nname: worker\ndescription: works\nmodel: opus\neffort: high\n---\n\nWork.\n");
    const run = createFlowRun("acme", "desk", [step()], "f", "running");
    run.modelOverride = "haiku";
    run.effortOverride = "low";
    Object.assign(run.steps[0], {
      status: "running",
      attempts: 1,
      sandbox: { kind: "fake", ref: "pod-legacy", consumed: 2, since: new Date().toISOString() },
    });
    writeRun("acme", "desk", run);

    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    const done = readRun("acme", "desk", run.id)!;
    assert.equal(done.status, "completed");
    assert.deepEqual(calls.map(({ resume, input }) => [resume?.ref, input.model, input.effort]), [["pod-legacy", "haiku", "low"]]);
    assert.deepEqual(done.steps[0].tries?.map(({ model, modelSource, requestedEffort, effortSource }) =>
      [model, modelSource, requestedEffort, effortSource]), [["haiku", "flow", "low", "flow"]]);
  });
});

// 27 Oct 2026: a restart while one step of a group was still waiting for
// room (running, no sandbox yet) swept EVERY pod of the run — the sibling
// about to re-attach to its pod found it gone and failed.
test("the orphan sweep keeps the sandboxes its siblings re-attach to, and is not a stop", async () => {
  const calls: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => {
    calls.push(args);
    return { status: "completed", result: "done", costUsd: 0 };
  };
  const swept: { runId: string; keep: readonly string[] }[] = [];
  let stopped = 0;
  const prev = { orphans: platform.killOrphanSandboxes, all: platform.killRunSandboxes };
  registerPlatform({ killOrphanSandboxes: (runId, keep) => void swept.push({ runId, keep }), killRunSandboxes: () => void (stopped += 1) });
  try {
    await withFake(fake, true, async () => {
      const run = createFlowRun("acme", "desk", [step(), step()], "f", "running");
      run.steps[0].status = "running";
      run.steps[0].attempts = 1;
      run.steps[0].sandbox = { kind: "fake", ref: "pod-abc", consumed: 3, since: new Date().toISOString() };
      run.steps[1].status = "running"; // waiting for room when the worker went: no pod yet
      run.steps[1].attempts = 1;
      writeRun("acme", "desk", run);
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
      const done = readRun("acme", "desk", run.id)!;
      assert.equal(done.status, "completed");
      assert.deepEqual(swept, [{ runId: run.id, keep: ["pod-abc"] }], "only the orphan is swept; the re-attaching pod is kept");
      assert.equal(stopped, 0, "the whole-run kill (a stop) is not used");
      const resumes = calls.map((c) => c.resume ?? null);
      assert.ok(resumes.some((r) => r?.ref === "pod-abc"), "the sibling re-attached");
      assert.ok(resumes.some((r) => r === null), "the orphan ran again from the start");
    });
  } finally {
    registerPlatform({ killOrphanSandboxes: prev.orphans, killRunSandboxes: prev.all });
  }
});

// 27 Oct 2026: a flow's compute: is each run's pool — stamped on the run when
// it is first driven — and a step holds and is billed for its disk too.
test("a run carries its flow's compute:, and a step's disk is held, waited with and billed", async () => {
  const seen: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => {
    seen.push(args);
    args.room!.waiting("node full", "node");
    args.checkpoint?.("pod-1", 0);
    return { status: "completed", result: "ok", costUsd: 0, timing: { sandboxMs: 0, totalMs: 10_000 } };
  };
  await withFake(fake, true, async (ws) => {
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\ncompute: { vcpu: 1, memory: 6Gi }\n---\n");
    fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
    fs.writeFileSync(path.join(ws, "flows/f.md"), "---\ncompute: { vcpu: 2, disk: 20Gi }\n---\n\n1. [[worker]] — work\n");
    fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\nname: worker\ndescription: works\ncompute: { vcpu: 4, memory: 8Gi, disk: 30Gi }\n---\n\nWork.\n");
    const run = createFlowRun("acme", "desk", [step()], "f", "running");
    // Older records stamped the pool without a flowCaps object for a compute-only flow.
    delete run.flowCaps;
    writeRun("acme", "desk", run);
    fs.writeFileSync(path.join(ws, "flows/f.md"), "---\ncompute: { vcpu: 2, disk: 10Gi }\n---\n\n1. [[worker]] — work\n");
    registerPlatform({ sandboxComputeCaps: async () => ({ vcpu: 3, memGiB: 4, diskGiB: 25 }) });
    try {
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    } finally {
      registerPlatform({ sandboxComputeCaps: undefined });
    }
    const done = readRun("acme", "desk", run.id)!;
    assert.deepEqual(done.compute, { vcpu: 2, diskGiB: 20 }, "the flow's pool, on the run");
    assert.deepEqual(done.steps[0].reserved, { cpus: 1, memGiB: 4, diskGiB: 20 }, "the smallest value in each dimension reaches the meter");
    assert.deepEqual(seen[0].limits, { cpus: "1", memory: "4Gi", disk: "20Gi" });
    assert.equal(runComputeMeter(done).diskGibSecs, 200, "10 s × 20 GiB");
    assert.equal(seen[0].room?.key, `${run.id}#0`, "its tie-break key");
  });
});

test("a launch can lower the run pool while agents keep smaller sandbox limits", async () => {
  await withFake(async () => { throw new Error("unexpected launch"); }, false, async (ws) => {
    fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\ncompute: { vcpu: 1 }\n---\n");
    const flow = parseFlow("f.md", "---\ncompute: { vcpu: 4 }\n---\n\n1. [[worker]] — work\n2. [[worker]] — work again\n");
    const caps = { compute: { vcpu: 2 } };
    const nested = flow.steps.map(step => ({ ...step, nestedCaps: [{ compute: { vcpu: 0.5 } }] }));
    assert.deepEqual(launchCaps("acme", "desk", nested, flow, caps), caps);
    assert.throws(() => launchCaps("acme", "desk", flow.steps, flow, { compute: { vcpu: 5 } }), { code: "cap_override" });
  });
});

// 27 Oct 2026: a step with no room to start waits — no time limit — and,
// when nothing else of its group is under way, its run waits in the queue
// instead of holding the worker. The wait is not a try.
test("a step with no room sends its run back to the queue, spends no retry, and starts there later", async () => {
  let full = true;
  const calls: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => {
    calls.push(args);
    if (full) {
      args.room!.waiting("the account's pool is full");
      if (args.room!.mayDefer()) return { status: "failed", deferred: "the account's pool is full", result: null, costUsd: null };
      throw new Error("expected to be allowed to wait in the queue");
    }
    args.checkpoint?.("pod-1", 0);
    return { status: "completed", result: "ran", costUsd: 0 };
  };
  const prev = process.env.FOLDRUN_ROOM_PARK_AFTER_SEC;
  process.env.FOLDRUN_ROOM_PARK_AFTER_SEC = "0";
  try {
    await withFake(fake, true, async () => {
      const run = createFlowRun("acme", "desk", [step({ retry: 1 })], "f", "running");
      writeRun("acme", "desk", run);
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { parkOnApproval: true });
      const parked = readRun("acme", "desk", run.id)!;
      assert.equal(parked.status, "queued", "back in the queue");
      assert.ok(parked.parkedAt);
      const s = parked.steps[0];
      assert.equal(s.status, "pending");
      assert.equal(s.roomWait?.why, "the account's pool is full");
      assert.equal(s.resumeAttempt, 1);
      assert.equal((s.tries ?? []).length, 0, "no try on the record");
      const since = s.roomWait!.since;

      // Claimed again, still no room: the same place in line.
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { parkOnApproval: true });
      const again = readRun("acme", "desk", run.id)!;
      assert.equal(again.status, "queued");
      assert.equal(again.steps[0].roomWait?.since, since, "its age is kept");
      assert.equal(calls[1].room?.since, since, "and handed to the room gate");

      full = false;
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { parkOnApproval: true });
      const done = readRun("acme", "desk", run.id)!;
      assert.equal(done.status, "completed");
      assert.equal(done.steps[0].attempts, 1, "still its first attempt — the waits spent none of retry: 1");
      assert.equal(done.steps[0].roomWait, null, "cleared once its sandbox existed");
      assert.equal(done.steps[0].resumeAttempt, null);
    });
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_ROOM_PARK_AFTER_SEC;
    else process.env.FOLDRUN_ROOM_PARK_AFTER_SEC = prev;
  }
});

// 9 Dec 2026, the burst test: a sandbox that exists but waits for a machine
// said nothing for 180 s. The executor now says so the moment the cluster
// does; the step carries it, since when, until it is placed.
test("a sandbox waiting for a machine is on the step at once, keeps its first moment as it is refined, and is gone once placed", async () => {
  const seen: ReturnType<typeof readRun>[] = [];
  let runId = "";
  const fake: Fake = async (args) => {
    args.checkpoint?.("pod-1", 0);
    args.room!.placing!("placement");
    seen.push(readRun("acme", "desk", runId));
    await new Promise((r) => setTimeout(r, 15));
    args.room!.placing!("machine");
    seen.push(readRun("acme", "desk", runId));
    args.room!.placing!(null);
    seen.push(readRun("acme", "desk", runId));
    args.room!.placing!("capacity");
    return { status: "completed", result: "ran", costUsd: 0 };
  };
  await withFake(fake, true, async () => {
    const run = createFlowRun("acme", "desk", [step()], "f", "running");
    runId = run.id;
    writeRun("acme", "desk", run);
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, []);
    const [first, refined, placed] = seen.map((r) => r!.steps[0].placementWait);
    assert.equal(first?.kind, "placement");
    assert.ok(first?.since && Date.parse(first.since) > 0);
    assert.equal(refined?.kind, "machine");
    assert.equal(refined?.since, first?.since, "refined, not restarted: the wait began at the first word");
    assert.equal(placed, null, "placed: cleared at once");
    const done = readRun("acme", "desk", run.id)!;
    assert.equal(done.status, "completed");
    assert.equal(done.steps[0].placementWait, null, "the attempt over: no wait left on the record, whatever the executor said last");
  });
});

test("a re-attach to the same sandbox keeps its wait for a machine and when it began (Codex r1)", async () => {
  const since = new Date(Date.now() - 90_000).toISOString();
  let atResume: unknown = "unset";
  let atOutput: unknown = "unset";
  let runId = "";
  const fake: Fake = async (args) => {
    // A re-attaching executor checkpoints the same sandbox at 0 lines.
    args.checkpoint?.("pod-abc", 0);
    atResume = readRun("acme", "desk", runId)!.steps[0].placementWait;
    // Its first line of output: placed, whatever was said (Codex r7).
    args.checkpoint?.("pod-abc", 1);
    args.emit?.("info", "a line");
    atOutput = readRun("acme", "desk", runId)!.steps[0].placementWait;
    return { status: "completed", result: "carried on", costUsd: 0 };
  };
  await withFake(fake, true, async () => {
    const run = createFlowRun("acme", "desk", [step()], "f", "running");
    runId = run.id;
    run.steps[0].status = "running";
    run.steps[0].attempts = 1;
    run.steps[0].sandbox = { kind: "fake", ref: "pod-abc", consumed: 0, since };
    run.steps[0].placementWait = { since, kind: "capacity" };
    writeRun("acme", "desk", run);
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    assert.deepEqual(atResume, { since, kind: "capacity" }, "the same pod is still waiting, since the same moment");
    assert.equal(atOutput, null, "output from it: placed");
  });
});

test("a sandbox recovery throws away takes its wait for a machine with it (Codex r1)", async () => {
  let atStart: unknown = "unset";
  let runId = "";
  const fake: Fake = async () => {
    atStart = readRun("acme", "desk", runId)!.steps[0].placementWait;
    return { status: "completed", result: "from scratch", costUsd: 0 };
  };
  await withFake(fake, false, async () => {
    const run = createFlowRun("acme", "desk", [step()], "f", "running");
    runId = run.id;
    run.steps[0].status = "running";
    run.steps[0].attempts = 1;
    run.steps[0].sandbox = { kind: "fake", ref: "pod-gone", consumed: 0, since: new Date().toISOString() };
    run.steps[0].placementWait = { since: new Date().toISOString(), kind: "placement" };
    writeRun("acme", "desk", run);
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    assert.equal(atStart, null, "the new attempt does not start under the lost pod's wait");
  });
});

test("an abandoned run closed by reconcile, or refused for needs this worker lacks, keeps no wait for a machine (Codex r2)", async () => {
  await withFake(async () => ({ status: "completed", result: "x", costUsd: 0 }), true, async () => {
    const since = new Date().toISOString();
    const run = createFlowRun("acme", "desk", [step()], "f", "running");
    run.steps[0].status = "running";
    run.steps[0].sandbox = { kind: "fake", ref: "pod-a", consumed: 0, since };
    run.steps[0].placementWait = { since, kind: "capacity" };
    writeRun("acme", "desk", run);
    reconcileRuns("acme", Date.now() + 7 * 24 * 3600_000);
    const closed = readRun("acme", "desk", run.id)!;
    assert.equal(closed.status, "failed");
    assert.equal(closed.steps[0].placementWait, null);

    const other = createFlowRun("acme", "desk", [step()], "f", "running");
    other.needs = ["a-feature-from-the-future"];
    other.steps[0].status = "running";
    other.steps[0].sandbox = { kind: "fake", ref: "pod-b", consumed: 0, since };
    other.steps[0].placementWait = { since, kind: "machine" };
    writeRun("acme", "desk", other);
    await driveRun("acme", "desk", readRun("acme", "desk", other.id)!);
    const refused = readRun("acme", "desk", other.id)!;
    assert.equal(refused.status, "failed");
    assert.equal(refused.steps[0].placementWait, null);
  });
});

test("whatever path ends a step, its record keeps no wait for a machine; a running one, or one pending to re-attach, keeps it (Codex r3)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-pw-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    fs.mkdirSync(path.join(root, "acme/workspaces/desk/runs"), { recursive: true });
    const since = new Date().toISOString();
    const run = createFlowRun("acme", "desk", [step(), step(), step(), step(), step()], "f", "running");
    const box = { kind: "fake", ref: "p", consumed: 0, since };
    const st = ["running", "pending", "skipped", "failed", "pending"] as const;
    run.steps.forEach((s, i) => {
      s.status = st[i];
      s.placementWait = { since, kind: "machine" };
    });
    run.steps[1].sandbox = box; // pending to re-attach
    writeRun("acme", "desk", run);
    const back = readRun("acme", "desk", run.id)!;
    assert.deepEqual(back.steps.map((s) => s.placementWait?.kind ?? null), ["machine", "machine", null, null, null]);
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an ended run keeps no wait for a machine even on a step still marked running; back at the room gate, none either (Codex r4)", async () => {
  let atRoom: unknown = "unset";
  let runId = "";
  const fake: Fake = async (args) => {
    args.checkpoint?.("pod-1", 0);
    args.room!.placing!("placement");
    // The executor drops that pod unstarted and asks for room for a new one.
    args.room!.waiting("the account's pool is full");
    atRoom = readRun("acme", "desk", runId)!.steps[0].placementWait;
    args.checkpoint?.("pod-2", 0);
    return { status: "completed", result: "ran", costUsd: 0 };
  };
  await withFake(fake, true, async () => {
    const run = createFlowRun("acme", "desk", [step()], "f", "running");
    runId = run.id;
    writeRun("acme", "desk", run);
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, []);
    assert.equal(atRoom, null);
    const since = new Date().toISOString();
    const ended = createFlowRun("acme", "desk", [step()], "f", "running");
    ended.status = "failed";
    ended.steps[0].status = "running";
    ended.steps[0].sandbox = { kind: "fake", ref: "p", consumed: 0, since };
    ended.steps[0].placementWait = { since, kind: "capacity" };
    writeRun("acme", "desk", ended);
    assert.equal(readRun("acme", "desk", ended.id)!.steps[0].placementWait, null);
  });
});

// A run waiting in the queue is claimed every 20 s; a look that finds no
// room must not grow its trail by an attempt's worth of lines each time.
test("a run claimed again with still no room looks quietly and parks again", async () => {
  let calls = 0;
  const fake: Fake = async () => {
    calls += 1;
    return { status: "completed", result: "ran", costUsd: 0 };
  };
  const asked: { since: string; cpus: number }[] = [];
  let room: string | null = "8 of this account's 8 vCPU is held";
  const prev = { check: platform.roomCheck, park: process.env.FOLDRUN_ROOM_PARK_AFTER_SEC };
  registerPlatform({ roomCheck: async (ask) => (asked.push({ since: ask.since, cpus: ask.cpus }), room) });
  process.env.FOLDRUN_ROOM_PARK_AFTER_SEC = "0";
  try {
    await withFake(fake, true, async () => {
      const since = new Date(Date.now() - 5 * 60_000).toISOString();
      // Two copies of one agent: the second would wait on the first's reply
      // (the prompt-cache gate) and say so on its trail — Codex review.
      const run = createFlowRun("acme", "desk", [step(), step()], "f", "running");
      for (const s of run.steps) {
        s.roomWait = { since, why: "8 of this account's 8 vCPU is held", cpus: 2, memGiB: 4 };
        s.resumeAttempt = 1;
      }
      writeRun("acme", "desk", run);
      const before = readRun("acme", "desk", run.id)!.steps.map((s) => s.events.length);
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { parkOnApproval: true });
      const parked = readRun("acme", "desk", run.id)!;
      assert.equal(calls, 0, "the executor was not called");
      assert.equal(parked.status, "queued");
      assert.deepEqual(parked.steps.map((s) => s.events.length), before, "nothing added to either trail");
      assert.deepEqual(asked, [{ since, cpus: 2 }, { since, cpus: 2 }]);

      room = null;
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { parkOnApproval: true });
      assert.equal(calls, 2);
      assert.equal(readRun("acme", "desk", run.id)!.status, "completed");
    });
  } finally {
    registerPlatform({ roomCheck: prev.check });
    if (prev.park === undefined) delete process.env.FOLDRUN_ROOM_PARK_AFTER_SEC;
    else process.env.FOLDRUN_ROOM_PARK_AFTER_SEC = prev.park;
  }
});

// Seen on a local run 27 Oct 2026: an executor that cannot report its
// sandbox (Docker) never calls checkpoint, so the step that ran — and
// failed — still read as waiting for room.
test("a step that ran is no longer waiting for room, on an executor with no checkpoint", async () => {
  const fake: Fake = async () => ({ status: "failed", result: null, costUsd: 0 });
  await withFake(fake, false, async () => {
    const run = createFlowRun("acme", "desk", [step()], "f", "running");
    run.steps[0].roomWait = { since: new Date().toISOString(), why: "full", cpus: 1, memGiB: 1 };
    writeRun("acme", "desk", run);
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    const done = readRun("acme", "desk", run.id)!;
    assert.equal(done.steps[0].status, "failed");
    assert.equal(done.steps[0].roomWait, null);
  });
});

// Codex review: a call after the first in one attempt (here a busy
// provider's retry) must wait for room where it is — a "deferred" there
// would have been read as the attempt's own failure.
test("only the first sandbox call of an attempt may send the run to the queue", async () => {
  const deferAllowed: boolean[] = [];
  const fake: Fake = async (args) => {
    deferAllowed.push(args.room!.mayDefer());
    if (deferAllowed.length === 1) {
      args.checkpoint?.("pod-1", 0);
      args.emit("error", "API Error: 529 overloaded_error (retry-after: 1)");
      return { status: "failed", result: null, costUsd: 0 };
    }
    return { status: "completed", result: "ran", costUsd: 0 };
  };
  const prev = process.env.FOLDRUN_ROOM_PARK_AFTER_SEC;
  process.env.FOLDRUN_ROOM_PARK_AFTER_SEC = "0";
  try {
    await withFake(fake, true, async () => {
      const run = createFlowRun("acme", "desk", [step()], "f", "running");
      run.steps[0].roomWait = { since: new Date(Date.now() - 60_000).toISOString(), why: "full", cpus: 1, memGiB: 1 };
      writeRun("acme", "desk", run);
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { parkOnApproval: true });
      assert.deepEqual(deferAllowed, [true, false], "the provider's retry was not allowed to defer");
      assert.equal(readRun("acme", "desk", run.id)!.status, "completed");
    });
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_ROOM_PARK_AFTER_SEC;
    else process.env.FOLDRUN_ROOM_PARK_AFTER_SEC = prev;
  }
});

test("a waiting step stays in its driver while a sibling runs, and a foreground run never parks", async () => {
  let release!: () => void;
  const siblingDone = new Promise<void>((r) => (release = r));
  const seen: boolean[] = [];
  const fake: Fake = async (args) => {
    if (args.input.prompt.includes("long")) {
      args.checkpoint?.("pod-long", 0);
      await siblingDone;
      return { status: "completed", result: "long done", costUsd: 0 };
    }
    args.room!.waiting("node full");
    seen.push(args.room!.mayDefer());
    release();
    // the sibling ends; then the wait may move to the queue
    await new Promise((r) => setTimeout(r, 50));
    const now = args.room!.mayDefer();
    seen.push(now);
    return now ? { status: "failed", deferred: "node full", result: null, costUsd: null } : { status: "completed", result: "short", costUsd: 0 };
  };
  const prev = process.env.FOLDRUN_ROOM_PARK_AFTER_SEC;
  process.env.FOLDRUN_ROOM_PARK_AFTER_SEC = "0";
  try {
    await withFake(fake, true, async (ws) => {
      // Two agents: one agent's copies wait for the first one's reply (the
      // prompt-cache gate), which would hold the short step behind the long.
      fs.mkdirSync(path.join(ws, "agents/helper"), { recursive: true });
      fs.writeFileSync(path.join(ws, "agents/helper/agent.md"), "---\nname: helper\ndescription: helps\n---\n\nHelp.\n");
      const run = createFlowRun("acme", "desk", [step({ instruction: "long work" }), step({ agent: "helper", instruction: "short work" })], "f", "running");
      writeRun("acme", "desk", run);
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { parkOnApproval: true });
      assert.deepEqual(seen, [false, true], "held while the sibling ran, free to park once it ended");
      const parked = readRun("acme", "desk", run.id)!;
      assert.equal(parked.status, "queued");
      assert.equal(parked.steps[0].status, "completed");
      assert.equal(parked.steps[1].status, "pending");

      seen.length = 0;
      const fg = createFlowRun("acme", "desk", [step({ instruction: "short work" })], "f", "running");
      writeRun("acme", "desk", fg);
      await driveRun("acme", "desk", readRun("acme", "desk", fg.id)!);
      assert.deepEqual(seen, [false, false], "a foreground run waits where it is");
      assert.equal(readRun("acme", "desk", fg.id)!.status, "completed");
    });
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_ROOM_PARK_AFTER_SEC;
    else process.env.FOLDRUN_ROOM_PARK_AFTER_SEC = prev;
  }
});

test("a parked rerun rebuilds the writer's secrets before harvest and keeps its own step times", async t => {
  const prev = process.env.FOLDRUN_ROOM_PARK_AFTER_SEC;
  process.env.FOLDRUN_ROOM_PARK_AFTER_SEC = "0";
  t.after(() => {
    if (prev === undefined) delete process.env.FOLDRUN_ROOM_PARK_AFTER_SEC;
    else process.env.FOLDRUN_ROOM_PARK_AFTER_SEC = prev;
  });
  let full = true;
  await withFake(async args => {
    if (full && String(args.input.agentRel).endsWith("worker")) {
      args.room!.waiting("full");
      return { status: "failed", deferred: "full", result: null, costUsd: null };
    }
    return { status: "completed", result: "done", costUsd: 0 };
  }, true, async ws => {
    const token = "opaque-writer-value";
    const toolToken = "opaque-script-value";
    setSecret("acme", "WRITER_TOKEN", token, "desk");
    setSecret("acme", "TOOL_TOKEN", toolToken, "desk");
    fs.mkdirSync(path.join(ws, "agents/writer"));
    fs.writeFileSync(path.join(ws, "agents/writer/agent.md"), "---\nname: writer\nsecrets: [WRITER_TOKEN]\ntools: [render]\n---\nWrite.");
    fs.mkdirSync(path.join(ws, "tools/render"), { recursive: true });
    fs.writeFileSync(path.join(ws, "tools/render/tool.md"), "---\ntransport: script\nname: render\nrun: run.mjs\nsecrets: [TOOL_TOKEN]\n---\n");
    fs.writeFileSync(path.join(ws, "tools/render/run.mjs"), "");
    const run = createFlowRun("acme", "desk", [step(), step({ agent: "writer", group: 2 }), step({ group: 3 })], "f", "queued");
    run.rerunOf = { run: "source", step: 2 };
    const old = "2020-01-01T00:00:00.000Z";
    for (const s of run.steps) s.startedAt = s.finishedAt = old;
    Object.assign(run.steps[0], { status: "completed", carriedFrom: "source" });
    writeRun("acme", "desk", run);
    const drive = async () => {
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { parkOnApproval: true });
      return readRun("acme", "desk", run.id)!;
    };
    const parked = await drive();
    assert.equal(parked.status, "queued");
    assert.equal(parked.steps[0].startedAt, old);
    assert.equal(parked.steps[1].status, "completed");
    for (const s of parked.steps.slice(1)) {
      assert.ok(s.startedAt && s.startedAt >= run.startedAt);
      assert.notEqual(s.finishedAt, old);
    }
    // Parking dropped runSecrets. Simulate a subsequent drive crashing
    // after materialization, while only the secretless step remains.
    await writeStorageBaseline(ws, "acme", "desk", run.id, storageBaseline("acme", "desk"));
    const dir = path.join(ws, "storage");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "reel.mp4"), "clean reel");
    fs.writeFileSync(path.join(dir, "debug.txt"), token);
    fs.writeFileSync(path.join(dir, "tool.txt"), toolToken);
    const again = await drive();
    assert.equal(again.status, "queued");
    const reel = getFile("acme", "desk", "reel.mp4");
    assert.ok(reel);
    assert.equal(reel.secret, undefined, "the share link can still serve this file");
    assert.equal(getFile("acme", "desk", "debug.txt")?.secret, "it holds the secret WRITER_TOKEN");
    assert.equal(getFile("acme", "desk", "tool.txt")?.secret, "it holds the secret TOOL_TOKEN");
    full = false;
    const done = await drive();
    assert.equal(done.status, "completed");
    assert.equal(done.steps[2].startedAt, parked.steps[2].startedAt);
    assert.ok(!done.steps[0].events.some(e => e.text.startsWith("files:")));
    assert.equal(done.steps[1].events.filter(e => e.text.startsWith("files: kept ")).length, 1);
    assert.ok(done.steps[1].events.some(e => e.text.includes("it holds the secret WRITER_TOKEN")));
    assert.ok(!JSON.stringify(done).includes(token));
  });
});

for (const change of ["rotated", "undeclared", "replaced with OAuth"]) {
  test(`recovery protects files when a writer credential is ${change} without refreshing tokens`, async t => {
    const previous = platform.noteOAuthRefresh;
    const refreshes: string[] = [];
    registerPlatform({ noteOAuthRefresh: async (_, name) => { refreshes.push(name); return undefined; } });
    t.after(() => registerPlatform({ noteOAuthRefresh: previous }));
    await withFake(async args => {
      if (args.input.agentRel.endsWith("worker")) {
        args.room!.waiting("full");
        return { status: "failed", deferred: "full", result: null, costUsd: null };
      }
      return { status: "completed", result: "done", costUsd: 0 };
    }, true, async ws => {
      const token = "opaque-historical-value";
      setSecret("acme", "WRITER_TOKEN", token, "desk");
      const agent = path.join(ws, "agents/writer/agent.md");
      fs.mkdirSync(path.dirname(agent));
      fs.writeFileSync(agent, "---\nname: writer\nsecrets: [WRITER_TOKEN]\n---\nWrite.");
      const run = createFlowRun("acme", "desk", [step({ agent: "writer" }), step({ group: 2 })], "f", "queued");
      writeRun("acme", "desk", run);
      const drive = () => driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { parkOnApproval: true });
      await drive();
      assert.equal(readRun("acme", "desk", run.id)?.status, "queued");
      const hashes = await readSecretHashes(ws, "acme", "desk", run.id);
      assert.ok(hashes?.includes(createHash("sha256").update(token).digest("hex")));
      assert.ok(!JSON.stringify(hashes).includes(token));
      if (change === "rotated") setSecret("acme", "WRITER_TOKEN", "new-opaque-value", "desk");
      // An insecure endpoint would fail locally and report a refresh attempt.
      else if (change === "replaced with OAuth") setSecret("acme", "WRITER_TOKEN", '@oauth2 {"token_url":"http://invalid.test"}', "desk", "oauth2");
      else fs.writeFileSync(agent, "---\nname: writer\n---\nWrite.");
      await writeStorageBaseline(ws, "acme", "desk", run.id, {});
      fs.writeFileSync(path.join(ws, "storage/debug.txt"), token);
      await drive();
      assert.deepEqual(refreshes, []);
      assert.match(getFile("acme", "desk", "debug.txt")?.secret ?? "", /secrets could not be checked again/);
    });
  });
}

test("an unstarted conditional step's unavailable credential cannot withhold a clean file", async () => {
  await withFake(async args => {
    fs.writeFileSync(path.join(args.workspaceRoot, "storage/clean.txt"), "clean");
    return { status: "completed", result: "done", costUsd: 0 };
  }, true, async ws => {
    fs.mkdirSync(path.join(ws, "agents/unused"));
    fs.writeFileSync(path.join(ws, "agents/unused/agent.md"), "---\nname: unused\nsecrets: [UNAVAILABLE]\n---\nWrite.");
    const run = createFlowRun("acme", "desk", [step(), step({ agent: "unused", group: 2, when: "WRITE" })], "f", "queued");
    writeRun("acme", "desk", run);
    await driveRun("acme", "desk", run);
    assert.equal(run.steps[1].status, "skipped");
    const file = getFile("acme", "desk", "clean.txt");
    assert.ok(file);
    assert.equal(file.secret, undefined);
  });
});

test("a failed drive marker write still lets the current drive save outputs", async () => {
  await withFake(async args => {
    fs.writeFileSync(path.join(args.workspaceRoot, "storage/result.txt"), "finished");
    return { status: "completed", result: "done", costUsd: 0 };
  }, true, async ws => {
    const run = createFlowRun("acme", "desk", [step()], "f", "queued");
    fs.mkdirSync(path.join(ws, "runs", run.id, "storage-drive"), { recursive: true });
    await driveRun("acme", "desk", run);
    assert.equal(run.status, "completed");
    assert.ok(run.steps[0].events.some(e => e.type === "error" && e.text.includes("storage-drive")));
    assert.equal((await readFileBytes("acme", "desk", "result.txt"))?.toString(), "finished");
  });
});

test("a named platform route does not withhold clean files after a park", async t => {
  const previous = { modelSupply: platform.modelSupply, egress: platform.egress };
  t.after(() => registerPlatform(previous));
  registerPlatform({ egress: { lease: async () => ({ url: "http://egress.test/e/tok", commit: async () => {}, drainLog: async () => [], release: async () => {} }) } });
  let named = 0;
  registerPlatform({ modelSupply: (_tenant, want) => {
    if (want) named++;
    return { kind: "foldrun", provider: want?.provider ?? "anthropic", tiers: {} };
  } });
  let attempts = 0;
  await withFake(async args => {
    if (++attempts === 2) {
      args.room!.waiting("full");
      return { status: "failed", deferred: "full", result: null, costUsd: null };
    }
    if (attempts === 3) fs.writeFileSync(path.join(args.workspaceRoot, "storage/clean.txt"), "clean");
    return { status: "completed", result: "done", costUsd: 0 };
  }, true, async () => {
    const run = createFlowRun("acme", "desk", [step({ model: "deepseek/deepseek-chat" }), step({ group: 2 })], "f", "queued");
    await driveRun("acme", "desk", run, null, [], { parkOnApproval: true });
    assert.equal(run.status, "queued");
    assert.ok(named > 0);
    const before = named;
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    assert.equal(named, before);
    const file = getFile("acme", "desk", "clean.txt");
    assert.ok(file);
    assert.equal(file.secret, undefined);
  });
});

test("refusing a partially driven run recovers finished work from the matching disk", async () => {
  await withFake(async () => assert.fail("refused run started"), true, async ws => {
    const run = createFlowRun("acme", "desk", [step(), step({ group: 2 })], "f", "running");
    run.drivenAt = new Date().toISOString();
    run.needs = ["future-feature"];
    run.steps[0].status = "completed";
    writeRun("acme", "desk", run);
    await writeStorageBaseline(ws, "acme", "desk", run.id, {});
    await writeSecretHashes(ws, "acme", "desk", run.id, []);
    fs.mkdirSync(path.join(ws, "storage"), { recursive: true });
    fs.writeFileSync(path.join(ws, "storage/draft.txt"), "draft");
    await driveRun("acme", "desk", run);
    assert.equal(run.status, "failed");
    assert.equal((await readFileBytes("acme", "desk", "draft.txt"))?.toString(), "draft");
    assert.equal(getFile("acme", "desk", "draft.txt")?.secret, undefined);
  });
});

test("failed materialization cannot use another drive's baseline to overwrite the store", async () => {
  await withFake(async () => ({ status: "completed", result: "done", costUsd: 0 }), true, async ws => {
    const run = createFlowRun("acme", "desk", [step()], "f", "queued");
    writeRun("acme", "desk", run);
    for (const name of ["a.txt", "b.txt"]) await putFile("acme", "desk", name, Buffer.from("current"), "upload");
    const baseline = storageBaseline("acme", "desk");
    await writeStorageBaseline(ws, "acme", "desk", run.id, baseline);
    fs.rmSync(path.join(ws, "runs", run.id, "storage-drive"));
    // A directory blocks the first copy before the stale mirror is refreshed.
    const [blocked, stale] = Object.keys(baseline);
    fs.mkdirSync(path.join(ws, "storage", blocked), { recursive: true });
    fs.writeFileSync(path.join(ws, "storage", stale), "old");
    await driveRun("acme", "desk", run);
    assert.equal(run.status, "completed");
    assert.ok(run.steps[0].events.some(e => e.text.includes("could not be brought in")));
    assert.equal((await readFileBytes("acme", "desk", stale))?.toString(), "current");
    assert.deepEqual(storageBaseline("acme", "desk"), baseline, "no stale conflict copy");
  });
});

test("a prepared host runtime leaves its paths out of credential history", async t => {
  const previous = process.env.FOLDRUN_EXECUTOR;
  t.after(() => {
    if (previous === undefined) delete process.env.FOLDRUN_EXECUTOR;
    else process.env.FOLDRUN_EXECUTOR = previous;
  });
  await withFake(async () => assert.fail("host step"), false, async ws => {
    delete process.env.FOLDRUN_RUN_ISOLATION;
    process.env.FOLDRUN_EXECUTOR = "host";
    const fp = fingerprint(parseRuntime({ npm: ["example"] })!);
    const cache = path.join(process.env.FOLDRUN_DATA!, "acme/.runtimes", fp);
    fs.mkdirSync(path.join(cache, "node_modules/example"), { recursive: true });
    fs.mkdirSync(path.join(cache, "node_modules/.bin"));
    fs.writeFileSync(path.join(cache, "node_modules/example/package.json"), "{}");
    fs.writeFileSync(path.join(cache, ".ready"), "{}");
    fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\nname: worker\nruntime: { npm: [example] }\n---\nWork.");
    const run = createFlowRun("acme", "desk", [step()], "f", "queued");
    run.snapshot = { id: "unsupported-on-host" }; // Stop before calling a model.
    writeRun("acme", "desk", run);
    await driveRun("acme", "desk", run);
    assert.ok(run.steps[0].events.some(e => e.text.includes(`runtime ${fp}: cached`)));
    const hashes = await readSecretHashes(ws, "acme", "desk", run.id);
    assert.ok(hashes);
    for (const value of [path.join(cache, "node_modules"), path.join(cache, "node_modules/.bin") + path.delimiter + process.env.PATH]) {
      assert.ok(!hashes.includes(createHash("sha256").update(value).digest("hex")));
    }
  });
});

test("a resumed attempt preserves the gap in truncated credential history", async () => {
  await withFake(async args => {
    fs.writeFileSync(path.join(args.workspaceRoot, "storage/clean.txt"), "clean");
    return { status: "completed", result: "done", costUsd: 0 };
  }, true, async ws => {
    const run = createFlowRun("acme", "desk", [step(), step({ group: 2 })], "f", "queued");
    run.steps[0].status = "completed";
    writeRun("acme", "desk", run);
    const file = path.join(ws, "runs", run.id, "secret-hashes.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '["partial');
    const old = file + ".old";
    fs.linkSync(file, old);
    await driveRun("acme", "desk", run);
    assert.equal(run.status, "completed");
    assert.match(getFile("acme", "desk", "clean.txt")?.secret ?? "", /secrets could not be checked again/);
    assert.ok((await readSecretHashes(ws, "acme", "desk", run.id))?.includes("unknown"));
    assert.equal(fs.readFileSync(old, "utf8"), '["partial', "history was replaced atomically, not truncated in place");
  });
});

test("an unresolved earlier secret still withholds a file on pickup", async () => {
  await withFake(async () => ({ status: "completed", result: "done", costUsd: 0 }), true, async ws => {
    fs.mkdirSync(path.join(ws, "agents/writer"));
    fs.writeFileSync(path.join(ws, "agents/writer/agent.md"), "---\nname: writer\nsecrets: [UNAVAILABLE]\n---\nWrite.");
    const run = createFlowRun("acme", "desk", [step({ agent: "writer" }), step({ group: 2 })], "f", "queued");
    run.steps[0].status = "completed";
    run.drivenAt = run.parkedAt = new Date().toISOString();
    fs.mkdirSync(path.join(ws, "runs", run.id), { recursive: true });
    await writeStorageBaseline(ws, "acme", "desk", run.id, {});
    fs.mkdirSync(path.join(ws, "storage"), { recursive: true });
    fs.writeFileSync(path.join(ws, "storage", "draft.txt"), "cannot tell");
    writeRun("acme", "desk", run);
    await driveRun("acme", "desk", run);
    assert.match(getFile("acme", "desk", "draft.txt")?.secret ?? "", /secrets could not be checked again/);
    assert.doesNotMatch(JSON.stringify(run), /another machine/);
  });
});

test("park and recovery report harvest errors without failing the run", async t => {
  const prev = process.env.FOLDRUN_STORAGE_MAX_MB;
  t.after(() => {
    if (prev === undefined) delete process.env.FOLDRUN_STORAGE_MAX_MB;
    else process.env.FOLDRUN_STORAGE_MAX_MB = prev;
  });
  process.env.FOLDRUN_STORAGE_MAX_MB = "0";
  let waiting = true;
  await withFake(async args => {
    const file = path.join(args.workspaceRoot, "storage", "large.txt");
    if (waiting) {
      fs.writeFileSync(file, "too large");
      args.room!.waiting("full");
      return { status: "failed", deferred: "full", result: null, costUsd: null };
    }
    fs.rmSync(file); // final harvest is clean
    return { status: "completed", result: "done", costUsd: 0 };
  }, true, async ws => {
    const run = createFlowRun("acme", "desk", [step()], "f", "queued");
    writeRun("acme", "desk", run);
    const drive = async () => {
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { parkOnApproval: true });
      const current = readRun("acme", "desk", run.id)!;
      const errors = current.steps[0].events.filter(e => e.type === "error" && /files: large.txt: .*limit/.test(e.text));
      return [current.status, errors.length];
    };
    assert.deepEqual(await drive(), ["queued", 1]);
    assert.deepEqual(await readStorageBaseline(ws, "acme", "desk", run.id, "recovery"), {});
    waiting = false;
    assert.deepEqual(await drive(), ["completed", 2]);
  });
});

for (const editor of [false, true]) {
  test(editor ? "a checker on another worker sees the parked editor's entire render" : "a stale worker cannot publish its mirror on pickup", async t => {
    const previous = platform.records;
    const park = process.env.FOLDRUN_ROOM_PARK_AFTER_SEC;
    t.after(() => {
      registerPlatform({ records: previous });
      if (park === undefined) delete process.env.FOLDRUN_ROOM_PARK_AFTER_SEC;
      else process.env.FOLDRUN_ROOM_PARK_AFTER_SEC = park;
    });
    process.env.FOLDRUN_ROOM_PARK_AFTER_SEC = "0";
    registerPlatform({ records: fakeRecords() });
    const paths = ["reel.mp4", "subs.ass", "transcript.srt"];
    const version = (v: string) => paths.map(p => `${v} ${p}`);
    // The fs store materializes with hard links. Replace each mirror entry
    // like copy-back does, so test writes cannot mutate the shared blob.
    const replace = (file: string, data: string) => {
      fs.rmSync(file, { force: true });
      fs.writeFileSync(file, data);
    };
    const initial = editor ? "B" : "CURRENT";
    const seen: string[][] = [];
    let phase: "waiting" | "editing" | "checking" = "waiting";
    const fake: Fake = async args => {
      const file = (p: string) => path.join(args.workspaceRoot, "storage", p);
      if (phase === "waiting") {
        args.room!.waiting("full");
        return { status: "failed", deferred: "full", result: null, costUsd: null };
      }
      seen.push(paths.map(p => fs.readFileSync(file(p), "utf8")));
      if (phase === "editing") {
        paths.forEach((p, i) => replace(file(p), version("C")[i]));
        phase = "waiting"; // defer the checker
      }
      return { status: "completed", result: "done", costUsd: 0 };
    };
    await withFake(fake, true, async wsA => {
      const rootA = process.env.FOLDRUN_DATA!;
      for (const [i, p] of paths.entries()) await putFile("acme", "desk", p, Buffer.from(version(initial)[i]), "upload");
      const original = storageBaseline("acme", "desk");
      const run = createFlowRun("acme", "desk", editor ? [step(), step({ group: 2 })] : [step()], "f", "queued");
      writeRun("acme", "desk", run);
      await withFake(fake, true, async wsB => {
        const rootB = process.env.FOLDRUN_DATA!;
        // Share only the blob store. Each worker has its own runs/ and storage/ mirror.
        fs.symlinkSync(path.join(rootA, "acme/storage"), path.join(rootB, "acme/storage"), "dir");
        const stale = () => {
          fs.mkdirSync(path.join(wsB, "storage"), { recursive: true });
          paths.slice(0, 2).forEach((p, i) => replace(path.join(wsB, "storage", p), version(editor ? "A" : "OLD")[i]));
        };
        const drive = async (root: string, expected: string) => {
          process.env.FOLDRUN_DATA = root;
          await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { parkOnApproval: true });
          const current = readRun("acme", "desk", run.id)!;
          assert.equal(current.status, expected);
          assert.ok(!current.steps.some(s => s.events.some(e => e.text.startsWith("files: kept "))));
          if (expected === "queued") {
            assert.equal(await readStorageBaseline(root === rootA ? wsA : wsB, "acme", "desk", run.id, "recovery"), undefined);
          }
        };
        stale();
        await drive(rootA, "queued");
        if (editor) {
          await drive(rootB, "queued");
          await drive(rootA, "queued");
          await drive(rootB, "queued");
          stale();
          phase = "editing";
          await drive(rootA, "queued");
        }
        assert.deepEqual(await readStorageBaseline(wsA, "acme", "desk", run.id), original);
        const expected = version(editor ? "C" : initial);
        const hashes = storageBaseline("acme", "desk");
        assert.deepEqual(await Promise.all(paths.map(async p => (await readFileBytes("acme", "desk", p))?.toString())), expected);
        phase = "checking";
        await drive(rootB, "completed");
        assert.deepEqual(seen, editor ? [version("B"), expected] : [expected]);
        assert.deepEqual(storageBaseline("acme", "desk"), hashes);
        assert.deepEqual(listStorage("acme", "desk").map(f => f.path).sort(), paths);
        for (const p of paths) assert.equal(getFile("acme", "desk", p)?.secret, undefined);
      });
    });
  });
}

// 6 Oct 2026: a worker restart re-drove reddit-desk's run, and the storage/
// mirror was refilled from the store before anything else — putting the
// 2 Oct post back over the draft the finished writer step had just saved.
test("a run re-driven after its worker died keeps what its finished steps wrote to storage/", async () => {
  const seen: string[] = [];
  const fake: Fake = async (args) => {
    seen.push(fs.readFileSync(path.join(args.workspaceRoot, "storage", "post.json"), "utf8"));
    return { status: "completed", result: "validated", costUsd: 0 };
  };
  await withFake(fake, true, async (ws) => {
    await putFile("acme", "desk", "post.json", Buffer.from("2 Oct post, already live"), "run:old");
    fs.mkdirSync(path.join(ws, "storage"), { recursive: true });
    fs.writeFileSync(path.join(ws, "storage", "post.json"), "2 Oct post, already live");
    // What the dead driver left: step 1 (the writer) done, its draft on disk
    // only, the baseline it took when the run began, step 2 mid-flight.
    const run = createFlowRun("acme", "desk", [step(), step({ group: 2 })], "f", "running");
    fs.mkdirSync(path.join(ws, "runs", run.id), { recursive: true });
    await writeStorageBaseline(ws, "acme", "desk", run.id, storageBaseline("acme", "desk"));
    fs.rmSync(path.join(ws, "storage", "post.json"));
    fs.writeFileSync(path.join(ws, "storage", "post.json"), "6 Oct draft");
    run.steps[0].status = "completed";
    run.steps[1].status = "running";
    run.steps[1].sandbox = { kind: "fake", ref: "pod-v", consumed: 1, since: new Date().toISOString() };
    writeRun("acme", "desk", run);

    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    const done = readRun("acme", "desk", run.id)!;
    assert.equal(done.status, "completed");
    assert.deepEqual(seen, ["6 Oct draft"], "the resumed step saw the old post");
    assert.equal(fs.readFileSync(path.join(ws, "storage", "post.json"), "utf8"), "6 Oct draft");
    assert.equal((await readFileBytes("acme", "desk", "post.json"))?.toString(), "6 Oct draft");
    assert.ok(done.steps[0].events.some((e) => /files: kept post\.json/.test(e.text)));
  });
});

// 6 Oct 2026: the worker (and the egress proxy inside it) restarted every
// 4.5 minutes, and every running step failed on a cut model connection.
test("a cut model connection is the platform's: the step runs again without a retry: of its own", async () => {
  let calls = 0;
  const fake: Fake = async (args) => {
    calls++;
    if (calls === 1) {
      args.emit("error", "Claude Code returned an error result: API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)");
      return { status: "failed", result: null, costUsd: 0 };
    }
    return { status: "completed", result: "validated", costUsd: 0 };
  };
  await withFake(fake, false, async () => {
    const run = startFlowRun("acme", "desk", [step()], "f"); // no retry: declared
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    assert.equal(calls, 2);
    assert.ok(done!.steps[0].events.some((e) => /the model connection dropped .* running the agent again/.test(e.text)));
  });
});

test("the connection rule: only the run's own final error, and never after outward tools ran", () => {
  assert.ok(isModelConnectionLost("Claude Code returned an error result: API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)"));
  assert.ok(isModelConnectionLost("Claude Code returned an error result: API Error: Connection dropped (ECONNRESET)"));
  assert.ok(!isModelConnectionLost("WebFetch: API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)"), "a tool's own fetch is the step's business");
  assert.ok(!isModelConnectionLost("Claude Code returned an error result: API Error: 529 overloaded"), "a busy provider has its own retry");
  assert.ok(dropRetrySafe(false, [{ type: "tool" }]), "tools that only touch the workspace: safe to run again");
  assert.ok(dropRetrySafe(true, [{ type: "text" }, { type: "error" }]), "outward tools granted but none ran: safe");
  assert.ok(!dropRetrySafe(true, [{ type: "tool" }, { type: "error" }]), "an outward tool ran: the post may be up — not again");
});

test("a step whose outward tool ran is not run again when its connection drops", async () => {
  let calls = 0;
  const fake: Fake = async (args) => {
    calls++;
    args.emit("tool", "mcp__foldrun_scripts__send");
    args.emit("error", "Claude Code returned an error result: API Error: Connection dropped (ECONNRESET)");
    return { status: "failed", result: null, costUsd: 0 };
  };
  await withFake(fake, false, async (ws) => {
    fs.mkdirSync(path.join(ws, "tools"), { recursive: true });
    fs.writeFileSync(path.join(ws, "tools", "send.md"), "---\ntransport: script\nname: send\noutward: true\ndescription: Sends one email.\nrun: send.mjs\ninterpreter: node\n---\n");
    fs.writeFileSync(path.join(ws, "tools", "send.mjs"), "console.log('sent')\n");
    fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\nname: worker\ndescription: works\ntools: [send]\n---\n\nWork.\n");
    const run = startFlowRun("acme", "desk", [step()], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "failed");
    assert.equal(calls, 1, "sent once, not twice");
    assert.ok(done!.steps[0].events.some((e) => /dropped after this agent's tools ran — not retried/.test(e.text)), done!.steps[0].events.map((e) => e.text).join("\n"));
  });
});

test("an on-fail rescuer inherits the step's verify, so a rescue cannot skip the check that failed", async () => {
  const fake: Fake = async (args) => {
    if (args.input.agentName === "worker" || calls++ === 0) return { status: "failed", result: null, costUsd: 0 };
    return { status: "completed", result: "fixed", costUsd: 0 };
  };
  let calls = 0;
  await withFake(fake, false, async (ws) => {
    fs.mkdirSync(path.join(ws, "agents/fixer"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents/fixer/agent.md"), "---\nname: fixer\ndescription: fixes\n---\n\nFix.\n");
    const run = startFlowRun("acme", "desk", [step({ onFail: "fixer", verify: "test -s workspace/storage/out.txt" })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    const rescue = done!.steps.find((s) => s.agent === "fixer");
    assert.ok(rescue, done!.steps.map((s) => s.agent).join(","));
    assert.equal(rescue!.verify, "test -s workspace/storage/out.txt");
  });
});

test("a rescuer of an approved step is told the approval, and acts inside it", async () => {
  const prompts: Record<string, string> = {};
  const fake: Fake = async (args) => {
    prompts[String(args.input.agentRel)] = String(args.input.prompt);
    if (String(args.input.agentRel).endsWith("worker")) return { status: "failed", result: "BLOCKED — a selector moved", costUsd: 0 };
    return { status: "completed", result: "GOOD — published", costUsd: 0 };
  };
  await withFake(fake, false, async (ws) => {
    fs.mkdirSync(path.join(ws, "agents/fixer"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents/fixer/agent.md"), "---\nname: fixer\ndescription: fixes\n---\n\nFix.\n");
    const run = createFlowRun("acme", "desk", [step({ onFail: "fixer", approve: true })], "f", "running");
    const rec = readRun("acme", "desk", run.id)!;
    rec.steps[0].approvedAt = new Date().toISOString();
    rec.steps[0].approvalNote = "only the NSW office";
    writeRun("acme", "desk", rec);
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    const done = readRun("acme", "desk", run.id)!;
    assert.equal(done.status, "completed", done.steps.map((s) => `${s.agent}:${s.status}`).join(","));
    const fixer = Object.entries(prompts).find(([k]) => k.endsWith("fixer"))?.[1] ?? "";
    assert.match(fixer, /A person approved this before it ran — their answer is below/);
    assert.match(fixer, /only the NSW office/, "the operator's answer reaches the rescuer");
  });
});

test("an evaluator loop that runs out of cycles goes to its rescuer, which owes the marker", async () => {
  let workerCalls = 0;
  const fake: Fake = async (args) => {
    if (String(args.input.agentRel).endsWith("worker")) {
      workerCalls++;
      return { status: "completed", result: "still FAIL on two claims", costUsd: 0 };
    }
    if (String(args.input.agentRel).endsWith("writer")) return { status: "completed", result: "draft", costUsd: 0 };
    return { status: "completed", result: "trimmed the two claims\nPASS", costUsd: 0 };
  };
  await withFake(fake, false, async (ws) => {
    for (const a of ["fixer", "writer"]) {
      fs.mkdirSync(path.join(ws, `agents/${a}`), { recursive: true });
      fs.writeFileSync(path.join(ws, `agents/${a}/agent.md`), `---\nname: ${a}\ndescription: ${a}\n---\n\nWork.\n`);
    }
    const run = startFlowRun("acme", "desk", [
      { agent: "writer", instruction: "write", group: 1, optional: false },
      step({ group: 2, loop: 1, until: "PASS", onFail: "fixer" }),
    ], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(workerCalls, 2, "the loop ran its cycles first");
    assert.equal(done?.status, "completed", done!.steps.map((s) => `${s.agent}:${s.status}`).join(","));
    assert.ok(done!.steps.some((s) => s.agent === "fixer" && s.status === "completed"));
    assert.ok(done!.steps.find((s) => s.agent === "worker")!.events.some((e) => /loop exhausted/.test(e.text)));
  });
});

test("a tool call written out as text is caught, and the step runs once more with a note", async () => {
  const prompts: string[] = [];
  const fake: Fake = async (args) => {
    prompts.push(String(args.input.prompt));
    if (prompts.length === 1) {
      return { status: "completed", result: 'Let me look.\n<invoke name="recall_desk_runs">\n<parameter name="since">2026-10-04T18:00</parameter>\n</invoke>', costUsd: 0 };
    }
    return { status: "completed", result: "GOOD — the digest", costUsd: 0 };
  };
  await withFake(fake, false, async () => {
    const run = startFlowRun("acme", "desk", [step()], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    assert.equal(prompts.length, 2, "run once more");
    assert.ok(prompts[1].includes(TEXT_CALL_NOTE), "the second attempt is told what went wrong");
    assert.ok(!prompts[0].includes(TEXT_CALL_NOTE));
    assert.equal(done!.steps[0].result, "GOOD — the digest");
    assert.ok(done!.steps[0].events.some((e) => /wrote a tool call as text/.test(e.text)));
  });
});

test("the text-call rule: only a call left at the end of the reply", () => {
  assert.ok(wroteToolCallAsText('<invoke name="x">\n<parameter name="a">1</parameter>\n</invoke>'));
  assert.ok(wroteToolCallAsText("I'll call it now.\n<function_calls>\n<invoke name=\"x\">"), "an unclosed call");
  assert.ok(!wroteToolCallAsText("GOOD — all done, nothing to call."));
  assert.ok(!wroteToolCallAsText('The model once wrote <invoke name="x"></invoke> as text; ' + "and then the reply carries on for a good while. ".repeat(10)), "quoted mid-reply, then a real reply");
});

test("standalone model restarts share the launch allowance and stop when it is spent", async () => {
  const ceilings: (number | null | undefined)[] = [];
  const fake: Fake = async (args) => {
    ceilings.push(args.input.budgetUsd);
    if (ceilings.length === 1) {
      args.emit("error", "Claude Code returned an error result: API Error: Connection dropped (ECONNRESET)");
      return { status: "failed", result: null, costUsd: 0.75 };
    }
    if (ceilings.length === 2) {
      return { status: "completed", result: '<invoke name="recall_desk_runs"></invoke>', costUsd: 0.25 };
    }
    return { status: "completed", result: "unexpected restart", costUsd: 0 };
  };
  await withFake(fake, false, async () => {
    const run = startFlowRun("acme", "desk", [step()], "adhoc:worker", null, [], null, null, {}, 1);
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.deepEqual(ceilings, [1, 0.25]);
    assert.equal(done?.status, "failed");
    assert.equal(done.steps[0].costUsd, 1);
    assert.ok(done.steps[0].events.some((e) => /over budget.*before restarting/.test(e.text)));
  });
});

test("reattaching to a standalone restart keeps the spend from before that sandbox", async () => {
  const calls: [string | undefined, number | null | undefined][] = [];
  const fake: Fake = async (args) => {
    calls.push([args.resume?.ref, args.input.budgetUsd]);
    if (args.resume) {
      args.emit("error", "Claude Code returned an error result: API Error: Connection dropped (ECONNRESET)");
      return { status: "failed", result: null, costUsd: 0.25 };
    }
    args.checkpoint?.("pod-next", 0);
    assert.deepEqual(readRun("acme", "desk", args.runId!)!.steps[0].launchBudgetEarlierSpend, { modelUsd: 0.75, sideUsd: 0.125 });
    return { status: "completed", result: "done", costUsd: 0.125 };
  };
  await withFake(fake, true, async () => {
    const run = createFlowRun("acme", "desk", [step()], "adhoc:worker", "running", [], null, {},
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 1);
    Object.assign(run.steps[0], {
      status: "running",
      attempts: 1,
      sandbox: { kind: "fake", ref: "pod-retry", consumed: 0, since: new Date().toISOString() },
      launchBudgetReservationUsd: 1,
      launchBudgetEarlierSpend: { modelUsd: 0.5, sideUsd: 0.125 },
    });
    writeRun("acme", "desk", run);
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    const done = readRun("acme", "desk", run.id)!;
    assert.deepEqual(calls, [["pod-retry", 0.375], [undefined, 0.125]]);
    assert.equal(done.status, "completed");
    assert.equal(done.steps[0].costUsd, 0.875);
    assert.equal(done.steps[0].sideCostUsd, 0.125);
  });
});

test("web brings Read with it (disallowedTools still wins), and the prompt names the read-first rule and exact tool names", async () => {
  const seen: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => {
    seen.push(args);
    return { status: "completed", result: "done", costUsd: 0 };
  };
  await withFake(fake, false, async (ws) => {
    fs.mkdirSync(path.join(ws, "agents/looker"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents/looker/agent.md"), "---\nname: looker\ndescription: looks\ntools: [web, ping]\n---\n\nLook.\n");
    fs.mkdirSync(path.join(ws, "tools/ping"), { recursive: true });
    fs.writeFileSync(path.join(ws, "tools/ping/tool.md"), "---\ntransport: script\nname: ping\ndescription: Answers pong.\nrun: ping.mjs\n---\n");
    fs.writeFileSync(path.join(ws, "tools/ping/ping.mjs"), "console.log('pong')\n");
    fs.mkdirSync(path.join(ws, "agents/blind"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents/blind/agent.md"), "---\nname: blind\ndescription: looks\ntools: [web]\ndisallowedTools: [Read]\n---\n\nLook.\n");
    const run = startFlowRun("acme", "desk", [step({ agent: "looker" }), step({ agent: "blind", group: 2 })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    const [looker, blind] = seen;
    assert.ok(looker.input.allowed.includes("Read"), `web grants Read: ${looker.input.allowed}`);
    assert.ok(!blind.input.allowed.includes("Read"), "disallowedTools removes it again");
    const sys = String(looker.input.systemPrompt);
    assert.match(sys, /Read it first — Write refuses a file you have not Read/);
    assert.match(sys, /Built-in tools are capitalised: Read, Write, Edit, Glob, Grep, Bash/);
    assert.match(sys, /called by its full name, `mcp__foldrun_scripts__<name>`/);
  });
});

// fix-desk's publisher failed a verify on a correct reply; the person re-ran
// from the verifier, and the carried failure stopped the re-run before it.
test("a re-run starts after a carried failed step instead of stopping at it", async () => {
  const calls: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => {
    calls.push(args);
    return { status: "completed", result: "GOOD — 5 of 5 live", costUsd: 0 };
  };
  await withFake(fake, false, async () => {
    const run = createFlowRun("acme", "desk", [step(), step({ group: 2 })], "f", "queued");
    run.steps[0] = { ...run.steps[0], status: "failed", result: "GOOD — published", carriedFrom: "run-old" };
    writeRun("acme", "desk", run);
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    const done = readRun("acme", "desk", run.id)!;
    assert.equal(calls.length, 1, "the step after the carried one ran");
    assert.equal(done.steps[1].status, "completed");
    assert.equal(done.status, "completed");
    assert.equal(done.steps[0].status, "failed", "the carried step keeps the status it earned where it ran");
  });
});

// Every wording of "the credential was refused" must start the wait for the
// rotated token; the 9 Oct one did not, and the step failed at a refresh.
test("a refused credential is recognised in every wording Claude Code uses", () => {
  for (const t of [
    "Claude Code returned an error result: Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.",
    "API Error: 401 {\"type\":\"error\"}",
    "OAuth access token has been revoked",
    "OAuth token has expired",
  ]) assert.ok(isAuthRefusal(t), t);
  for (const t of ["API Error: Connection refused (ECONNREFUSED)", "weekly limit reached", "API Error: 429"]) {
    assert.equal(isAuthRefusal(t), false, t);
  }
});

// FOL-458 (27 Nov 2026, cloudhost's cafe run): a sub-agent step failed because
// its worker restarted had made 18 calls and its record said no cost and no
// tokens, so the run's total left them out.
const call = (n: number, input: number, output: number, extra: Record<string, unknown> = {}) => ({ id: `msg_${n}`, n, at: "2026-11-27T14:40:00.000Z", ms: 900, model: "claude-sonnet-5-5", tokens: { input, output, cacheRead: 0, cacheWrite: 0 }, tools: 1, ...extra });
const price = () => ({ input: 2e-6, output: 10e-6 });

test("keepInterruptedCalls: a step cut off keeps its calls' tokens, and their cost when the door metered them", () => {
  const metered = { calls: [call(1, 1000, 100), call(2, 133_239, 500)], meteredAtDoor: true, costUsd: null, tokens: null } as never;
  keepInterruptedCalls(metered, price);
  const m = metered as { tokens: { input: number; output: number }; costUsd: number };
  assert.deepEqual([m.tokens.input, m.tokens.output], [134_239, 600]);
  assert.ok(Math.abs(m.costUsd - (134_239 * 2e-6 + 600 * 10e-6)) < 1e-9, `cost ${m.costUsd}`);
});

test("keepInterruptedCalls: on the operator's own key only tokens are kept — a cost there would be a new charge", () => {
  const own = { calls: [call(1, 5000, 50)], costUsd: null, tokens: null } as never;
  keepInterruptedCalls(own, price);
  const o = own as { tokens: { input: number } | null; costUsd: number | null };
  assert.equal(o.tokens?.input, 5000);
  assert.equal(o.costUsd, null);
});

test("keepInterruptedCalls: only the cut-off attempt's calls, nothing twice, an unpriced call leaves the cost out", () => {
  // Attempt 1 already has its row; attempt 2's calls were cut off.
  const retried = { attempts: 2, meteredAtDoor: true, costUsd: 0.5, tokens: { input: 10, output: 1 }, tries: [{ n: 1, status: "failed", costUsd: 0.5, tokens: null }], calls: [call(1, 7, 1), call(2, 1000, 100, { attempt: 2 })] } as never;
  keepInterruptedCalls(retried, price);
  const r = retried as { tokens: { input: number }; costUsd: number };
  assert.equal(r.tokens.input, 1010);
  assert.ok(Math.abs(r.costUsd - (0.5 + 1000 * 2e-6 + 100 * 10e-6)) < 1e-9);
  // Its row is already there: left alone.
  const done = { attempts: 1, tries: [{ n: 1, status: "failed", costUsd: 1, tokens: null }], calls: [call(1, 9, 9)], tokens: null, costUsd: null } as never;
  keepInterruptedCalls(done, price);
  assert.equal((done as { tokens: unknown }).tokens, null);
  // A call nothing can price: tokens yes, cost no.
  const unknown = { meteredAtDoor: true, calls: [call(1, 10, 1, { model: "mystery" })], tokens: null, costUsd: null } as never;
  keepInterruptedCalls(unknown, () => null);
  assert.equal((unknown as { costUsd: unknown }).costUsd, null);
  assert.equal((unknown as { tokens: { input: number } }).tokens.input, 10);
});

test("a restart fails the sub-agent step with its calls' tokens and cost on the record, and the run's total includes them", async (t) => {
  // From the list the wallet uses; with no list the cost is left out, never guessed from the name.
  const previous = platform.modelPrice;
  t.after(() => registerPlatform({ modelPrice: previous }));
  registerPlatform({ modelPrice: () => price() });
  const fake: Fake = async () => ({ status: "completed", result: "done", costUsd: 0.25 });
  await withFake(fake, false, async () => {
    const run = createFlowRun("acme", "desk", [step(), step()], "f", "running");
    const [asker, sub] = run.steps;
    asker.status = "pending";
    asker.delegations = [{ id: "d-1", agent: "reader", status: "running" }];
    sub.status = "running";
    Object.assign(sub, { subagentOf: "worker", delegation: "d-1", meteredAtDoor: true, attempts: 1, costUsd: null, tokens: null, calls: [call(1, 2000, 200), call(2, 133_239, 400)] });
    writeRun("acme", "desk", run);
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    const done = readRun("acme", "desk", run.id)!;
    const cut = done.steps[1];
    assert.equal(cut.status, "failed");
    assert.equal(cut.tokens?.input, 135_239);
    assert.ok(Math.abs((cut.costUsd ?? 0) - (135_239 * 2e-6 + 600 * 10e-6)) < 1e-9, `cost ${cut.costUsd}`);
    assert.ok(done.steps[0].delegations?.[0].status === "failed");
    // Display only: the door charged each call, so the step's cost is never billed again.
    assert.equal(billedTokenCost(cut), 0);
  });
});

test("an explicit null flow effort stays null from creation through the first drive", async () => {
  await withFake(async () => ({ status: "completed", result: "done", costUsd: 0 }), false, async (ws) => {
    fs.mkdirSync(path.join(ws, "flows"));
    fs.writeFileSync(path.join(ws, "flows/f.md"), "---\neffort: high\n---\n1. [[worker]] — go\n");
    const run = startFlowRun("acme", "desk", [step()], "f", undefined, [], null);
    assert.equal(readRun("acme", "desk", run.id)?.effortOverride, null);
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    assert.equal(done.effortOverride, null);
    assert.deepEqual([done.steps[0].effort, done.steps[0].effortSource], [undefined, "default"]);
  });
});

test("model and effort fall back independently, including an effort-only retry", async () => {
  const seen: unknown[] = [];
  await withFake(async ({ input }) => {
    seen.push([input.model, input.effort]);
    return seen.length === 1 ? { status: "failed", result: null, costUsd: 0.1, reason: "try again" }
      : { status: "completed", result: "done", costUsd: 0.2 };
  }, false, async (ws) => {
    fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\neffort: low\n---\nWork.");
    const flow = parseFlow("f.md", "---\nmodel: sonnet\neffort: max\n---\n1. [[worker]] — go\n   retry: {times: 1, effort: high}\n");
    const run = startFlowRun("acme", "desk", flow.steps, "f", flow.model, [], flow.effort);
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.deepEqual(seen, [["sonnet", "low"], ["sonnet", "high"]]);
    assert.deepEqual(done!.steps[0].tries?.map(t => [t.modelSource, t.effortSource]), [["flow", "agent"], ["flow", "retry"]]);
    assert.equal(done!.steps[0].costUsd?.toFixed(2), "0.30");
  });
});

test("retry.model runs each attempt on its own model, the last repeating; the wait says which comes next", async () => {
  const seen: string[] = [];
  const fake: Fake = async (args) => {
    seen.push(args.input.model);
    return seen.length < 3 ? { status: "failed", result: null, costUsd: null, reason: "tests failed" } : { status: "completed", result: "done", costUsd: 0 };
  };
  await withFake(fake, false, async (ws) => {
    fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\nmodel: claude-haiku-5-5\neffort: low\n---\nWork.");
    const flow = parseFlow("f.md", "1. [[worker]] — go\n   model: opus\n   effort: max\n   retry: {times: 2, model: claude-sonnet-5-5, effort: high}\n");
    const run = startFlowRun("acme", "desk", flow.steps, "f", "opus", [], "max");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    assert.deepEqual(seen, ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-sonnet-5-5"], "attempt 1 cheap, then the next model, the last repeating");
    const waits = done!.steps[0].events.filter((e) => /retrying in \d+s/.test(e.text)).map((e) => e.text);
    assert.deepEqual(done!.steps[0].tries?.map(t => [t.modelSource, t.effortSource, t.effort]), [["agent", "agent", "low"], ["retry", "retry", "high"], ["retry", "retry", "high"]]);
    assert.equal(done!.steps[0].events.filter(e => /ignored removed flow line/.test(e.text)).length, 1);
    assert.match(waits[0], /on model: claude-sonnet-5-5/);
    assert.doesNotMatch(waits[1], /on model:/, "no note when the model does not change");
    assert.equal(done!.steps[0].model, "claude-sonnet-5-5", "the record names the model the last attempt ran on");
    assert.deepEqual(done!.steps[0].tries?.map((t) => t.model), ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-sonnet-5-5"]);
  });
});

test("FOL-661: a first attempt that succeeds never reaches the bigger model", async () => {
  const seen: string[] = [];
  const fake: Fake = async (args) => (seen.push(args.input.model), { status: "completed", result: "done", costUsd: 0 });
  await withFake(fake, false, async () => {
    const run = startFlowRun("acme", "desk", [step({ retry: 1, model: "claude-haiku-5-5", models: ["claude-haiku-5-5", "claude-opus-5-5"] })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    assert.deepEqual(seen, ["claude-haiku-5-5"]);
  });
});

test("FOL-661: a retry refused before it runs records nothing of its own — the earlier attempt's spend is not counted twice", async () => {
  let calls = 0;
  await withFake(async (args) => {
    calls++;
    // Attempt 1 spends, fails, and leaves attempt 2 a reason to be refused before any executor.
    void args;
    registerPlatform({ platformKeyAllowed: () => false }); // attempt 2 is refused: no model key
    return { status: "failed", result: null, costUsd: 1.25, reason: "tests failed" };
  }, false, async () => {
    const allowed = platform.platformKeyAllowed;
    try {
    const run = startFlowRun("acme", "desk", [step({ retry: 1, model: "claude-haiku-5-5", models: ["claude-haiku-5-5", "claude-sonnet-5-5"] })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "failed");
    const s = done!.steps[0];
    assert.equal(calls, 1, "attempt 2 never reached the executor");
    assert.equal(s.tries?.length, 2);
    assert.equal(s.tries?.[1]?.costUsd, 0, JSON.stringify(s.tries));
    assert.equal(s.costUsd, 1.25, "the step's total is attempt 1's alone");
    assert.equal(s.model, "claude-haiku-5-5", "a refused retry leaves the step naming the model that last ran");
    assert.deepEqual(s.tries?.map((t) => t.model), ["claude-haiku-5-5", undefined], "each row names the model it ran on; the refused one none");
    } finally {
      registerPlatform({ platformKeyAllowed: allowed });
    }
  });
});

test("FOL-661: two attempts that cost the same are both counted", async () => {
  await withFake(async () => ({ status: "failed", result: null, costUsd: 1.25, reason: "tests failed" }), false, async () => {
    const run = startFlowRun("acme", "desk", [step({ retry: 1, model: "claude-haiku-5-5", models: ["claude-haiku-5-5", "claude-sonnet-5-5"] })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    const s = done!.steps[0];
    assert.deepEqual(s.tries?.map((t) => t.costUsd), [1.25, 1.25]);
    assert.equal(s.costUsd, 2.5);
  });
});

test("a first attempt refused at launch keeps the request out of actual settings and model filters", async () => {
  await withFake(async () => assert.fail("the executor must not run"), false, async () => {
    const allowed = platform.platformKeyAllowed;
    registerPlatform({ platformKeyAllowed: () => false });
    try {
      const run = startFlowRun("acme", "desk", [step({ model: "claude-haiku-5-5", effort: "high" })], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
      assert.equal(done?.status, "failed");
      const s = done!.steps[0];
      assert.deepEqual([s.requestModel, s.requestEffort], ["claude-haiku-5-5", "high"]);
      assert.deepEqual([s.model, s.modelSource, s.effort, s.effortSource], [undefined, undefined, undefined, undefined]);
      assert.deepEqual(s.tries?.map((tr) => [tr.model, tr.effort]), [[undefined, undefined]]);
      assert.equal(matchesRunFilter(done!, { model: "haiku" }), false);
    } finally {
      registerPlatform({ platformKeyAllowed: allowed });
    }
  });
});

test("an old agent fails with the replacement before launching its sandbox", async () => {
  let launches = 0;
  await withFake(async () => {
    launches++;
    return { status: "completed", result: "unexpected", costUsd: 0 };
  }, true, async (ws) => {
    fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\nsize: small\nresources: { cpu: 0.5 }\n---\nWork.\n");
    const run = createFlowRun("acme", "desk", [step()], "f", "running");
    writeRun("acme", "desk", run);
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    const failed = readRun("acme", "desk", run.id)!;
    assert.equal(failed.steps[0].status, "failed");
    assert.match(failed.steps[0].events.map(event => event.text).join("\n"), /config\/removed-field.*compute: \{vcpu: 0.5, memory: 1Gi, disk: 2Gi\}/);
    assert.equal(launches, 0);
  });
});

test("an upload during the last step survives the run's final harvest", async () => {
  await withFake(async () => {
    await putFile("acme", "desk", "post.txt", Buffer.from("upload"), "run:other");
    return { status: "completed", result: "done", costUsd: 0 };
  }, false, async () => {
    await putFile("acme", "desk", "post.txt", Buffer.from("original"), "run:fixture");
    const run = startFlowRun("acme", "desk", [step()], "f");
    assert.equal((await waitForRun("acme", "desk", run.id, 20_000)).run?.status, "completed");
    assert.equal((await readFileBytes("acme", "desk", "post.txt"))?.toString(), "upload");
  });
});

test("parking between steps preserves a concurrent upload", async () => {
  await withFake(async () => {
    await putFile("acme", "desk", "post.txt", Buffer.from("upload"), "run:other");
    return { status: "completed", result: "done", costUsd: 0 };
  }, false, async () => {
    await putFile("acme", "desk", "post.txt", Buffer.from("original"), "run:fixture");
    const run = createFlowRun("acme", "desk", [step(), step({ group: 2, waitSecs: 600 })], "f", "running");
    writeRun("acme", "desk", run);
    await driveRun("acme", "desk", run, null, [], { parkOnApproval: true });
    assert.ok(readRun("acme", "desk", run.id)?.parkedAt);
    assert.equal((await readFileBytes("acme", "desk", "post.txt"))?.toString(), "upload");
  });
});

const doorBusy = "Claude is busy right now. Please try again (HTTP 503)";

test("an optional writer selected by when: cannot hide a model door outage", async () => {
  let calls = 0;
  await withFake(async args => {
    if (++calls === 1) return { status: "completed", result: "WRITE", costUsd: 0 };
    args.emit("error", 'Claude Code returned an error result: API Error: 503 {"error":{"message":"Claude is busy right now. Please try again."},"retry_after":1}');
    return { status: "failed", result: null, costUsd: 0 };
  }, false, async () => {
    const run = startFlowRun("acme", "desk", [step(), step({ group: 2, optional: true, when: "WRITE" }), step({ group: 3 })], "prepare");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "failed");
    assert.deepEqual(done.steps.map(s => s.status), ["completed", "failed", "skipped"]);
    assert.equal(calls, 2 + OVERLOAD_RETRIES);
    assert.equal(done.steps[1].events.filter(e => e.type === "error").at(-1)?.text, doorBusy);
  });
});

test("parallel each: one optional instance losing its sandbox fails the group", async () => {
  let calls = 0;
  await withFake(async args => {
    if (++calls === 1) return { status: "completed", result: "one\ntwo", costUsd: 0 };
    if (calls === 2) {
      args.emit("error", "pod never became ready");
      return { status: "failed", result: null, costUsd: 0 };
    }
    return { status: "completed", result: "ok", costUsd: 0 };
  }, false, async () => {
    const run = startFlowRun("acme", "desk", [step(), step({ group: 2, optional: true, each: "lines", parallel: 2 }), step({ group: 3 })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "failed");
    assert.deepEqual(done.steps.filter(s => s.item).map(s => s.status).sort(), ["completed", "failed"]);
    assert.equal(done.steps.at(-1)?.status, "skipped");
  });
});

test("optional retry: only the final attempt decides whether to fail the run", async () => {
  for (const final of [null, "agent gave up", "verify: missing file", "upstream HTTP 502"]) {
    let calls = 0;
    await withFake(async args => {
      const reason = ++calls === 1 ? doorBusy : final;
      if (!reason) return { status: "completed", result: "ok", costUsd: 0 };
      args.emit("error", reason);
      return { status: "failed", result: null, costUsd: 0 };
    }, false, async () => {
      const run = startFlowRun("acme", "desk", [step({ optional: true, retry: 1 })], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
      assert.equal(calls, 2);
      assert.equal(done?.status, final === "upstream HTTP 502" ? "failed" : "completed", String(final));
    });
  }
});

test("Generate allows a provider retry after only read-only tools", async () => {
  let calls = 0;
  await withFake(async args => {
    if (++calls > 1) return { status: "completed", result: "ok", costUsd: 0 };
    for (const tool of ["Read", "Glob", "Grep"]) args.emit("tool", tool);
    args.emit("error", "API Error: 529 overloaded_error (retry-after: 1)");
    return { status: "failed", result: null, costUsd: 0 };
  }, false, async ws => {
    fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\nname: worker\ntools: [generate, read]\n---\nWork.");
    const run = startFlowRun("acme", "desk", [step()], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(calls, 2);
    assert.equal(done!.status, "completed");
  });
});

test("Generate-only refusal warns of a possible charge when skipping retry", async () => {
  let calls = 0;
  await withFake(async args => {
    calls++;
    args.emit("tool", "mcp__foldrun_generate__generate");
    args.emit("error", "API Error: 529 overloaded_error");
    return { status: "failed", result: null, costUsd: 0 };
  }, false, async ws => {
    fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\nname: worker\ntools: [generate]\n---\nWork.");
    const run = startFlowRun("acme", "desk", [step({ retry: 1 })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(calls, 1);
    const note = done!.steps[0].events.find(e => /refused mid-run/.test(e.text))!.text;
    assert.match(note, /tool call may have been charged/);
    assert.doesNotMatch(note, /debate|review/);
  });
});

for (const mode of ["reattach", "legacy reattach", "direct Bash"]) {
  test(`Generate blocks a provider retry after a possible charge via ${mode}`, async () => {
    let calls = 0;
    const direct = mode === "direct Bash";
    await withFake(async args => {
      if (++calls > 1) return { status: "completed", result: "repeated", costUsd: 0 };
      if (direct) args.emit("tool", "Bash");
      else assert.ok(args.resume);
      args.emit("error", "API Error: 529 overloaded_error");
      return { status: "failed", result: null, costUsd: 0 };
    }, true, async ws => {
      fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\nname: worker\ntools: [generate, Bash]\n---\nWork.");
      const run = createFlowRun("acme", "desk", [step()], "f", "running");
      const s = run.steps[0];
      if (!direct) {
        s.status = "running";
        s.attempts = 1;
        const since = new Date().toISOString();
        s.sandbox = { kind: "fake", ref: "pod-abc", consumed: 1, since, eventsFrom: mode === "reattach" ? s.events.length : undefined };
        s.events.push({ t: since, type: "tool", text: "mcp__foldrun_generate__generate" });
      }
      writeRun("acme", "desk", run);
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
      assert.equal(calls, 1);
      assert.ok(readRun("acme", "desk", run.id)!.steps[0].events.some(e => /tool call may have been charged/.test(e.text)));
    });
  });
}

test("Generate before reattachment blocks a retry when the resumed output fails validation", async () => {
  let calls = 0;
  await withFake(async args => {
    if (++calls === 1) assert.ok(args.resume);
    args.emit("error", "schema: the value does not fit — expected a number");
    return { status: "failed", result: "invalid JSON", costUsd: 0 };
  }, true, async ws => {
    fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\nname: worker\ntools: [generate]\n---\nWork.");
    const run = createFlowRun("acme", "desk", [step({ retry: 1, output: "json" })], "f", "running");
    const s = run.steps[0];
    s.status = "running";
    s.attempts = 1;
    const since = new Date().toISOString();
    s.sandbox = { kind: "fake", ref: "pod-abc", consumed: 1, since, eventsFrom: s.events.length };
    s.events.push({ t: since, type: "tool", text: "mcp__foldrun_generate__generate" });
    writeRun("acme", "desk", run);
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    const done = readRun("acme", "desk", run.id)!.steps[0];
    assert.ok(done.events.some(e => e.type === "error" && e.text.startsWith("schema:")));
    assert.equal(calls, 1);
    assert.equal(done.status, "failed");
  });
});

test("one unreadable run does not keep the abandoned runs after it open, in its account or another's", async () => {
  await withFake(async () => ({ status: "completed", result: "", costUsd: 0 }), false, async (ws) => {
    const before = platform.records;
    const rows = fakeRecords();
    registerPlatform({ records: rows });
    try {
      const at = new Date(Date.now() - 86_400_000).toISOString();
      fs.mkdirSync(path.join(ws, "../../../beta/workspaces/desk/runs"), { recursive: true });
      fs.writeFileSync(path.join(ws, "../../../beta/workspaces/desk/AGENTS.md"), "# desk\n");
      const abandoned = (id: string, events: unknown) => ({ id, flow: "f", status: "running", startedAt: at, finishedAt: null, summary: null, steps: [{ agent: "worker", instruction: "x", group: 1, optional: false, status: "running", startedAt: at, finishedAt: null, result: null, costUsd: null, events }] }) as never;
      // Newest, so it is met first; put straight in the store, which writeRun would refuse.
      const bad = { ...(abandoned("run-1-bad", undefined) as object), startedAt: new Date(Date.now() - 80_000_000).toISOString() } as never;
      rows.runPut("acme", "desk", bad, bad, true);
      const owing = abandoned("run-2-good", []) as { steps: object[] };
      Object.assign(owing.steps[0], { attemptPending: 1, attempts: 1, tryStartedAt: at, tryEventsFrom: 0 });
      writeRun("acme", "desk", owing as never);
      const started = abandoned("run-3-other", []) as { steps: object[] };
      Object.assign(started.steps[0], { attemptPending: 1, attempts: 1, tryStartedAt: at, tryEventsFrom: 0, executionId: "x", goes: [{ startedAt: at, rentFrom: at, open: true }] });
      writeRun("beta", "desk", started as never);
      assert.deepEqual(reconcileAllRuns().map((r) => r.runId).sort(), ["run-2-good", "run-3-other"]);
      assert.equal(readRun("beta", "desk", "run-3-other")?.status, "failed");
      const lost = readRun("acme", "desk", "run-2-good")!.steps[0];
      assert.deepEqual([lost.tries?.map((t) => t.ours), lost.attemptPending], [["worker_lost"], undefined], "its owed try is written as ours (FOL-662)");
      assert.equal(readRun("beta", "desk", "run-3-other")!.steps[0].attemptPending, undefined, "and one whose sandbox had started");
    } finally {
      registerPlatform({ records: before });
    }
  });
});
