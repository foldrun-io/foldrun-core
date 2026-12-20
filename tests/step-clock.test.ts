// The in-process step ends at its timeout and on a stop — on a clock, not
// only when a message happens to arrive.
//
// The deadline used to be checked at the top of the message loop, so a step
// waiting on one long tool call (a crawl, a build) sailed past `timeout:`
// with nothing to check it against; and a stop was read between groups and
// between attempts, never mid-step. Both now interrupt the model loop.
//
//   node --test tests/step-clock.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeStep, type ExecOptions, type QueryFn } from "../src/step-exec.ts";
import { PersonWaits } from "../src/operator.ts";
import { buildScriptTools } from "../src/script-tools.ts";

/** A model loop that emits one text turn and then hangs — a tool call that
 *  never returns — until it is interrupted or aborted. */
function hangingQuery(): { query: QueryFn; interrupted: () => number; aborted: () => boolean } {
  let interrupts = 0;
  let abortedFlag = false;
  const query: QueryFn = ({ options }) => {
    const ac = options.abortController as AbortController;
    let release: (() => void) | null = null;
    const stream = (async function* () {
      yield { type: "assistant", message: { usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "text", text: "Starting the crawl." }] } };
      await new Promise<void>((resolve) => {
        release = resolve;
        ac.signal.addEventListener("abort", () => {
          abortedFlag = true;
          resolve();
        });
      });
      // An interrupted SDK stream ends with an error result, not a success.
      yield { type: "result", subtype: "error_during_execution" };
    })();
    return Object.assign(stream, {
      async interrupt() {
        interrupts += 1;
        release?.();
      },
    });
  };
  return { query, interrupted: () => interrupts, aborted: () => abortedFlag };
}

function opts(agentDir: string, extra: Partial<ExecOptions>, events: string[]): ExecOptions {
  return {
    agentDir,
    workspaceRoot: path.dirname(path.dirname(agentDir)),
    libraryRoot: path.join(agentDir, "..", "..", "library"),
    prompt: "work",
    model: "haiku",
    systemPrompt: "you work",
    allowed: [],
    mcpNames: [],
    mcpServers: {},
    env: {},
    emit: (type, text) => events.push(`${type}: ${text}`),
    ...extra,
  };
}

function withAgent(body: (agentDir: string) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-clock-"));
  const agentDir = path.join(root, "agents", "worker");
  fs.mkdirSync(agentDir, { recursive: true });
  return body(agentDir).finally(() => fs.rmSync(root, { recursive: true, force: true }));
}

test("web uses this attempt's work clock, excluding setup and waits for a person", t =>
  withAgent(async (agentDir) => {
    t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
    const waits = new PersonWaits();
    const built = buildScriptTools(agentDir, [{ name: "web", galleryWeb: true, run: "web.mjs", description: "", args: {} }], {});
    fs.writeFileSync(path.join(agentDir, "web.mjs"), "console.log(process.env.FOLDRUN_WEB_BUDGET_MS)");
    const { handler } = (built.server as unknown as { instance: { _registeredTools: { web: { handler: (a: object, e: object) => Promise<unknown> } } } }).instance._registeredTools.web;
    waits.start(); t.mock.timers.tick(60_000); waits.end();
    t.mock.timers.tick(30_000);
    let response;
    const query: QueryFn = () => Object.assign((async function* () {
      t.mock.timers.tick(1000);
      waits.start(); t.mock.timers.tick(5000); waits.end();
      response = await handler({ action: "browse" }, {});
      yield { type: "result", subtype: "success", total_cost_usd: 0 };
    })(), { interrupt: async () => {} });
    await executeStep(opts(agentDir, { timeoutSec: 10, personWaits: waits, setStepClock: built.setStepClock }, []), query);
    assert.match(JSON.stringify(response), /7200/); // 80% of the remaining nine seconds
  }));

test("a step hanging in a tool call is ended at its timeout, and says so", () =>
  withAgent(async (agentDir) => {
    const events: string[] = [];
    const fake = hangingQuery();
    const started = Date.now();
    const out = await executeStep(opts(agentDir, { timeoutSec: 1 }, events), fake.query);
    assert.equal(out.status, "failed");
    assert.ok(Date.now() - started < 5000, "ended on the clock, not at the grace period");
    assert.equal(fake.interrupted(), 1, "the loop was asked to stop");
    assert.ok(events.some((e) => /^error: timed out after 1s/.test(e)), `an event names the timeout: ${events.join(" | ")}`);
    assert.equal(out.result, "Starting the crawl.", "what it wrote before the cut is kept");
  }));

test("a stop written by a person lands mid-step", () =>
  withAgent(async (agentDir) => {
    const events: string[] = [];
    const fake = hangingQuery();
    let stop = false;
    setTimeout(() => (stop = true), 300);
    const started = Date.now();
    const out = await executeStep(opts(agentDir, { stopRequested: () => stop }, events), fake.query);
    assert.equal(out.status, "failed");
    assert.ok(Date.now() - started < 6000, `the stop was read on the poll, not at the next group (${Date.now() - started}ms)`);
    assert.equal(fake.interrupted(), 1);
    assert.ok(events.some((e) => e === "error: stopped by a person while the agent was working"), events.join(" | "));
  }));

