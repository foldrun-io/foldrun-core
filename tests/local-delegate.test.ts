// Exercise the drive loop, the shared workspace and the delegate tool. Only the
// model step is replaced: the writer calls its real tool and reads its reply.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { workspaceDir } from "../src/store.ts";
import type { ExecOptions } from "../src/step-exec.ts";

export * from "../src/step-exec.ts";

const homes = new Map<string, string>();
const report = "agents/reader/outputs/report.md";

export async function executeStep(opts: ExecOptions) {
  assert.equal(opts.workspaceRoot, workspaceDir("acme", "desk"));
  assert.equal(opts.env.HOME, opts.env.TMPDIR);
  assert.ok(opts.env.HOME && !opts.env.HOME.startsWith(opts.workspaceRoot));
  homes.set(opts.agentDir, opts.env.HOME);
  fs.writeFileSync(path.join(opts.env.HOME, "cache"), "disposable");
  fs.writeFileSync(path.join(opts.agentDir, "leftover.bin"), "scratch bytes");
  if (path.basename(opts.agentDir) === "caller") {
    const server = opts.mcpServers.foldrun_a2a as unknown as {
      instance: { _registeredTools: { a2a_send: { handler: (args: object, extra: object) => Promise<unknown> } } };
    };
    await server.instance._registeredTools.a2a_send.handler({ remote: "checker", text: "check" }, {});
    throw new Error("model failed after sending");
  }
  const file = path.join(opts.workspaceRoot, report);
  let result: string;
  if (path.basename(opts.agentDir) === "reader") {
    fs.writeFileSync(file, "child report");
    result = "ready";
  } else {
    const server = opts.mcpServers.foldrun_delegate as unknown as {
      instance: { _registeredTools: { delegate_reader: { handler: (args: { job: string }, extra: object) => Promise<unknown> } } };
    };
    await server.instance._registeredTools.delegate_reader.handler({ job: "write a report" }, {});
    result = fs.readFileSync(file, "utf8");
  }
  return { status: "completed", result, conclusion: null, costUsd: 0, usage: null };
}

async function localRunner(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-local-delegate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  process.env.FOLDRUN_DATA = root;
  delete process.env.FOLDRUN_RUN_ISOLATION;
  const hook = registerHooks({ resolve(name, context, next) {
    if (context.parentURL?.endsWith("/src/runner.ts") && name === "./step-exec.ts") return { url: import.meta.url, shortCircuit: true };
    return next(name, context);
  } });
  t.after(() => hook.deregister());
  return import("../src/runner.ts");
}

test("a local parent reads its child’s output directly and each disposable home is cleaned up", async t => {
  const { createFlowRun, driveRun } = await localRunner(t);
  const { writeRun, readRun } = await import("../src/store.ts");
  const ws = workspaceDir("acme", "desk");
  for (const [name, extra] of [["writer", "subagents: [reader]"], ["reader", "sandbox: own"]]) {
    const dir = path.join(ws, "agents", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "agent.md"), `---\nname: ${name}\ndescription: Prepare a report.\ntools: [read]\n${extra}\n---\nWork.\n`);
  }
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  const run = createFlowRun("acme", "desk", [{ agent: "writer", instruction: "work", group: 1, optional: false }], "flow", "running");
  writeRun("acme", "desk", run);
  await driveRun("acme", "desk", run);
  const done = readRun("acme", "desk", run.id)!;
  assert.equal(done.status, "completed", done.steps.flatMap(s => s.events.map(e => e.text)).join("\n"));
  assert.equal(done.steps[0].result, "child report");
  for (const step of done.steps) {
    const dir = path.join(ws, "agents", step.agent);
    assert.equal(fs.readFileSync(path.join(dir, "leftover.bin"), "utf8"), "scratch bytes");
    assert.equal(fs.existsSync(homes.get(dir)!), false);
  }
  assert.notEqual(homes.get(path.join(ws, "agents/writer")), homes.get(path.join(ws, "agents/reader")));
});

test("a local A2A send retains its receipt and is sent once when execution throws", async t => {
  const { createFlowRun, driveRun } = await localRunner(t);
  const { writeRun } = await import("../src/store.ts");
  const ws = workspaceDir("acme", "desk");
  const dir = path.join(ws, "agents/caller");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "agent.md"), "---\nname: caller\ndescription: Call.\nremotes:\n  - name: checker\n    card: https://checker.example/card\n---\nWork.");
  const run = createFlowRun("acme", "desk", [{ agent: "caller", retry: 0, instruction: "work", group: 1, optional: false }], "flow", "running");
  writeRun("acme", "desk", run);
  let sends = 0;
  let receipt: string | undefined;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method !== "POST") return Response.json({ name: "checker", supportedInterfaces: [
      { url: "https://checker.example/rpc", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
    ] });
    sends++;
    receipt = fs.readFileSync(path.join(ws, "state/a2a/caller", run.id + "-0.json"), "utf8");
    return new Response("unavailable", { status: 503 });
  });
  await driveRun("acme", "desk", run);
  assert.match(receipt ?? "", /"unconfirmed"/);
  assert.equal(sends, 1);
  assert.equal(run.steps[0].status, "failed");
  assert.equal(fs.existsSync(homes.get(dir)!), false);
});
