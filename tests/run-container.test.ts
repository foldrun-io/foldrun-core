// The container boundary's pure parts: what may come back from a run, and
// what the driver's stdout lines mean. The docker-shaped rest lives in
// tests/container-e2e.test.ts, opt-in.
//
//   node --test tests/run-container.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync as spawnSh } from "node:child_process";
import {
  DOCKERFILE,
  RUNNER_OS_DOCKERFILE,
  RUNNER_NPM,
  RUNNER_OS_ID,
  RUNNER_OS_TARGETS,
  runnerBase,
  runnerDockerfile,
  ensureRunnerImage,
  ENGINE_DOWNLOAD_ATTEMPTS,
  RETRY_SH,
  allowedBack,
  buildFailureSummary,
  applyContainerChanges,
  hashTree,
  parseDriverLine,
  parseDriverMark,
  timingLine,
  RUNTIME_CACHE,
  runnerImageRef,
  runnerImageTag,
  runtimeCacheMount,
  packInstalledCore,
  ENTRY,
} from "../src/run-container.ts";

function withRunnerImage<T>(value: string | undefined, body: () => T): T {
  const prev = process.env.FOLDRUN_RUNNER_IMAGE;
  if (value === undefined) delete process.env.FOLDRUN_RUNNER_IMAGE;
  else process.env.FOLDRUN_RUNNER_IMAGE = value;
  try {
    return body();
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_RUNNER_IMAGE;
    else process.env.FOLDRUN_RUNNER_IMAGE = prev;
  }
}

test("what the spec says agents own comes back; what they must not touch does not", () => {
  assert.ok(allowedBack("agents/writer/outputs/report.md"));
  assert.ok(allowedBack("agents/writer/memory/learned.md"));
  assert.ok(allowedBack("memory/fact.md"));
  assert.ok(allowedBack("state/cursor.json"));
  assert.ok(allowedBack("outputs/digest.md"));

  assert.ok(!allowedBack("knowledge/policy.md"), "knowledge is read-only, physically");
  assert.ok(!allowedBack("agents/writer/knowledge/prices.md"));
  assert.ok(!allowedBack("secrets.json"));
  assert.ok(!allowedBack("hooks.json"), "webhook rotation state is the platform's");
  assert.ok(!allowedBack("hook-deliveries.jsonl"));
  assert.ok(!allowedBack("runs/run-1.json"));
  assert.ok(!allowedBack(".git/config"));
  assert.ok(!allowedBack("../outside.md"), "no escaping the workspace");
  // FOL-552: a `..` segment climbs; `..` inside a name does not
  assert.ok(allowedBack("agents/_review..v2/outputs/snapshot.patch"), "an agent named _review..v2 gets its outputs back");
  assert.ok(allowedBack("agents/writer/outputs/notes..md"));
  // a real .git or node_modules anywhere, agents/ included, still stays out
  for (const no of ["agents/.git/config", "agents/.git/hooks/pre-commit", "agents/node_modules/x.js", "agents/x/node_modules/y.js"]) assert.ok(!allowedBack(no), no);
  for (const bad of ["agents/../secrets.json", "agents/writer/../../x", "agents\\..\\x", "a/..", ".."]) assert.ok(!allowedBack(bad), bad);
});

