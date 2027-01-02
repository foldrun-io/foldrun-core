// `wait: until <when>`: one parked run that wakes at a chosen time, and never early.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { instantOf } from "../src/clock.ts";
import { resolveWaitUntil } from "../src/wait-until.ts";
import { parseFlow, writeRun, readRun, type RunRecord, type FlowStep } from "../src/store.ts";
import { driveRun } from "../src/runner.ts";
import { lintFlow } from "../src/flow-lint.ts";
import { applyPatternEdit } from "../src/flow-patterns.ts";

const iso = (text: string, zone: string) => { const at = instantOf(text, zone); return at === undefined ? undefined : new Date(at).toISOString(); };
const flow = (wait: string) => parseFlow("f.md", `---\nname: f\n---\n\n1. [[a]] — when?\n   output: json\n2. [[a]] — post\n   wait: ${wait}\n`);

test("a written time: its own offset, else the zone's clock, across a change of clocks", () => {
  assert.equal(iso("2027-01-03T19:00", "Asia/Tehran"), "2027-01-03T15:30:00.000Z");
  assert.equal(iso("2027-01-03 19:00:30", "UTC"), "2027-01-03T19:00:30.000Z");
  assert.equal(iso("2027-01-03T19:00+10:00", "Asia/Tehran"), "2027-01-03T09:00:00.000Z");
  assert.equal(iso("2027-01-03T19:00:00.500Z", "Asia/Tehran"), "2027-01-03T19:00:00.500Z");
  assert.equal(iso("2027-01-03T19:00:00.9001Z", "UTC"), "2027-01-03T19:00:00.901Z", "never early");
  assert.equal(iso("2027-01-03T19:00", "+05:30"), "2027-01-03T13:30:00.000Z");
  assert.equal(iso("2027-03-14T01:30", "America/New_York"), "2027-03-14T06:30:00.000Z", "before the change");
  assert.equal(iso("2027-03-14T02:30", "America/New_York"), "2027-03-14T07:30:00.000Z", "an hour that does not exist: 03:30");
  assert.equal(iso("2027-03-14T03:30", "America/New_York"), "2027-03-14T07:30:00.000Z", "after the change");
  assert.equal(iso("2027-11-07T01:30", "America/New_York"), "2027-11-07T05:30:00.000Z", "the first of two");
  for (const bad of ["2027-01-03", "19:00", "2027-02-30T10:00", "2027-01-03T25:00", "2027-13-01T10:00", "2027-01-03T19:00+15:00", "2027-01-03T19:00+14:59", "2027-01-03T19:00-14:30", "tomorrow", ""]) {
    assert.equal(iso(bad, "UTC"), undefined, bad);
  }
});

test("the flow file: a field, a time, and what is refused", () => {
  const till = (w: string) => flow(w).steps[1].waitTill;
  assert.equal(till("until publish_at"), "publish_at");
  assert.equal(till("until post.publish-at"), "post.publish-at");
  assert.equal(till('until "2027-01-03T19:00"'), "2027-01-03T19:00");
  assert.equal(till("30m"), undefined);
  for (const bad of ["until", "until 2027-02-30T10:00", "until 2027-01-03", "until tomorrow at 7"]) {
    const step = flow(bad).steps[1];
    assert.notEqual(step.waitTill, undefined, `${bad}: kept, so a run fails on it`);
    assert.ok("problem" in resolveWaitUntil(step.waitTill!, { tomorrow: "2027-01-03T19:00" }, "UTC"), bad);
    assert.match(step.problems?.join() ?? "", /until is followed by a date and time/, bad);
  }
  assert.match(flow("soon").steps[1].problems!.join(), /until publish_at/, "the message names the new form");
});

test("two waits on one line: refused, and the time wins over the duration", async () => {
  for (const two of ["30s\n   wait: until publish_at", "until publish_at\n   wait: 30s", "until publish_at\n   wait: event"]) {
    const step = flow(two).steps[1];
    assert.match(step.problems?.join() ?? "", /one wait:/, two);
    assert.equal(step.waitTill, "publish_at");
  }
  assert.match(flow("until publish_at\n   wait: until 2020-01-01T00:00").steps[1].problems?.join() ?? "", /one wait:/);
  const at = inHours(20);
  await drive({ publish_at: at }, { waitSecs: 1 }, (run) => assert.ok(Date.parse(run.steps[1].waitUntil!) > Date.now() + 19 * 3600e3));
  await drive({}, { waitSecs: 1 }, (run) => assert.equal(run.steps[1].status, "failed"));
});