test("a step that finishes on its own is untouched by either clock", () =>
  withAgent(async (agentDir) => {
    const events: string[] = [];
    const query: QueryFn = () => {
      const stream = (async function* () {
        yield { type: "assistant", message: { usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: "done" }] } };
        yield { type: "result", subtype: "success", total_cost_usd: 0.001, usage: { input_tokens: 1, output_tokens: 1 } };
      })();
      return Object.assign(stream, { interrupt: async () => assert.fail("nothing to interrupt") });
    };
    const out = await executeStep(opts(agentDir, { timeoutSec: 60, stopRequested: () => false }, events), query);
    assert.equal(out.status, "completed");
    assert.equal(out.conclusion, "done");
    assert.equal(out.costUsd, 0.001);
  }));

test("a step cut off by its timeout is charged for the turns it took, each counted once", () =>
  withAgent(async (agentDir) => {
    const events: string[] = [];
    // Two model turns, the first re-emitted as a second message with the
    // same id and usage (one per content block), then a hang until timeout.
    const query: QueryFn = ({ options }) => {
      const ac = options.abortController as AbortController;
      let release: (() => void) | null = null;
      const turn1 = { id: "msg_1", usage: { input_tokens: 1000, cache_read_input_tokens: 10_000, output_tokens: 200 } };
      const stream = (async function* () {
        yield { type: "assistant", message: { ...turn1, content: [{ type: "text", text: "Searching." }] } };
        yield { type: "assistant", message: { ...turn1, content: [{ type: "tool_use", id: "t1", name: "WebSearch", input: {} }] } };
        yield { type: "assistant", message: { id: "msg_2", usage: { input_tokens: 500, output_tokens: 100 }, content: [{ type: "text", text: "Still searching." }] } };
        await new Promise<void>((resolve) => {
          release = resolve;
          ac.signal.addEventListener("abort", () => resolve());
        });
      })();
      return Object.assign(stream, { async interrupt() { release?.(); } });
    };
    const price = { input: 2e-6, output: 10e-6 };
    const out = await executeStep(opts(agentDir, { timeoutSec: 1, price }, events), query);
    assert.equal(out.status, "failed");
    const expected =
      priceTurnFor({ input_tokens: 1000, cache_read_input_tokens: 10_000, output_tokens: 200 }, price) +
      priceTurnFor({ input_tokens: 500, output_tokens: 100 }, price);
    assert.ok(out.costUsd !== null && Math.abs(out.costUsd - expected) < 1e-12, `charged ${out.costUsd}, expected ${expected} — turn 1 once, not twice`);
    // All input, as before; the cache's part beside it, so the record can say what the cache served.
    assert.deepEqual(out.usage, { inputTokens: 1000 + 10_000 + 500, outputTokens: 300, cacheReadTokens: 10_000, cacheWriteTokens: 0 });
    assert.ok(events.some((e) => /cost from 2 model turns/.test(e)), events.join("\n"));
    assert.ok(events.some((e) => /timed out after 1s/.test(e)));
  }));

import { priceTurn as priceTurnFor } from "../src/step-exec.ts";

// ----------------------------------------------------------------- verify:

/** A model loop that answers at once. */
const doneQuery: QueryFn = () => {
  const stream = (async function* () {
    yield { type: "assistant", message: { usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: "done" }] } };
    yield { type: "result", subtype: "success", total_cost_usd: 0.001, usage: { input_tokens: 1, output_tokens: 1 } };
  })();
  return Object.assign(stream, { interrupt: async () => {} });
};

test("a verify: that hangs is ended by what is left of the step's timeout", () =>
  withAgent(async (agentDir) => {
    const events: string[] = [];
    const started = Date.now();
    const out = await executeStep(opts(agentDir, { timeoutSec: 1, verify: "sleep 30" }, events), doneQuery);
    assert.equal(out.status, "failed");
    assert.ok(Date.now() - started < 5000, `the check was cut on the clock (${Date.now() - started}ms)`);
    assert.ok(events.some((e) => /^error: verify `sleep 30` → timed out after 1s/.test(e)), events.join(" | "));
  }));

test("a stop lands in a verify: too", () =>
  withAgent(async (agentDir) => {
    const events: string[] = [];
    const started = Date.now();
    const out = await executeStep(opts(agentDir, { timeoutSec: 600, verify: "sleep 30", stopRequested: () => true }, events), doneQuery);
    assert.equal(out.status, "failed");
    assert.ok(Date.now() - started < 6000, `the stop was read on the poll (${Date.now() - started}ms)`);
    assert.ok(events.some((e) => e === "error: verify `sleep 30` → stopped by a person mid-check"), events.join(" | "));
  }));

test("verify: gets what is left of the timeout, with a floor the timeout still caps", () => {
  assert.equal(verifyBudgetMs(600, 100_000), 500_000);
  assert.equal(verifyBudgetMs(600, 590_000), 30_000, "nearly out: the floor");
  assert.equal(verifyBudgetMs(10, 9_000), 10_000, "the floor never exceeds the timeout itself");
  assert.equal(verifyBudgetMs(undefined, 0), null, "no timeout: no clock, as for the loop");
});

import { verifyBudgetMs } from "../src/step-exec.ts";
