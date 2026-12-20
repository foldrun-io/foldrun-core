import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { browserPressure, browseTrail, type BrowserEvent } from "../src/browser-events.ts";
import { cgroupMemory } from "../src/step-watchdog.ts";
import { parseDriverRecord } from "../src/run-container.ts";
import { buildScriptTools, parseScripts, runScript, webBudget } from "../src/script-tools.ts";
import { grantsBrowsing, resolveAgentCompute } from "../src/step-limits.ts";

test("browse raises only omitted memory, before ceilings and on retries", (t) => {
  const key = "FOLDRUN_RUNNER_MEMORY_BROWSE";
  const old = process.env[key];
  t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  delete process.env[key];
  const web = [{ name: "web" }];
  assert.equal(grantsBrowsing([], {}), false);
  assert.equal(grantsBrowsing(web, { FOLDRUN_WEB_ACTIONS: "search,fetch" }), false);
  assert.ok(grantsBrowsing(web, { FOLDRUN_WEB_ACTIONS: "fetch,browse" }));
  assert.ok(grantsBrowsing(web, {}));
  assert.equal(grantsBrowsing(web, { FOLDRUN_WEB_ACTIONS: "" }), false);
  const base = resolveAgentCompute("small", {}, []);
  assert.deepEqual(resolveAgentCompute("small", {}, [], true), { ...base, memory: "2Gi" });
  for (const memGiB of [1, 4]) assert.equal(resolveAgentCompute("small", { memGiB }, [], true).memory, memGiB + "Gi");
  assert.equal(resolveAgentCompute("large", {}, [{ source: "pool", values: { memGiB: 1 } }], true).memory, "1Gi");
  process.env[key] = "3072Mi";
  assert.equal(resolveAgentCompute("large", {}, [], true).memory, "3Gi");
  assert.deepEqual(resolveAgentCompute("heavy", {}, [], true), resolveAgentCompute("heavy", {}, []));
});

test("fd 3 is incremental, one fatal event wins, no arbitrary strings or child OOM", () => {
  const events: BrowserEvent[] = [];
  const trail = browseTrail(e => events.push(e));
  trail.read(Buffer.from('{"phase":"act'));
  trail.read(Buffer.from('ions","url":"private"}\n{"phase":"actions","kind":"browser.crash"}\n'));
  trail.finish("browse.timeout");
  const record = (browser: unknown) => parseDriverRecord(JSON.stringify({ e: "event", type: "error", text: "", browser }));
  assert.equal(events.length, 5);
  assert.equal(events.at(-1)?.kind, "browser.crash");
  assert.ok(!JSON.stringify(events).includes("private"));
  assert.deepEqual(record({ ...events.at(-1), url: "private" }), { e: "event", type: "error", text: "", browser: events.at(-1) });
  for (const bad of [{ ...events.at(-1), phase: "private" }, { kind: "browser.oom" }]) assert.ok(!("browser" in record(bad)!));
});

test("a fatal record still wins after the phase cap, in the same chunk or the next", () => {
  for (const kind of ["browser.crash", "browse.timeout"]) {
    const events: BrowserEvent[] = [], failures: unknown[] = [];
    const trail = browseTrail(e => events.push(e), (...args) => failures.push(args));
    const noise = '{"phase":"launch"}\n{"phase":"attach"}\n'.repeat(40);
    const fatal = JSON.stringify({ phase: "actions", kind, acted: true }) + "\n";
    if (kind === "browser.crash") trail.read(Buffer.from(noise + fatal));
    else {
      trail.read(Buffer.from(noise));
      trail.read(Buffer.from(fatal));
    }
    trail.finish("browse.timeout");
    assert.deepEqual(failures, [[kind, "actions", true]]);
    assert.equal(events.at(-1)?.kind, kind);
    assert.equal(events.filter(e => e.kind === "browse.phase").length, 2 * (1 + 48 + 1));
  }
});

test("v1 and v2 raw pressure needs only usage and a finite limit", () => {
  for (const v2 of [true, false]) {
    const files: Record<string, string> = v2 ? {
      "/sys/fs/cgroup/cgroup.controllers": "memory", "/proc/self/cgroup": "0::/",
      "/sys/fs/cgroup/memory.max": "100", "/sys/fs/cgroup/memory.current": "91",
    } : {
      "/proc/self/cgroup": "1:memory:/", "/sys/fs/cgroup/memory/memory.limit_in_bytes": "100",
      "/sys/fs/cgroup/memory/memory.usage_in_bytes": "91",
    };
    const read = (p: string) => files[p] ?? null;
    assert.deepEqual(cgroupMemory(read, "raw"), { used: 91, limit: 100 });
    assert.equal(cgroupMemory(read), null);
    assert.equal(cgroupMemory(p => p.endsWith("current") || p.endsWith("usage_in_bytes") ? null : read(p), "raw"), null);
  }
});