test("apply copies allowed changes, skips denied ones, deletes nothing", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-apply-"));
  try {
    const host = path.join(root, "host");
    const out = path.join(root, "out");
    // The host workspace before the run.
    fs.mkdirSync(path.join(host, "knowledge"), { recursive: true });
    fs.mkdirSync(path.join(host, "agents/writer/outputs"), { recursive: true });
    fs.writeFileSync(path.join(host, "knowledge/policy.md"), "authored truth");
    fs.writeFileSync(path.join(host, "agents/writer/outputs/old.md"), "from before");
    // What came out of the container.
    fs.mkdirSync(path.join(out, "knowledge"), { recursive: true });
    fs.mkdirSync(path.join(out, "agents/writer/outputs"), { recursive: true });
    fs.mkdirSync(path.join(out, "memory"), { recursive: true });
    fs.writeFileSync(path.join(out, "knowledge/policy.md"), "the model edited this");
    fs.writeFileSync(path.join(out, "agents/writer/outputs/report.md"), "new work");
    fs.writeFileSync(path.join(out, "memory/fact.md"), "learned");
    // old.md absent in the container copy — it must survive on the host.

    const applied = applyContainerChanges(host, out).sort();
    assert.deepEqual(applied, ["agents/writer/outputs/report.md", "memory/fact.md"]);
    assert.equal(
      fs.readFileSync(path.join(host, "knowledge/policy.md"), "utf8"),
      "authored truth",
      "a knowledge edit inside the container dies with the container",
    );
    assert.equal(fs.readFileSync(path.join(host, "agents/writer/outputs/old.md"), "utf8"), "from before");
    assert.equal(fs.readFileSync(path.join(host, "memory/fact.md"), "utf8"), "learned");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("driver lines: events and the done marker parse, noise does not", () => {
  assert.deepEqual(parseDriverLine('{"e":"event","type":"text","text":"hi"}'), {
    e: "event",
    type: "text",
    text: "hi",
  });
  // A tool call's pairing fields cross the boundary — the id on the call,
  // the duration and error flag on its completion — and nothing else does.
  assert.deepEqual(parseDriverLine('{"e":"event","type":"tool","text":"read","call":"toolu_1","junk":1}'), {
    e: "event",
    type: "tool",
    text: "read",
    call: "toolu_1",
  });
  assert.deepEqual(parseDriverLine('{"e":"event","type":"tool","text":"read","call":"toolu_1","ms":840,"err":true}'), {
    e: "event",
    type: "tool",
    text: "read",
    call: "toolu_1",
    ms: 840,
    err: true,
  });
  const done = parseDriverLine('{"e":"done","status":"completed","result":"out","costUsd":0.01}');
  // `conclusion` is null when the driver sends none — an older driver, or a
  // step that produced no text at all.
  assert.deepEqual(done, { e: "done", status: "completed", result: "out", conclusion: null, costUsd: 0.01, usage: null, res: null });

  // The model's final block crosses the boundary beside the joined reply, so
  // the host can report what a step concluded rather than how it opened.
  const withConclusion = parseDriverLine(
    '{"e":"done","status":"completed","result":"first\\nlast","conclusion":"last","costUsd":0.01}',
  );
  assert.equal((withConclusion as { conclusion?: string }).conclusion, "last");
  // Token counts survive the boundary when the driver sends them — they are
  // what lets the host reprice a routed model from the gateway's catalogue.
  const withUsage = parseDriverLine(
    '{"e":"done","status":"completed","result":"out","costUsd":0.01,"usage":{"inputTokens":100,"outputTokens":20}}',
  );
  assert.deepEqual(
    withUsage && "usage" in withUsage ? withUsage.usage : null,
    // An older driver sends no cache counts; they read as zero.
    { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
  );
  const counted = parseDriverLine('{"e":"done","status":"completed","result":"out","costUsd":0.01,"turns":12,"stopReason":"end_turn"}');
  assert.equal((counted as { turns?: number }).turns, 12);
  assert.equal((counted as { stopReason?: string }).stopReason, "end_turn");
  const sized = parseDriverLine('{"e":"event","type":"tool","text":"Read","call":"c1","ms":40,"bytes":52000}');
  assert.equal((sized as { bytes?: number }).bytes, 52000);
  const withCache = parseDriverLine(
    '{"e":"done","status":"completed","result":"out","costUsd":0.01,"usage":{"inputTokens":100,"outputTokens":20,"cacheReadTokens":9000,"cacheWriteTokens":400}}',
  );
  assert.deepEqual(
    withCache && "usage" in withCache ? withCache.usage : null,
    { inputTokens: 100, outputTokens: 20, cacheReadTokens: 9000, cacheWriteTokens: 400 },
  );

  assert.equal(parseDriverLine("npm warn deprecated something"), null);
  assert.equal(parseDriverLine('{"unrelated":"json"}'), null);
  assert.equal(parseDriverLine('{broken'), null);
  const junkStatus = parseDriverLine('{"e":"done","status":"nonsense"}');
  assert.equal(junkStatus && "status" in junkStatus ? junkStatus.status : null, "failed");
});

test("the driver's resource reading survives the boundary, nulls intact", () => {
  const done = parseDriverLine(
    '{"e":"done","status":"completed","result":"out","costUsd":0.01,' +
      '"res":{"busyCpuSecs":12.5,"peakMemBytes":1073741824,"rxBytes":180000000,"txBytes":null}}',
  );
  assert.deepEqual((done as { res?: unknown }).res, {
    busyCpuSecs: 12.5,
    peakMemBytes: 1073741824,
    rxBytes: 180000000,
    // A metric the sandbox couldn't read stays null — never zero, which
    // would claim "measured: nothing" where the truth is "not measured".
    txBytes: null,
    // A driver from before throttling was read sends none: unknown too.
    throttledSecs: null,
  });
  const now = parseDriverLine('{"e":"done","status":"completed","result":"out","res":{"busyCpuSecs":30,"throttledSecs":4.5}}');
  assert.equal((now as { res?: { throttledSecs?: number } }).res?.throttledSecs, 4.5);
});

test("a file the step never touched is not written back over a concurrent edit", () => {
  // The copy-back compared the container against the HOST, which is a
  // different question with a worse answer: a file the step never opened,
  // edited on the host while the step ran, differs — so it was written back
  // from the container's stale copy and the edit vanished. On 2026-09-03 a
  // tool.md fixed mid-run was reverted eight minutes later by a step that had
  // never read it. (A data folder here: tools/ is configuration, never taken
  // back at all since FOL-96.)
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-back-"));
  const host = path.join(base, "host");
  const handed = path.join(base, "in");
  const out = path.join(base, "out");
  for (const d of [host, handed, out]) fs.mkdirSync(path.join(d, "storage"), { recursive: true });

  // Handed to the container, and returned unchanged by the step.
  fs.writeFileSync(path.join(handed, "storage/a.md"), "original\n");
  fs.writeFileSync(path.join(out, "storage/a.md"), "original\n");
  // Meanwhile a person fixed it on the host.
  fs.writeFileSync(path.join(host, "storage/a.md"), "the fix\n");

  // And a file the step genuinely wrote.
  fs.writeFileSync(path.join(handed, "storage/b.md"), "before\n");
  fs.writeFileSync(path.join(out, "storage/b.md"), "after the step\n");
  fs.writeFileSync(path.join(host, "storage/b.md"), "before\n");

  const applied = applyContainerChanges(host, out, handed);

  assert.equal(fs.readFileSync(path.join(host, "storage/a.md"), "utf8"), "the fix\n",
    "the concurrent edit was overwritten by the container's stale copy");
  assert.equal(fs.readFileSync(path.join(host, "storage/b.md"), "utf8"), "after the step\n",
    "a file the step really changed must still come back");
  assert.deepEqual(applied, ["storage/b.md"]);

  fs.rmSync(base, { recursive: true, force: true });
});

test("node_modules never comes back", () => {
  // A dependency tree is not project content: nothing authored lives there,
  // it is enormous, and a runtime linked beside a tool so ESM can resolve it
  // would otherwise be copied back file by file.
  assert.equal(allowedBack("tools/x/node_modules/sharp/package.json"), false);
  assert.equal(allowedBack("node_modules/left-pad/index.js"), false);
  assert.equal(allowedBack("tools/x/index.mjs"), true);
});

test("two runs appending to the same ledger both keep their rows", () => {
  // outreach-desk 2026-09-14: the 09:30 run finished after a ledger-check run
  // and its copy of state/sends.md replaced the live file, erasing the other
  // run's rows. Both started from the same file; both only appended.
  for (const baselineKind of ["dir", "hashes"] as const) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-merge-"));
    const host = path.join(base, "host");
    const handed = path.join(base, "in");
    const out = path.join(base, "out");
    for (const d of [host, handed, out]) fs.mkdirSync(path.join(d, "state"), { recursive: true });
    const v1 = "| date | run |\n|---|---|\n| 09-08 | legacy |\n";
    fs.writeFileSync(path.join(handed, "state/sends.md"), v1);
    // Run A finished first and appended its row to the live file.
    fs.writeFileSync(path.join(host, "state/sends.md"), v1 + "| 09-14 | run-a |\n");
    // Run B, started from v1, appends its own.
    fs.writeFileSync(path.join(out, "state/sends.md"), v1 + "| 09-14 | run-b |\n");
    const notes: string[] = [];
    const baseline = baselineKind === "dir" ? handed : hashTree(handed);
    applyContainerChanges(host, out, baseline, (m) => notes.push(m));
    assert.equal(
      fs.readFileSync(path.join(host, "state/sends.md"), "utf8"),
      v1 + "| 09-14 | run-a |\n| 09-14 | run-b |\n",
      `${baselineKind}: an append-only file lost a concurrent run's rows`,
    );
    assert.deepEqual(notes, []);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("a real conflict keeps the live file and saves the step's copy beside it", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-conflict-"));
  const host = path.join(base, "host");
  const handed = path.join(base, "in");
  const out = path.join(base, "out");
  for (const d of [host, handed, out]) fs.mkdirSync(path.join(d, "state"), { recursive: true });
  fs.writeFileSync(path.join(handed, "state/cursor.md"), "offset: 10\n");
  fs.writeFileSync(path.join(host, "state/cursor.md"), "offset: 20\n");
  fs.writeFileSync(path.join(out, "state/cursor.md"), "offset: 15\n");
  const notes: string[] = [];
  const applied = applyContainerChanges(host, out, hashTree(handed), (m) => notes.push(m));
  assert.equal(fs.readFileSync(path.join(host, "state/cursor.md"), "utf8"), "offset: 20\n", "live edit was overwritten");
  const copies = fs.readdirSync(path.join(host, "state")).filter((f) => f.startsWith("cursor.conflict-"));
  assert.equal(copies.length, 1, "the step's version must be kept, not dropped");
  assert.equal(fs.readFileSync(path.join(host, "state", copies[0]), "utf8"), "offset: 15\n");
  assert.equal(notes.length, 1);
  assert.match(notes[0], /state\/cursor\.md/);
  assert.deepEqual(applied, [`state/${copies[0]}`]);
  fs.rmSync(base, { recursive: true, force: true });
});

test("append merge: host rows without a trailing newline, a rewrite, and a new file on both sides", async () => {
  const { mergeAppends } = await import("../src/run-container.ts");
  const b = (s: string) => Buffer.from(s, "utf8");
  assert.equal(mergeAppends(b("a\n"), b("a\nx"), b("a\ny\n"))!.toString(), "a\nx\ny\n");
  assert.equal(mergeAppends(b("a\nb\n"), b("a\nB\n"), b("a\nb\nc\n")), null, "a rewritten line is not an append");
  assert.equal(mergeAppends(null, b("{}\n"), b("[]\n")), null, "two new files are a conflict");
  // Only the base's hash known: the same answers.
  const h = (s: string) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
  assert.equal(mergeAppends(h("a\n"), b("a\nx"), b("a\ny\n"))!.toString(), "a\nx\ny\n");
  assert.equal(mergeAppends(h("a\nb\n"), b("a\nB\n"), b("a\nb\nc\n")), null);
  assert.equal(mergeAppends(h(""), b("x\n"), b("y\n"))!.toString(), "x\ny\n", "an empty base");
  assert.equal(mergeAppends(h("é\n"), b("é\nx\n"), b("é\ny\n"))!.toString(), "é\nx\ny\n", "multi-byte lines");
  assert.equal(mergeAppends(b("a\nb\n"), b("a\nb\nx\n"), b("a\nb\ny\n"))!.toString(), "a\nb\nx\ny\n");
  assert.equal(mergeAppends(b("a"), b("ab\n"), b("ac\n")), null, "a base that ends mid-line");
});

// A conflicted file of a few MB held the worker's event loop for minutes on
// 6 Oct 2026 (the liveness probe killed it every 4.5 minutes).
test("mergeAppends is linear in the file's size", async () => {
  const { mergeAppends } = await import("../src/run-container.ts");
  const base = Array.from({ length: 50_000 }, (_, i) => `{"line":${i},"pad":"${"x".repeat(80)}"}`).join("\n") + "\n";
  const t = Date.now();
  assert.equal(mergeAppends("0".repeat(64), Buffer.from(base + "host\n"), Buffer.from(base + "step\n")), null);
  const hash = crypto.createHash("sha256").update(base, "utf8").digest("hex");
  assert.equal(mergeAppends(hash, Buffer.from(base + "host\n"), Buffer.from(base + "step\n"))!.length, base.length + 10);
  assert.ok(Date.now() - t < 2000, `took ${Date.now() - t}ms on a ${(base.length / 1e6).toFixed(1)}MB file`);
});

// FOLDRUN_RUNNER_IMAGE names an image to run as-is; anything falsy means
// "build the content-hash image core produces itself". An empty string used
// to survive `??` into the build path as `docker build -t ""`, which docker
// rejects ("repository name must have at least one component"), so every step
// failed with the var set empty — exactly what a compose `${VAR:-…}` yields
// when someone tries to clear it. runnerImageRef resolves this without docker.
test("an empty or unset FOLDRUN_RUNNER_IMAGE builds the content-hash tag; a real value is used as-is", () => {
  const content = withRunnerImage(undefined, () => runnerImageTag());
  assert.notEqual(content, "");

  const empty = withRunnerImage("", () => runnerImageRef());
  assert.notEqual(empty.tag, "", "an empty value must not become an empty docker tag");
  assert.equal(empty.tag, content);
  assert.equal(empty.explicit, false);

  const unset = withRunnerImage(undefined, () => runnerImageRef());
  assert.equal(unset.tag, content);
  assert.equal(unset.explicit, false);

  const set = withRunnerImage("ghcr.io/foldrun-io/runner:v9", () => runnerImageRef());
  assert.equal(set.tag, "ghcr.io/foldrun-io/runner:v9");
  assert.equal(set.explicit, true);

  // The arch suffix is core's own naming for a cross-built image and rides
  // only the content-hash tag — an explicit image name is taken verbatim.
  const built = withRunnerImage("", () => runnerImageRef({ platform: "linux/arm64" }));
  assert.equal(built.tag, `${content}-arm64`);
  const explicit = withRunnerImage("me/runner:x", () => runnerImageRef({ platform: "linux/arm64" }));
  assert.equal(explicit.tag, "me/runner:x");
});

// The slim image is its own tag and its own override, so a step that asks
// for it can never be handed the full image by name collision, and setting
// one override never moves the other.
test("the slim variant has its own tag and its own override", () => {
  const prev = process.env.FOLDRUN_RUNNER_SLIM_IMAGE;
  try {
    delete process.env.FOLDRUN_RUNNER_SLIM_IMAGE;
    const full = withRunnerImage(undefined, () => runnerImageTag());
    const slim = withRunnerImage(undefined, () => runnerImageTag("slim"));
    assert.equal(slim, `${full}-slim`);
    // FOLDRUN_RUNNER_IMAGE names the full image only.
    const ref = withRunnerImage("reg/runner:full", () => runnerImageRef({ variant: "slim" }));
    assert.equal(ref.tag, slim);
    assert.equal(ref.explicit, false);
    process.env.FOLDRUN_RUNNER_SLIM_IMAGE = "reg/runner:slim";
    const set = withRunnerImage("reg/runner:full", () => runnerImageRef({ variant: "slim" }));
    assert.deepEqual(set, { tag: "reg/runner:slim", explicit: true });
    assert.equal(withRunnerImage("reg/runner:full", () => runnerImageRef()).tag, "reg/runner:full");
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_RUNNER_SLIM_IMAGE;
    else process.env.FOLDRUN_RUNNER_SLIM_IMAGE = prev;
  }
});

// A secret whose value holds a newline used to be dropped from the env
// file without a word — docker's --env-file is one KEY=value per line —
// and the step failed later, elsewhere, on a variable that read as unset.
test("a secret with a line break crosses as a file, and the trace says so", async () => {
  const { stageContainerEnv } = await import("../src/run-container.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-envfile-"));
  try {
    const events: string[] = [];
    const env = stageContainerEnv(
      {
        PLAIN_TOKEN: "abc123",
        PEM_KEY: "@file -----BEGIN KEY-----\nabc\n-----END KEY-----\n",
        MULTI_LINE: "line one\nline two",
        CRLF_VALUE: "first\r\nsecond",
      },
      root,
      "agents/worker",
      (type, text) => events.push(`${type}: ${text}`),
    );
    assert.equal(env.PLAIN_TOKEN, "abc123", "a plain value goes through the env file");
    assert.equal(env.PEM_KEY, "/workspace/agents/worker/.secret-files/pem_key");
    assert.equal(env.MULTI_LINE, "/workspace/agents/worker/.secret-files/multi_line", "not dropped: a path the step can read");
    assert.equal(env.CRLF_VALUE, "/workspace/agents/worker/.secret-files/crlf_value");
    assert.equal(fs.readFileSync(path.join(root, "agents/worker/.secret-files/multi_line"), "utf8"), "line one\nline two");
    for (const v of Object.values(env)) assert.ok(!/[\r\n]/.test(v), "nothing with a line break reaches the env file");
    assert.deepEqual(
      events.filter((e) => /line break/.test(e)).map((e) => e.replace(/ holds .*/, "")),
      ["info: MULTI_LINE", "info: CRLF_VALUE"],
      "each secret that could not cross as a variable is named on the trace",
    );
    assert.ok(events.every((e) => !e.includes("line one")), "the value itself never appears in an event");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------- runtimeCacheMount: the container tier's cache is a Docker NAMED
// volume, never a host path. The bug this replaces was a `-v <hostpath>:...`
// under FOLDRUN_DATA, which the host daemon on the far end of the socket could
// not resolve ("mounts denied"). Save/restore the two env vars it reads.
function withCacheEnv<T>(
  vars: { cache?: string; data?: string },
  body: () => T,
): T {
  const prev = {
    cache: process.env.FOLDRUN_RUNTIME_CACHE,
    data: process.env.FOLDRUN_DATA,
  };
  const set = (k: "FOLDRUN_RUNTIME_CACHE" | "FOLDRUN_DATA", v: string | undefined) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  set("FOLDRUN_RUNTIME_CACHE", vars.cache);
  set("FOLDRUN_DATA", vars.data);
  try {
    return body();
  } finally {
    set("FOLDRUN_RUNTIME_CACHE", prev.cache);
    set("FOLDRUN_DATA", prev.data);
  }
}

test("runtimeCacheMount: off, and unsafe or empty tenants, all yield no mount", () => {
  withCacheEnv({ cache: "off" }, () => {
    assert.equal(runtimeCacheMount("acct-1"), null, "FOLDRUN_RUNTIME_CACHE=off disables the cache");
  });
  withCacheEnv({ cache: undefined }, () => {
    assert.equal(runtimeCacheMount(undefined), null, "no tenant, no mount");
    assert.equal(runtimeCacheMount(""), null, "empty tenant, no mount");
    assert.equal(runtimeCacheMount("../evil"), null, "path traversal is refused");
    assert.equal(runtimeCacheMount("."), null, "a lone dot is refused");
    assert.equal(runtimeCacheMount(".."), null, "a lone dot-dot is refused");
    assert.equal(runtimeCacheMount("a/b"), null, "a slash is not a single segment");
  });
});

test("runtimeCacheMount: a real tenant mounts a volume NAME, never a host path under FOLDRUN_DATA", () => {
  // This is the regression guard for the mounts-denied bug: the source must be
  // a daemon-resolvable volume name, not a filesystem path the daemon can't see.
  withCacheEnv({ cache: undefined, data: "/data" }, () => {
    const m = runtimeCacheMount("acct-123");
    assert.ok(m, "a safe tenant produces a mount");
    assert.ok(!path.isAbsolute(m!.source), "the source is not an absolute path");
    assert.ok(!m!.source.includes("/"), "the source is a volume name, not a path");
    assert.ok(
      !m!.source.startsWith(process.env.FOLDRUN_DATA!),
      "the source is not under FOLDRUN_DATA — the exact shape that failed with 'mounts denied'",
    );
    assert.ok(!m!.source.includes(".runtimes-sandbox"), "the old host-dir path is gone");
  });
});

test("runtimeCacheMount: target is RUNTIME_CACHE, and distinct tenants get distinct volumes", () => {
  withCacheEnv({ cache: undefined }, () => {
    const a = runtimeCacheMount("acct-a");
    const b = runtimeCacheMount("acct-b");
    assert.equal(a!.target, RUNTIME_CACHE, "mounted where prepareRuntime looks");
    assert.equal(b!.target, RUNTIME_CACHE);
    assert.notEqual(a!.source, b!.source, "one volume per tenant — no shared, executable cache");
  });
});

test("runtimeCacheMount: the volume name satisfies Docker's charset rule", () => {
  // Docker's own rule (docker/docker names.go): [a-zA-Z0-9][a-zA-Z0-9_.-]*
  const DOCKER_VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
  withCacheEnv({ cache: undefined }, () => {
    for (const tenant of ["acct-123", "ABC123", "a_b-c", "acct.1", "0account", "x"]) {
      const m = runtimeCacheMount(tenant);
      assert.ok(m, `${tenant} is a safe segment and should mount`);
      assert.match(
        m!.source,
        DOCKER_VOLUME_NAME,
        `volume name ${m!.source} must be a legal Docker volume name`,
      );
    }
  });
});

test("mtimeManifest + APPLY_MTIMES_JS put back the times a copy lost", async () => {
  const { mtimeManifest, APPLY_MTIMES_JS } = await import("../src/run-container.ts");
  const { spawnSync } = await import("node:child_process");
  const src = fs.mkdtempSync(path.join(os.tmpdir(), "mt-src-"));
  fs.mkdirSync(path.join(src, "storage"));
  fs.writeFileSync(path.join(src, "storage/pending-replies.json"), "{}");
  const old = new Date("2026-09-13T23:42:08Z");
  fs.utimesSync(path.join(src, "storage/pending-replies.json"), old, old);
  const manifest = mtimeManifest(src);
  // A copy that stamps "now", the way kubectl cp's tar -m does.
  const dst = fs.mkdtempSync(path.join(os.tmpdir(), "mt-dst-"));
  fs.cpSync(src, dst, { recursive: true });
  const f = path.join(dst, "storage/pending-replies.json");
  assert.ok(Date.now() - fs.statSync(f).mtimeMs < 60_000, "the copy looks fresh — the bug");
  const m = path.join(os.tmpdir(), `mt-${process.pid}.json`);
  fs.writeFileSync(m, JSON.stringify(manifest));
  const r = spawnSync(process.execPath, ["-e", APPLY_MTIMES_JS, m, dst]);
  assert.equal(r.status, 0, String(r.stderr));
  assert.equal(Math.round(fs.statSync(f).mtimeMs / 1000), Math.round(old.getTime() / 1000));
});

/** One stage of a Dockerfile: from its `FROM … AS <name>` line to the next FROM. */
function stage(text: string, name: string): string {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => new RegExp(`^FROM \\S+ AS ${name}$`).test(l));
  assert.ok(at >= 0, `there is a stage ${name}`);
  const next = lines.findIndex((l, i) => i > at && l.startsWith("FROM "));
  return lines.slice(at, next < 0 ? undefined : next).join("\n");
}

test("the base image is pinned by digest — the same runner tag must always hold the same base", () => {
  const from = DOCKERFILE.split("\n")[0];
  assert.match(from, /^FROM node:[\d.]+-[a-z]+-slim@sha256:[0-9a-f]{64} AS base$/);
  assert.doesNotMatch(DOCKERFILE, /FROM node:[^@\s]+ /, "no floating node tag anywhere");
});

// FOL-50 part 2: the OS part is a base image of its own on the hosted
// platform, so a release that changes only core keeps the dpkg status a
// runtime: system: snapshot was built on.
const BASE = { slim: `ghcr.io/foldrun-io/runner-base@sha256:${"a".repeat(64)}`, full: `ghcr.io/foldrun-io/runner-base@sha256:${"b".repeat(64)}` };

test("every apt and browser install is in the OS part; the app part only copies files", () => {
  for (const name of ["core", "slim", "full"]) {
    const s = stage(DOCKERFILE, name).split("\n").filter((l) => !l.startsWith("#")).join("\n");
    assert.doesNotMatch(s, /apt-get|dpkg|playwright install|npm install -g/, `${name} writes nothing dpkg or the browsers own`);
  }
  for (const target of Object.values(RUNNER_OS_TARGETS)) assert.match(RUNNER_OS_DOCKERFILE, new RegExp(`^FROM \\S+ AS ${target}$`, "m"));
  assert.ok(DOCKERFILE.startsWith(RUNNER_OS_DOCKERFILE), "a self-contained build is the OS part then the app part");
  // Node's image lags Debian security: a refresh must pick fixes up.
  assert.match(stage(DOCKERFILE, "base"), /DEBIAN_FRONTEND=noninteractive apt-get upgrade -y/);
});

test("each OS target records its definition, and the app part refuses a base from another one", () => {
  assert.match(RUNNER_OS_ID, /^[0-9a-f]{16}$/);
  assert.doesNotMatch(RUNNER_OS_DOCKERFILE, /@@/, "the id is substituted in");
  for (const target of Object.values(RUNNER_OS_TARGETS)) {
    const s = stage(RUNNER_OS_DOCKERFILE, target);
    assert.match(s, new RegExp(`LABEL io\\.foldrun\\.runner-os=${RUNNER_OS_ID}\\n`));
    assert.match(s, new RegExp(`^RUN echo ${RUNNER_OS_ID} > /etc/foldrun-runner-os$`, "m"));
  }
  for (const name of ["slim", "full"]) {
    const run = stage(DOCKERFILE, name).split("\n")[1];
    assert.match(run, new RegExp(`^RUN test "\\$\\(cat /etc/foldrun-runner-os 2>/dev/null\\)" = "${RUNNER_OS_ID}"`));
  }
  // The guard itself, run by sh: the right id passes, another fails naming both.
  const guard = stage(DOCKERFILE, "slim").split("\n").slice(1, 3).join("\n").replace(/^RUN /, "").replace(/\\\n/g, "");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "os-guard-"));
  try {
    const run = (id: string | null) => {
      const f = path.join(dir, "foldrun-runner-os");
      if (id === null) fs.rmSync(f, { force: true });
      else fs.writeFileSync(f, id + "\n");
      return spawnSh("sh", ["-c", guard.replaceAll("/etc/foldrun-runner-os", f)], { encoding: "utf8" });
    };
    assert.equal(run(RUNNER_OS_ID).status, 0);
    const other = run("0123456789abcdef");
    assert.notEqual(other.status, 0);
    assert.match(other.stderr, new RegExp(`runner image: its base was built from another definition \\(wants ${RUNNER_OS_ID}, has 0123456789abcdef\\)`));
    assert.match(run(null).stderr, /has none/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("with a base, the app part is built FROM its two images by digest and is otherwise the same text", () => {
  const on = runnerDockerfile(BASE);
  assert.deepEqual(on.split("\n").slice(0, 3), [`FROM ${BASE.slim} AS slim-os`, `FROM ${BASE.full} AS browsers`, "FROM slim-os AS base"]);
  assert.doesNotMatch(on, /apt-get|node:26/, "no OS in it");
  assert.equal(on.slice(on.indexOf("FROM base AS core")), DOCKERFILE.slice(DOCKERFILE.indexOf("FROM base AS core")));
  assert.equal(runnerDockerfile(), DOCKERFILE);
});

test("FOLDRUN_RUNNER_BASE_SLIM and _FULL: both or neither, each by digest", () => {
  assert.equal(runnerBase({}), null);
  assert.equal(runnerBase({ FOLDRUN_RUNNER_BASE_SLIM: "", FOLDRUN_RUNNER_BASE_FULL: "" }), null, "empty is unset");
  assert.deepEqual(runnerBase({ FOLDRUN_RUNNER_BASE_SLIM: BASE.slim, FOLDRUN_RUNNER_BASE_FULL: BASE.full }), BASE);
  assert.deepEqual(runnerBase({ FOLDRUN_RUNNER_BASE_SLIM: "localhost:5000/base@sha256:" + "c".repeat(64), FOLDRUN_RUNNER_BASE_FULL: BASE.full })?.slim, "localhost:5000/base@sha256:" + "c".repeat(64));
  assert.throws(() => runnerBase({ FOLDRUN_RUNNER_BASE_FULL: BASE.full }), /go together/);
  assert.throws(() => runnerBase({ FOLDRUN_RUNNER_BASE_SLIM: BASE.slim, FOLDRUN_RUNNER_BASE_FULL: "ghcr.io/foldrun-io/runner-base:latest" }), /FOLDRUN_RUNNER_BASE_FULL must name an image by digest/);
  assert.throws(() => runnerBase({ FOLDRUN_RUNNER_BASE_SLIM: `${BASE.slim}\nRUN id`, FOLDRUN_RUNNER_BASE_FULL: BASE.full }), /by digest/, "no Dockerfile text through the variable");
});

function withBase<T>(base: typeof BASE | null, body: () => T): T {
  const prev = [process.env.FOLDRUN_RUNNER_BASE_SLIM, process.env.FOLDRUN_RUNNER_BASE_FULL];
  if (base) { process.env.FOLDRUN_RUNNER_BASE_SLIM = base.slim; process.env.FOLDRUN_RUNNER_BASE_FULL = base.full; }
  else { delete process.env.FOLDRUN_RUNNER_BASE_SLIM; delete process.env.FOLDRUN_RUNNER_BASE_FULL; }
  try {
    return body();
  } finally {
    for (const [k, v] of [["FOLDRUN_RUNNER_BASE_SLIM", prev[0]], ["FOLDRUN_RUNNER_BASE_FULL", prev[1]]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("a base is part of the runner tag: a new base is a new tag, the same base the same tag", () => {
  const none = withRunnerImage(undefined, () => withBase(null, () => runnerImageTag()));
  const one = withRunnerImage(undefined, () => withBase(BASE, () => runnerImageTag()));
  const again = withRunnerImage(undefined, () => withBase(BASE, () => runnerImageTag()));
  const other = withRunnerImage(undefined, () => withBase({ ...BASE, full: BASE.full.replace(/b{64}$/, "d".repeat(64)) }, () => runnerImageTag()));
  assert.notEqual(none, one);
  assert.equal(one, again);
  assert.notEqual(one, other);
});

test("ensureRunnerImage builds the Dockerfile the tag hashed, base and all", () => {
  // A fake container CLI: `image inspect` misses, `build` records the
  // Dockerfile it was given and succeeds.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-docker-"));
  const cli = path.join(dir, "docker");
  fs.writeFileSync(cli, `#!/bin/sh\nif [ "$1" = image ]; then exit 1; fi\nfor a; do last=$a; done\ncp "$last/Dockerfile" "${dir}/built"\necho "$@" > "${dir}/args"\n`, { mode: 0o755 });
  // And a fake npm: `npm pack <dir> --pack-destination <build>` leaves a
  // tarball name, without running core's prepare build.
  fs.writeFileSync(path.join(dir, "npm"), `#!/bin/sh\ntouch "$4/foldrun-core-0.0.0.tgz"\necho foldrun-core-0.0.0.tgz\n`, { mode: 0o755 });
  const prev = process.env.FOLDRUN_CONTAINER_CLI;
  const prevPath = process.env.PATH;
  process.env.FOLDRUN_CONTAINER_CLI = cli;
  process.env.PATH = `${dir}:${prevPath}`;
  try {
    const r = withRunnerImage(undefined, () => withBase(BASE, () => ensureRunnerImage({ variant: "slim" })));
    assert.equal(r.tag, withRunnerImage(undefined, () => withBase(BASE, () => runnerImageTag("slim"))));
    assert.equal(fs.readFileSync(path.join(dir, "built"), "utf8"), runnerDockerfile(BASE));
    assert.match(fs.readFileSync(path.join(dir, "args"), "utf8"), /--target slim /);
    assert.match(r.log.join("\n"), /on base bbbbbbbbbbbb/);
    assert.throws(() => withRunnerImage(undefined, () => withBase(BASE, () => ensureRunnerImage({ platform: "linux/arm64" }))), /names one platform's images/);
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_CONTAINER_CLI;
    else process.env.FOLDRUN_CONTAINER_CLI = prev;
    process.env.PATH = prevPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Lightpanda past 0.3.6 needs glibc 2.38 — the base must not be Debian 12", () => {
  const lp = DOCKERFILE.match(/lightpanda-io\/browser\/releases\/download\/(\d+)\.(\d+)\.(\d+)\//);
  assert.ok(lp, "Lightpanda is downloaded by an exact version");
  const [maj, min, pat] = lp!.slice(1).map(Number);
  const past036 = maj > 0 || min > 3 || (min === 3 && pat > 6);
  if (past036) assert.doesNotMatch(DOCKERFILE.split("\n")[0], /bookworm/, "bookworm's glibc 2.36 cannot run it");
});

test("the slim runner ships fonts — without them every non-browser render draws empty boxes", () => {
  const slim = stage(DOCKERFILE, "slim-os");
  assert.match(slim, /fonts-dejavu-core/);
  assert.match(slim, /fontconfig/);
  // Emoji, CJK, Devanagari and Thai drew as empty boxes with DejaVu alone.
  for (const pkg of ["fonts-symbola", "fonts-wqy-microhei", "fonts-lohit-deva", "fonts-tlwg-loma-otf"]) assert.match(slim, new RegExp(pkg));
  // Not in base: the full image's browser layers must stay cached.
  assert.doesNotMatch(stage(DOCKERFILE, "base"), /fonts-dejavu/);
});

test("core is installed in its own stage — the tarball and core's README never become a layer of slim or full", () => {
  const core = stage(DOCKERFILE, "core");
  assert.match(core, /COPY foldrun-core\.tgz/);
  assert.match(core, /rm -f foldrun-core\.tgz node_modules\/@foldrun\/core\/README\.md/);
  const slim = stage(DOCKERFILE, "slim");
  const full = stage(DOCKERFILE, "full");
  for (const stage of [slim, full]) {
    assert.match(stage, /COPY --from=core --chown=agent:agent \/opt\/runner\/ \.\//);
    assert.doesNotMatch(stage, /foldrun-core\.tgz/);
  }
});

test("the browsers stage installs Xvfb by name — headless: false must not hang on a Playwright dependency list", () => {
  const browsers = stage(DOCKERFILE, "browsers");
  assert.match(browsers, /apt-get install -y --no-install-recommends xvfb\b/);
  const commands = browsers.split("\n").filter((l) => !l.startsWith("#")).join("\n");
  assert.doesNotMatch(commands, /xauth/, "nothing runs xvfb-run, so nothing needs xauth");
});

test("the browsers stage installs certutil — a held Firefox trusts the egress CA only from its profile's NSS database (FOL-128)", () => {
  const browsers = stage(DOCKERFILE, "browsers");
  assert.match(browsers, /apt-get install -y --no-install-recommends [^\n]*\blibnss3-tools\b/);
  assert.doesNotMatch(stage(DOCKERFILE, "slim"), /libnss3-tools/, "slim has no Firefox, so no certutil");
});

test("the full image writes down which engines it has, and an x86_64 build missing one fails", () => {
  const browsers = stage(DOCKERFILE, "browsers");
  assert.match(browsers, /\/opt\/browser\/engines\.json/);
  for (const e of ["chromium", "chrome", "firefox", "webkit", "lightpanda", "obscura"]) assert.match(browsers, new RegExp(`"${e}"|\\b${e}: one\\(`), `${e} is in the manifest`);
  assert.match(browsers, /arch === "x86_64"\) \{[^}]*process\.exit\(1\)/);
  // The probe is one shell-quoted program: a single quote inside it would end it early.
  const probe = browsers.split("RUN node -e '")[1].split("\n '")[0];
  assert.doesNotMatch(probe, /'/);
});

test("every best-effort engine download retries before the build gives up on it", () => {
  const browsers = stage(DOCKERFILE, "browsers");
  const runs = browsers.replace(/\\\n/g, "").split("\n").filter((l) => l.startsWith("RUN "));
  for (const engine of ["chrome", "chrome-beta", "lightpanda", "obscura"]) {
    const run = runs.find((r) => new RegExp(`retry ${engine} `).test(r));
    assert.ok(run, `${engine}'s download goes through retry`);
    assert.ok(run!.includes(RETRY_SH), `the RUN that retries ${engine} defines retry (a RUN is its own shell)`);
  }
  // The checksum is inside what is retried: a truncated download is a failed one.
  for (const engine of ["lightpanda", "obscura"]) {
    const run = runs.find((r) => r.includes(`retry ${engine} fetch`))!;
    assert.match(run.split("fetch() {")[1].split("; }")[0], /sha256sum -c/);
  }
  assert.equal(ENGINE_DOWNLOAD_ATTEMPTS, 3);
});

test("retry: tries three times with a growing wait, says so on stderr, and gives up with a failure", () => {
  // sleep is stubbed so the backoff is recorded, not waited.
  const script = `${RETRY_SH}
sleep() { echo "slept $1" >&2; }
c=0; flaky() { c=$((c+1)); [ "$c" -ge 2 ]; }
retry flaky flaky && echo "flaky ok after $c"
retry broken false || echo "broken gave up"`;
  const r = spawnSh("sh", ["-c", script], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /flaky ok after 2/);
  assert.match(r.stdout, /broken gave up/);
  assert.match(r.stderr, /runner image: broken - download failed \(attempt 1 of 3\), retrying in 15s/);
  assert.match(r.stderr, /runner image: broken - download failed \(attempt 2 of 3\), retrying in 30s/);
  assert.match(r.stderr, /runner image: broken - download failed 3 times, giving up/);
  assert.equal((r.stderr.match(/slept/g) ?? []).length, 1 + 2, "one wait for flaky, two for broken");
});

test("a missing engine on x86_64 is named on a line of its own that leads the failure", () => {
  const browsers = stage(DOCKERFILE, "browsers");
  assert.match(browsers, /"runner image: MISSING ENGINES on x86_64: " \+ missing\.join\(", "\)/);
});

test("buildFailureSummary keeps the engine lines from anywhere in the log, not just its last 2000 characters", () => {
  const log = [
    "#5 [browsers 3/6] RUN npm install -g playwright",
    "#5 812.1 runner image: chrome - download failed (attempt 1 of 3), retrying in 15s",
    "#5 845.9 runner image: chrome - download failed 3 times, giving up",
    "#5 846.0 runner image: chrome not installed - engine: chrome would fall back to chromium",
    "#5 DONE 900.2s",
    "#9 [browsers 6/6] RUN node -e ' const fs = require(\"fs\") ...",
    "#9 3.112 {\"arch\":\"x86_64\"}",
    "#9 3.113 runner image: MISSING ENGINES on x86_64: chrome",
    "#9 3.113 runner image: every engine ships for x86_64, so a missing one is a failed download - failing the build",
    "#9 ERROR: process \"/bin/sh -c node -e '" + "x".repeat(4000) + "'\" did not complete successfully: exit code: 1",
    "Dockerfile:91",
    "x".repeat(5000),
  ].join("\n");
  assert.doesNotMatch(log.slice(-2000), /MISSING ENGINES/, "the fixture reproduces the lost line");
  const s = buildFailureSummary(log);
  const lines = s.split("\n");
  assert.equal(lines[0], "  runner image: MISSING ENGINES on x86_64: chrome", "the missing engines lead");
  assert.match(s, /runner image: chrome - download failed 3 times, giving up/);
  assert.doesNotMatch(s, /#9 3\.113/, "BuildKit's step prefix is taken off");
  const error = lines.find((l) => l.includes("ERROR:"))!;
  assert.ok(error.length < 320, "an ERROR line quoting the whole instruction is cut short");
  assert.ok(s.length < 1500 + 2000, "a summary, not the log");
  assert.match(buildFailureSummary("nothing useful"), /no engine or ERROR line/);
});

// The engine's own home files in an agent's folder (settings, backups,
// plugin caches, every session's transcript) never go into a sandbox and
// never come back — 5,274 of them had piled up on the box by 6 Oct 2026.
test("the agent engine's home files are neither copied in nor applied back", async () => {
  const { allowedBack } = await import("../src/run-container.ts");
  const { isPlatformPath } = await import("../src/store.ts");
  for (const p of [
    "agents/writer/.claude.json",
    "agents/writer/.claude/projects/-workspace-agents-writer/0b1318ab.jsonl",
    "agents/writer/.claude/backups/.claude.json.backup.1791155292509",
    "agents/writer/.claude/plugins/plugin-directory-cache-v2.json",
    "agents/writer/.claude/.last-cleanup",
    "agents/post-writer/.claude.conflict-muvssaf1.json",
    "agents/writer/.claude",
  ]) {
    assert.ok(isPlatformPath(p), `${p} is the engine's, not the workspace's`);
    assert.equal(allowedBack(p), false, `${p} must not come back`);
  }
  for (const p of [
    ".claude/agents/researcher.md", // an author's Claude Code subagent, imported as an agent
    "agents/writer/agent.md",
    "agents/writer/outputs/claude-notes.md",
    "agents/writer/my.claude.txt",
  ]) {
    assert.equal(isPlatformPath(p), false, `${p} is the workspace's own`);
  }
  assert.equal(allowedBack("agents/writer/outputs/claude-notes.md"), true);
});

test("a run's caches never come back: agents/<a>/.cache and .npm are refused, and the driver points XDG_CACHE_HOME out of the workspace", async () => {
  assert.equal(allowedBack("agents/poster/.cache/claude-cli-nodejs/x/mcp-logs/run.jsonl"), false);
  assert.equal(allowedBack("agents/poster/.cache/"), false);
  assert.equal(allowedBack("agents/poster/.npm/_logs/debug.log"), false);
  assert.ok(allowedBack("agents/poster/outputs/report.md"), "an agent's real output still comes back");
  assert.ok(allowedBack("agents/poster/memory/learned.md"));
  const src = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "run-container.ts"), "utf8");
  assert.ok(src.includes('HOME: "/home/agent", TMPDIR: temp'));
  assert.ok(src.includes('fs.mkdtempSync("/tmp/foldrun-step-")'));
  assert.match(src, /env\.XDG_CACHE_HOME = "\/home\/agent\/\.cache";/);
});

test("a start-up mark is read as a phase, and is never a step event or a result", () => {
  const line = '{"e":"mark","name":"driver","at":1760659200123}';
  assert.deepEqual(parseDriverMark(line), { name: "driver", at: 1760659200123 });
  // what a worker that predates marks does with the line: skips it, so it
  // can neither print it nor take it for the step's done line
  assert.equal(parseDriverLine(line), null);
  // the shim's line, when its date has no %3N, and names nobody knows
  assert.equal(parseDriverMark('{"e":"mark","name":"shim","at":%3N}'), null);
  assert.equal(parseDriverMark('{"e":"mark","name":"lunch","at":1}'), null);
  assert.equal(parseDriverMark('{"e":"event","type":"info","text":"x"}'), null);
});

test("the timing line names the start-up phases in the order they happen", () => {
  const line = timingLine({
    sandboxMs: 860,
    firstOutputMs: 6100,
    totalMs: 40_000,
    phases: { model: 7400, ready: 1300, services: 400, go: 3300 },
  });
  assert.match(line, /^timing: sandbox ready in 0\.86s, first output \+6\.10s, 40\.00s total · start-up: /);
  assert.match(line, /services 0\.40s → ready 1\.30s → go 3\.30s → model 7\.40s$/);
  // and is unchanged for an executor that marks nothing
  assert.equal(timingLine({ sandboxMs: 860, firstOutputMs: null, totalMs: 1000 }), "timing: sandbox ready in 0.86s, no output, 1.00s total");
});

// FOL-19: a model-named declared secret crosses as FOLDRUN_DECLARED_<NAME>;
// the driver maps it back for the agent's API and script tools only, so an
// API query ${ANTHROPIC_API_KEY} gets the declared value, never the model's.
test("the driver gives the agent's tools the declared value under its own name, and the model keeps its env", () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "run-container.ts"), "utf8");
  const map = src.match(/  const toolEnv = \{ \.\.\.env \};\n  for \(.*\n/);
  assert.ok(map, "the mapping is in the driver");
  const run = new Function("env", `${map![0]}; return toolEnv;`) as (env: Record<string, string>) => Record<string, string>;
  const env = { ANTHROPIC_API_KEY: "${FOLDRUN_MODEL_KEY}", FOLDRUN_DECLARED_ANTHROPIC_API_KEY: "${ANTHROPIC_API_KEY}", CRM: "x" };
  const tools = run(env);
  assert.equal(tools.ANTHROPIC_API_KEY, "${ANTHROPIC_API_KEY}", "the tools get the declared secret (here its proxy placeholder)");
  assert.equal(env.ANTHROPIC_API_KEY, "${FOLDRUN_MODEL_KEY}", "the env the model runs with is untouched");
  assert.equal(tools.CRM, "x");
  // The step's own identifiers are the platform's: nothing maps over them (FOL-449).
  const stamped = run({ FOLDRUN_STEP_ATTEMPT_ID: "att_real", FOLDRUN_DECLARED_FOLDRUN_STEP_ATTEMPT_ID: "att_forged", FOLDRUN_RUN_ID: "run-real", FOLDRUN_DECLARED_FOLDRUN_RUN_ID: "run-forged" });
  assert.equal(stamped.FOLDRUN_STEP_ATTEMPT_ID, "att_real");
  assert.equal(stamped.FOLDRUN_RUN_ID, "run-real");
  assert.match(src, /buildApiTools\("", input\.apis, undefined, \{ env: toolEnv, missing: \[\] \}, keepIn\)/);
  assert.match(src, /input\.scripts,\n    toolEnv,/);
  assert.match(src, /verifyEnv: toolEnv,/, "verify: gets the declared value too");
  // After the runtime and a mid-step install have added their paths to env.
  assert.ok(src.indexOf("const toolEnv = { ...env };") > src.indexOf("Object.assign(env, stepInstallEnv(installDir, env))"));
});

test("the driver written into the runner image is plain JS node can load (a TS cast in it broke every step, 21 Oct 2026)", async () => {
  const { DRIVER } = await import("../src/run-container.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-driver-"));
  const file = path.join(dir, "driver.mjs");
  fs.writeFileSync(file, DRIVER);
  const r = spawnSh(process.execPath, ["--check", file], { encoding: "utf8" });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
});

// FOL-374, 26 Nov 2026: the driver wrote its done line and called
// process.exit at once; on a pipe a long line was cut, and a finished job was
// marked failed. finishWith keeps the outcome in done.json and exits only once
// stdout has taken the whole line. Run the driver's own helper, as written into
// the image, against a reader that is slow to drain the pipe.
test("FOL-374: the driver's last line reaches a slow pipe whole, and done.json holds the same outcome", { timeout: 30_000 }, async () => {
  const { DRIVER } = await import("../src/run-container.ts");
  const start = DRIVER.indexOf('const DONE_FILE = "/opt/runner/job/done.json";');
  const end = DRIVER.indexOf("\n};\n", start);
  assert.ok(start > 0 && end > start, "the driver defines finishWith");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-finish-"));
  try {
    const doneFile = path.join(dir, "done.json");
    const helper = DRIVER.slice(start, end + 3).replace("/opt/runner/job/done.json", doneFile);
    const result = "x".repeat(4_000_000);
    const file = path.join(dir, "finish.mjs");
    fs.writeFileSync(file, `import fs from "node:fs";\n${helper}\nfinishWith({ e: "done", status: "completed", result: ${JSON.stringify(result)} });\n`);
    const child = spawn(process.execPath, [file], { stdio: ["ignore", "pipe", "inherit"] });
    const closed = new Promise<number | null>((r) => child.on("close", (c) => r(c)));
    child.stdout.pause();
    await new Promise((r) => setTimeout(r, 300)); // the pipe fills while nobody reads
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.stdout.resume();
    const code = await closed;
    const out = Buffer.concat(chunks).toString("utf8");
    assert.equal(code, 0);
    assert.ok(out.endsWith("\n"), `the line ends (${out.length} bytes arrived)`);
    assert.equal(JSON.parse(out).result.length, result.length, "the whole result arrived on stdout");
    assert.equal(JSON.parse(fs.readFileSync(doneFile, "utf8")).result.length, result.length, "done.json holds it too");
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), [], "written whole, then renamed into place");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("FOL-374: a link the step left at done.json is replaced, never written through", { timeout: 30_000 }, async () => {
  const { DRIVER } = await import("../src/run-container.ts");
  const start = DRIVER.indexOf('const DONE_FILE = "/opt/runner/job/done.json";');
  const end = DRIVER.indexOf("\n};\n", start);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-finish-link-"));
  try {
    const doneFile = path.join(dir, "done.json");
    const victim = path.join(dir, "victim.txt");
    fs.writeFileSync(victim, "keep me");
    fs.symlinkSync(victim, doneFile);
    const file = path.join(dir, "finish.mjs");
    fs.writeFileSync(file, `import fs from "node:fs";\n${DRIVER.slice(start, end + 3).replace("/opt/runner/job/done.json", doneFile)}\nfinishWith({ e: "done", status: "completed", result: "ok" });\n`);
    const r = spawnSh(process.execPath, [file], { encoding: "utf8", timeout: 20_000 });
    assert.equal(r.status, 0);
    assert.equal(fs.readFileSync(victim, "utf8"), "keep me", "the link's target is untouched");
    assert.ok(fs.lstatSync(doneFile).isFile(), "done.json is now a file of its own");
    assert.equal(JSON.parse(fs.readFileSync(doneFile, "utf8")).result, "ok");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildFailureSummary names a full Docker disk first, with apt's own E: line", () => {
  const log = [
    "Need to get 51.2 MB of archives.",
    "E: You don't have enough free space in /var/cache/apt/archives/.",
    "The command '/bin/sh -c apt-get update && apt-get install -y xvfb' returned a non-zero code: 100",
  ].join("\n");
  const lines = buildFailureSummary(log).split("\n");
  assert.match(lines[0], /the Docker disk is full/);
  assert.ok(lines.some((l) => /E: You don't have enough free space/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /returned a non-zero code: 100/.test(l)));
  assert.doesNotMatch(buildFailureSummary(log), /no engine or ERROR line/);
});

// FOL-129: the account's snapshot key reaches root's start-up in the job
// folder, which is handed to the agent user right after. It must be gone from
// there, and from every environment, before the drop.
test("rootStartSh moves the snapshot key where only root reads it, keeps it out of every environment, and stops if it cannot", async () => {
  const { rootStartSh, aptSnapshotKey } = await import("../src/run-container.ts");
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rss-")));
  const job = path.join(dir, "job");
  fs.mkdirSync(job);
  fs.writeFileSync(path.join(job, "input.json"), JSON.stringify({ runtime: null }));
  const key = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(path.join(job, "snapshot.key"), key, { mode: 0o600 });
  // The real start-up, with its job folder moved here and what follows it
  // (the drop) standing in as a dump of the environment.
  const sh = rootStartSh(path.join(dir, "cache")).replaceAll("/opt/runner/job", job) + `\nenv > ${dir}/env-after\necho "$FOLDRUN_SNAP_KEY_FILE" > ${dir}/path-after`;
  const r = spawnSh("sh", ["-c", sh], { env: { PATH: process.env.PATH!, MY_SECRET: "s" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(job, "snapshot.key")), false, "gone from the job folder");
  const after = fs.readFileSync(path.join(dir, "env-after"), "utf8");
  assert.ok(!after.includes(key), "the key is in no environment");
  assert.doesNotMatch(after, /FOLDRUN_SNAP_KEY_FILE/, "nor its path, after root's part");
  assert.equal(fs.readFileSync(path.join(dir, "path-after"), "utf8").trim(), "", "nor a shell variable the drop could see");
  assert.match(after, /^MY_SECRET=s$/m, "the step's own environment is still there for the drop");
  assert.match(after, /^FOLDRUN_INSTALL_SOCKET=/m);
  // Where it went: a directory only its owner can enter.
  const kept = fs.readdirSync("/tmp").filter((d) => d.startsWith(".foldrun-key.")).map((d) => path.join("/tmp", d)).filter((d) => fs.existsSync(path.join(d, "key")) && fs.readFileSync(path.join(d, "key"), "utf8") === key);
  assert.equal(kept.length, 1);
  assert.equal(fs.statSync(kept[0]).mode & 0o077, 0, "0700");
  fs.rmSync(kept[0], { recursive: true, force: true });

  // A key the start-up cannot delete stops the step before the drop.
  if (process.getuid?.() !== 0) {
    fs.writeFileSync(path.join(job, "snapshot.key"), key, { mode: 0o600 });
    fs.chmodSync(job, 0o555);
    fs.rmSync(path.join(dir, "env-after"));
    try {
      const stuck = spawnSh("sh", ["-c", sh], { env: { PATH: process.env.PATH! }, encoding: "utf8" });
      assert.equal(stuck.status, 1);
      assert.match(stuck.stderr, /snapshot key could not be removed/);
      assert.equal(fs.existsSync(path.join(dir, "env-after")), false, "the drop never ran");
    } finally {
      fs.chmodSync(job, 0o755);
      for (const d of fs.readdirSync("/tmp").filter((x) => x.startsWith(".foldrun-key."))) {
        const p = path.join("/tmp", d, "key");
        if (fs.existsSync(p) && fs.readFileSync(p, "utf8") === key) fs.rmSync(path.join("/tmp", d), { recursive: true, force: true });
      }
    }
  }
  // Per account, and only with a tenant.
  assert.equal(aptSnapshotKey(undefined), null);
  const a = aptSnapshotKey("acme"), b = aptSnapshotKey("other");
  assert.match(a!, /^[0-9a-f]{64}$/);
  assert.notEqual(a, b);
  assert.equal(aptSnapshotKey("acme"), a);
});

test("the docker entry hands the cache to the agent, runs root's start-up, then drops", async () => {
  const { rootStartSh } = await import("../src/run-container.ts");
  // FOL-130: the proxy's lines (root-env.sh) are read first, then the reset —
  // before anything is executed; the step's env.sh is not read by root at all.
  assert.match(
    rootStartSh(),
    /^FOLDRUN_INSTALL_SOCKET=\/opt\/runner\/job\/install\.sock; export FOLDRUN_INSTALL_SOCKET\n\(\nif \[ -f \/opt\/runner\/job\/root-env\.sh \] && \[ ! -L \/opt\/runner\/job\/root-env\.sh \]; then \. \/opt\/runner\/job\/root-env\.sh; fi\nPATH=/,
    "the proxy's lines, then the reset, as the subshell's first lines",
  );
  assert.ok(!rootStartSh().includes("/opt/runner/job/env.sh"));
  const s = rootStartSh();
  const reset = s.indexOf("export -p"), key = s.indexOf("snapshot.key"), apt = s.indexOf("apt-get"), helper = s.indexOf("install-helper.js"), close = s.lastIndexOf("\n)\n");
  assert.ok(reset > 0 && key > reset && apt > key && helper > apt && close > helper, "reset, key, apt, helper — all inside the subshell");
  assert.match(s.slice(helper - 200, helper), /FOLDRUN_SNAP_KEY_FILE="\$FOLDRUN_SNAP_KEY_FILE" node /, "the helper gets the key's path, nothing else");
});

test("the runner image packs the installed core without running its scripts — a failing prepare neither stops it nor deletes dist/", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-pack-"));
  const pkg = path.join(dir, "core");
  fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "dist", "index.js"), "export {};\n");
  // An installed core's prepare: clear dist/, then a build that cannot run here.
  fs.mkdirSync(path.join(pkg, "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "node_modules", "x", "index.js"), "");
  fs.mkdirSync(path.join(pkg, "tests"));
  fs.writeFileSync(path.join(pkg, "tests", "t.ts"), "");
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "fake-core", version: "1.0.0", files: ["dist"], scripts: { prepare: "node -e \"require('fs').rmSync('dist',{recursive:true,force:true})\" && exit 1" } }));
  const dest = path.join(dir, "out", "foldrun-core.tgz");
  fs.mkdirSync(path.dirname(dest));
  try {
    packInstalledCore(pkg, dest);
    assert.ok(fs.statSync(dest).size > 0, "the tarball is there");
    assert.ok(fs.existsSync(path.join(pkg, "dist", "index.js")), "the install keeps its dist/");
    const list = spawnSh("tar", ["tzf", dest], { encoding: "utf8" }).stdout;
    assert.match(list, /package\/dist\/index\.js/, "the built files are what is packed");
    assert.match(list, /package\/package\.json/);
    assert.doesNotMatch(list, /node_modules|tests\//, "only the `files` list goes in, never node_modules");
    const manifest = JSON.parse(spawnSh("tar", ["xzOf", dest, "package/package.json"], { encoding: "utf8" }).stdout);
    assert.equal(manifest.scripts, undefined, "no scripts in the packed manifest");
    assert.ok(!fs.existsSync(`${dest}.part`), "no half-written file is left");
    // FOL-762: the platform images carry no npm, so packing must not call it.
    const noNpm = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-nonpm-"));
    const saved = process.env.PATH;
    try {
      for (const bin of ["tar", "gzip"]) {
        const real = spawnSh("sh", ["-c", `command -v ${bin}`], { encoding: "utf8" }).stdout.trim();
        if (real) fs.symlinkSync(real, path.join(noNpm, bin));
      }
      process.env.PATH = noNpm;
      const again = path.join(path.dirname(dest), "again.tgz");
      packInstalledCore(pkg, again);
      assert.ok(fs.statSync(again).size > 0, "packs with no npm on PATH");
    } finally {
      process.env.PATH = saved;
      fs.rmSync(noNpm, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the docker entry gives the job folder to root before root reads root-env.sh (docker cp keeps a laptop's uid)", () => {
  const own = ENTRY.indexOf("chown -R 0:0 /opt/runner/job");
  assert.ok(own > 0, "the job folder is root's first");
  assert.ok(own < ENTRY.indexOf("/opt/runner/job/root-env.sh"), "before root-env.sh is read");
  assert.ok(own < ENTRY.indexOf("chown -R agent:agent /workspace /library /opt/runner/job"), "and the agent still gets it afterwards");
});

test("the runner OS installs npm 11 over the node image's npm 10 (cross-spawn, 1 Dec 2026)", () => {
  assert.match(RUNNER_NPM, /^11\.\d+\.\d+$/);
  assert.match(RUNNER_OS_DOCKERFILE, new RegExp(`^RUN npm install -g "npm@${RUNNER_NPM.replace(/\./g, "\\.")}"`, "m"));
  // Before Playwright's `npm install -g`, so every later npm call is the new one.
  assert.ok(RUNNER_OS_DOCKERFILE.indexOf(`npm@${RUNNER_NPM}`) < RUNNER_OS_DOCKERFILE.indexOf("npm install -g playwright"));
});

test("the browsers stage is one layer per engine, and no step touches a whole /opt/browser again (FOL-405 follow-up)", () => {
  const browsers = RUNNER_OS_DOCKERFILE.slice(RUNNER_OS_DOCKERFILE.indexOf("AS browsers"));
  const installs = [...browsers.matchAll(/^RUN (?:[^\n]*\\\n)*[^\n]*/gm)].map((m) => m[0]).filter((r) => /playwright install/.test(r));
  // chromium, firefox, webkit, chrome, chrome-beta: each in a RUN of its own.
  assert.equal(installs.length, 5, installs.map((r) => r.slice(0, 80)).join("\n"));
  const engines = installs.map((r) => (r.match(/playwright install --with-deps (\S+)/) ?? [])[1]);
  assert.deepEqual(engines, ["chromium", "firefox", "webkit", "chrome", "chrome-beta"]);
  for (const r of installs) {
    assert.equal((r.match(/playwright install/g) ?? []).length, 1, "one engine per layer");
    assert.match(r, /\/var\/lib\/apt\/lists/, "apt's lists are dropped in the same layer");
  }
  // A recursive chmod of the whole folder copies every earlier engine into its own layer.
  assert.doesNotMatch(browsers, /chmod -R a\+rX \/opt\/browser(\s|$)/, "only what the install just added is made readable");
  assert.match(browsers, /find \/opt\/browser -mindepth 1 -maxdepth 1 -newer \/tmp\/\.engine-stamp -exec chmod -R a\+rX/);
});

test("the runner's own package.json sets dependency floors before core is installed (FOL-670)", () => {
  // The runner is cached by a tag over this text, so a security fix in one of
  // core's dependencies only gets in through a floor here (npm honours
  // root-level overrides; a dependency's own are ignored).
  const df = runnerDockerfile();
  const set = df.indexOf("npm pkg set --json 'overrides=");
  assert.ok(set > 0, "overrides are written into /opt/runner/package.json");
  assert.ok(set < df.indexOf("npm install ./foldrun-core.tgz"), "before core is installed");
  const json = df.slice(set).match(/overrides=(\{[^']*\})'/)?.[1];
  assert.equal(JSON.parse(json ?? "null")["cross-spawn"], "^7.1.0");
});

test("FOL-717: the driver numbers every event and its done line, marks not; the number is transport, never on what is handed on", async () => {
  const { DRIVER, parseDriverLine, parseDriverRecord, driverSeqOf } = await import("../src/run-container.ts");
  // One counter for both writers; e stays first (a cut done line is known by its {"e":"done" start).
  assert.match(DRIVER, /let seq = 0;/);
  assert.match(DRIVER, /JSON\.stringify\(\{ e: "event", type, text, \.\.\.extra, n: \+\+seq \}\)/);
  assert.match(DRIVER, /const line = JSON\.stringify\(\{ \.\.\.outcome, n: \+\+seq \}\);/);
  assert.doesNotMatch(DRIVER, /e: "mark"[^\n]*n: \+\+seq/);
  const ev = JSON.stringify({ e: "event", type: "info", text: "hi", exitCode: 0, n: 7 });
  assert.equal(parseDriverRecord(ev)?.n, 7);
  assert.equal((parseDriverLine(ev) as { n?: number }).n, undefined);
  const done = JSON.stringify({ e: "done", status: "completed", result: "ok", costUsd: 1, n: 8 });
  assert.equal(parseDriverRecord(done)?.n, 8);
  assert.equal((parseDriverLine(done) as { n?: number }).n, undefined);
  // A driver from before the numbers, and a number that is not one, both read as no number.
  assert.equal(parseDriverRecord(JSON.stringify({ e: "event", type: "info", text: "old" }))?.n, undefined);
  for (const bad of [0, -1, 1.5, "3", Number.MAX_SAFE_INTEGER + 1, null]) assert.equal(driverSeqOf(bad), undefined, String(bad));
});