test("the time is read from the data; anything unreadable is a problem, never now", () => {
  const now = Date.parse("2027-01-02T00:00:00Z");
  const read = (data: unknown, key = "publish_at") => resolveWaitUntil(key, data, "Asia/Tehran", now);
  assert.deepEqual(read({ publish_at: "2027-01-03T19:00" }), { at: Date.parse("2027-01-03T15:30:00Z") });
  assert.deepEqual(read({ post: { at: "2027-01-03T19:00Z" } }, "post.at"), { at: Date.parse("2027-01-03T19:00:00Z") });
  assert.deepEqual(read({ publish_at: "2027-01-01T19:00Z" }), { at: Date.parse("2027-01-01T19:00:00Z") }, "a past time is a time");
  for (const data of [undefined, null, {}, [], [{ publish_at: "2027-01-03T19:00" }], { publish_at: null }, { publish_at: "" }, { publish_at: "soon" }, { publish_at: 1799000000 }]) {
    assert.ok("problem" in read(data), JSON.stringify(data));
  }
  assert.ok("problem" in read({}, "constructor.name"), "only what the data itself holds");
  assert.match((read({ publish_at: "2027-03-03T19:00" }) as { problem: string }).problem, /more than 30 days away/);
});

test("check: a field with nobody before it to return it", () => {
  const said = (raw: string) => lintFlow(parseFlow("f.md", `---\nname: f\n---\n\n${raw}`)).map((w) => w.message).join("\n");
  assert.match(said("1. [[a]] — x\n2. [[b]] — y\n   wait: until at\n"), /waits until at but no agent before it returns data/);
  assert.doesNotMatch(said("1. [[a]] — x\n   output: json\n2. [[b]] — y\n   wait: until at\n"), /returns data/);
  assert.doesNotMatch(said("1. [[b]] — y\n   wait: until 2027-01-03T19:00\n"), /returns data/);
});

test("the editor writes it, and refuses one it cannot read", () => {
  const raw = "1. [[a]] — x\n";
  assert.match(applyPatternEdit(raw, { op: "options", step: 0, set: { wait: "until publish_at" } }), /wait: until publish_at/);
  assert.throws(() => applyPatternEdit(raw, { op: "options", step: 0, set: { wait: "until later on" } }), /wait: until is followed/);
});

async function drive(data: unknown, second: Partial<FlowStep>, body: (run: RunRecord, again: () => Promise<RunRecord>) => void | Promise<void>, zone = "Asia/Tehran") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-until-"));
  const before = { data: process.env.FOLDRUN_DATA, ws: process.env.FOLDRUN_WORKSPACE };
  process.env.FOLDRUN_DATA = root;
  delete process.env.FOLDRUN_WORKSPACE;
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    for (const d of ["runs", "flows", "agents/a"]) fs.mkdirSync(path.join(ws, d), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(path.join(ws, "agents/a/agent.md"), "---\nname: a\n---\n\nx\n");
    fs.writeFileSync(path.join(ws, "flows/f.md"), `---\nname: f\ntimezone: ${zone}\n---\n\n1. [[a]] — when?\n2. [[a]] — post\n`);
    const step = (group: number, over: Record<string, unknown>) => ({ agent: "a", instruction: "x", group, optional: false, status: "pending", events: [], result: null, costUsd: null, attempts: 0, ...over });
    const run = {
      id: "run-until-1", flow: "f", status: "queued", startedAt: new Date().toISOString(), finishedAt: null,
      steps: [
        step(1, { output: "json", status: "completed", result: "POST", conclusion: "POST", data }),
        step(2, { waitTill: "publish_at", ...second }),
      ],
    } as unknown as RunRecord;
    writeRun("acme", "desk", run);
    const again = async () => {
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { parkOnApproval: true });
      return readRun("acme", "desk", run.id)!;
    };
    await body(await again(), again);
  } finally {
    for (const [k, v] of [["FOLDRUN_DATA", before.data], ["FOLDRUN_WORKSPACE", before.ws]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const inHours = (h: number) => new Date(Date.now() + h * 3600e3).toISOString();

test("a run parks until the time its first agent gave, and a restart keeps it", async () => {
  const at = inHours(20);
  await drive({ publish_at: at }, {}, async (run, again) => {
    assert.equal(run.status, "queued");
    assert.ok(run.parkedAt, "no worker held");
    assert.equal(run.steps[1].status, "pending");
    assert.equal(run.steps[1].waitUntil, at);
    const next = await again();
    assert.equal(next.steps[1].waitUntil, run.steps[1].waitUntil);
    assert.equal(next.steps[1].events.filter((e) => /waiting until/.test(e.text)).length, 1, "said once");
  });
});

test("a time nobody can read fails the run; the agent never starts", async () => {
  await drive({ publish_at: "soon" }, {}, (run) => {
    assert.equal(run.status, "failed");
    assert.equal(run.steps[1].status, "failed");
    assert.match(run.steps[1].events.map((e) => e.text).join("\n"), /it holds "soon", not a date and time/);
  });
});

test("its on-fail: agent never does the work early either", async () => {
  await drive({}, { onFail: "a" }, (run) => {
    assert.equal(run.status, "failed");
    assert.equal(run.steps.length, 2, "no rescuer was added");
    assert.match(run.steps[1].events.map((e) => e.text).join("\n"), /not handing to \[\[a\]\]/);
  });
});

test("an agent its when: leaves out neither waits nor fails", async () => {
  await drive({}, { when: "JOB" }, (run) => {
    assert.equal(run.steps[1].status, "skipped");
    assert.equal(run.steps[1].waitUntil, undefined);
  });
});