test("memory crossings rearm after recovery and an unreadable sample is unknown", () => {
  const events: BrowserEvent[] = [];
  let used = 0;
  const sample = browserPressure(e => events.push(e), () => used < 0 ? null : { used, limit: 100 });
  for (used of [79, 80, 80, -1, 96, 89, 90]) sample();
  assert.deepEqual(events.map(e => e.kind === "browser.memory" && e.percent), [80, 90, 95, 90]);
});

test("the web watchdog survives a blocked child and gives waits the outer budget", async (t) => {
  assert.equal(webBudget({ action: "browse" }, Infinity).work, 300_000);
  assert.equal(webBudget({ action: "browse" }, 100_000).work, 80_000);
  for (const ms of [400, 1000, 10_000]) {
    const { work, hard } = webBudget({ action: "browse" }, ms);
    assert.ok(work < hard && hard <= ms * 0.9);
  }
  assert.equal(webBudget({ action: "browse", actions: '[{"wait":130000}]' }, Infinity).work, 570_000);
  assert.equal(webBudget({ action: "browse", actions: '[{"extract":"tr","fields":{"wait":"td.duration"}}]' }, Infinity).work, 300_000);
  assert.equal(webBudget({ action: "browse", actions: '[{"if":"#ok","then":[{"w\\u0061it":100}]}]' }, Infinity).work, 570_000);
  const dir = mkdtempSync(path.join(os.tmpdir(), "browse-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "hang.mjs"), 'process.on("SIGTERM", () => {}); for (;;) {}');
  const events: BrowserEvent[] = [];
  const result = await runScript(dir, { name: "web", galleryWeb: true, run: "hang.mjs", args: {}, description: "", timeout: 0.4 },
    { action: "browse" }, {}, "", {}, null, undefined, e => events.push(e));
  assert.equal(result.code, 1);
  assert.match(result.out, /timed out during setup/);
  assert.equal(events.filter(e => e.kind === "browse.timeout").length, 1);
});

test("a user web script and both kinds of site traversal keep the script clock", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "web-scope-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [spec] = parseScripts([{ name: "web", run: "run.mjs", args: { action: "which" }, timeout: 3 }]);
  assert.equal(parseScripts([{ ...spec, run: "workspace/tools/web/run.mjs" }])[0].galleryWeb, undefined);
  writeFileSync(path.join(dir, spec.run), 'console.log(process.env.FOLDRUN_WEB_BUDGET_MS, process.env.FOLDRUN_BROWSE_EVENTS)');
  const events: BrowserEvent[] = [];
  const run = (values: Record<string, string>, galleryWeb?: true) =>
    runScript(dir, { ...spec, galleryWeb }, values, {}, "", {}, null, undefined, e => events.push(e), 0);
  const unchanged = { code: 0, out: "undefined undefined\n" };
  assert.deepEqual(await run({ action: "browse" }), unchanged);
  for (const mode of ["map", "crawl"]) {
    assert.deepEqual(await run({ action: mode }, true), unchanged);
    assert.deepEqual(await run({ action: "browse", mode }, true), unchanged);
  }
  assert.deepEqual(events, []);
});

test("only a gallery web browse call reads the live control token, on stdin", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "web-token-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "run.mjs"), 'import fs from "node:fs"; console.log(process.env.FOLDRUN_LIVE_TOKEN ?? "", process.env.FOLDRUN_LIVE_TOKEN_STDIN ?? "", JSON.stringify(process.env.FOLDRUN_LIVE_TOKEN_STDIN ? fs.readFileSync(0, "utf8") : ""))');
  const spec = { name: "web", run: "run.mjs", args: {}, description: "", timeout: 10 };
  const run = (values: Record<string, string>, galleryWeb?: true) =>
    runScript(dir, { ...spec, galleryWeb }, values, {}, "", {}, null, undefined, () => {}, 60_000, "c".repeat(64));
  assert.deepEqual(await run({ action: "browse" }, true), { code: 0, out: ` 1 "${"c".repeat(64)}\\n"\n` });
  assert.deepEqual(await run({ action: "fetch" }, true), { code: 0, out: '  ""\n' });
  assert.deepEqual(await run({ action: "browse" }), { code: 0, out: '  ""\n' });
});

test("Docker dispatch ignores the web budget and does not pass event or budget variables", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "web-docker-"));
  const oldPath = process.env.PATH;
  t.after(() => { process.env.PATH = oldPath; rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(path.join(dir, "run.mjs"), "");
  writeFileSync(path.join(dir, "docker"), '#!/bin/sh\necho "$@" >&2\nexit 1\n', { mode: 0o755 });
  process.env.PATH = dir + path.delimiter + oldPath;
  const docker = { executor: "docker", image: "unused", mounts: {}, network: false } as const;
  const result = await runScript(dir, { name: "web", galleryWeb: true, run: "run.mjs", args: {}, description: "", timeout: 10 },
    { action: "browse" }, {}, "", {}, docker, undefined, () => assert.fail("unexpected event"), 0);
  assert.match(result.out, /container create failed: create .*unused/);
  assert.doesNotMatch(result.out, /FOLDRUN_WEB_BUDGET_MS|FOLDRUN_BROWSE_EVENTS/);
});

test("interactive web forwards Ctrl-C and a timeout stops descendants that ignore TERM", { skip: process.platform === "win32" }, async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "browse-tty-"));
  const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
  t.after(() => {
    if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
    else Reflect.deleteProperty(process.stdout, "isTTY");
    rmSync(dir, { recursive: true, force: true });
  });
  const run = (code: string) => runScript(dir, { name: "web", galleryWeb: true, run: "", code, args: {}, description: "", timeout: 1 },
    { action: "browse" }, {}, "", {}, null);
  const before = process.listenerCount("SIGINT");
  const host = t.mock.fn();
  process.once("SIGINT", host);
  t.after(() => { process.off("SIGINT", host); });
  const interrupted = await run('process.on("SIGINT", () => process.exit(130)); process.kill(process.ppid, "SIGINT"); setInterval(() => {}, 1000);');
  assert.equal(interrupted.code, 130);
  assert.equal(host.mock.callCount(), 1);
  const timed = await run(`
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 5000)"], { stdio: "ignore" });
    fs.writeFileSync("pid", String(child.pid));
  `);
  assert.match(timed.out, /timed out/);
  assert.equal(process.listenerCount("SIGINT"), before);
  const pid = Number(readFileSync(path.join(dir, "pid"), "utf8"));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("a fatal fd 3 event stops the script even if it ignores SIGTERM", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "browse-fatal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "fatal.mjs"), `
    import fs from "node:fs";
    fs.writeFileSync("pid", String(process.pid));
    process.on("SIGTERM", () => {});
    fs.writeSync(3, '{"phase":"actions","kind":"browser.crash","acted":true}\\n');
    setInterval(() => {}, 1000);
  `);
  const result = await runScript(dir, { name: "web", galleryWeb: true, run: "fatal.mjs", args: {}, description: "", timeout: 10 },
    { action: "browse" }, {}, "", {}, null);
  const pid = Number(readFileSync(path.join(dir, "pid"), "utf8"));
  assert.match(result.out, /browser crashed.*outcome_unknown/);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("only successful live transitions keep or release the memory sampler", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "browse-live-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const intervals = t.mock.method(globalThis, "setInterval");
  const clears = t.mock.method(globalThis, "clearInterval");
  const file = path.join(dir, "web.mjs");
  let fail = false;
  const built = buildScriptTools(dir, [{ name: "web", galleryWeb: true, run: "web.mjs", args: {}, description: "" }],
    {}, "", {}, null, undefined, () => {});
  built.setStepClock!(() => { if (fail) throw Error("setup"); return 10_000; });
  const { handler } = (built.server as unknown as { instance: { _registeredTools: { web: { handler: (a: object, e: object) => Promise<unknown> } } } }).instance._registeredTools.web;
  const call = (live: string) => handler({ action: "browse", live }, {});
  const active = () => intervals.mock.callCount() - clears.mock.callCount();
  await call("true"); // missing script
  assert.equal(active(), 0);
  fail = true;
  await assert.rejects(call("true"), /setup/);
  assert.equal(active(), 0);
  fail = false;
  writeFileSync(file, "");
  await call("true");
  assert.equal(active(), 1);
  writeFileSync(file, "process.exit(1)");
  await call("end");
  assert.equal(active(), 1);
  writeFileSync(file, "");
  await call("end");
  assert.equal(active(), 0);
  await call("true");
  assert.equal(active(), 1);
  built.dispose!();
  assert.equal(active(), 0);
});

test("browser.launch crosses fd 3 and the driver with only validated launch details", () => {
  const events: BrowserEvent[] = [];
  const trail = browseTrail(e => events.push(e));
  const launch = { kind: "browser.launch", engine: "chromium", requestedEngine: "chrome", version: "153.0.2.1", fallbackReason: "missing" };
  for (const e of [{ ...launch, url: "private" }, { ...launch, version: "private" }, { ...launch, fallbackReason: "private" }, { ...launch, engine: "chrome" }]) {
    trail.read(Buffer.from(JSON.stringify(e) + "\n"));
  }
  assert.deepEqual(events.slice(1), [launch]);
  const record = { e: "event", type: "info", text: "", browser: launch };
  assert.deepEqual(parseDriverRecord(JSON.stringify(record)), record);
});
