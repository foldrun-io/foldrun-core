// A start's request id (FOL-482): the id a client chose before sending a
// start, written with the run from its first write, carried by the run's
// summary (the index a lookup reads), and matched exactly by the runs filter.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFlowRun } from "../src/runner.ts";
import { listRunSummaries, readRun, summarizeRun, writeRun, type FlowStep } from "../src/store.ts";
import { parseRunFilter, matchesRunFilter } from "../src/runs-filter.ts";

const step: FlowStep = { agent: "coder", instruction: "do it", group: 1, optional: false };

test("createFlowRun writes the request id on the record, and the summary and listing carry it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fol482-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    fs.mkdirSync(path.join(root, "acme", "workspaces", "desk"), { recursive: true });
    const run = createFlowRun("acme", "desk", [step], "f", "queued", [], null, {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "req-0123456789abcdef");
    assert.equal(run.request, "req-0123456789abcdef");
    writeRun("acme", "desk", run);
    assert.equal(readRun("acme", "desk", run.id)?.request, "req-0123456789abcdef");
    assert.equal(summarizeRun(run).request, "req-0123456789abcdef");
    const listed = listRunSummaries("acme", "desk").find((r) => r.id === run.id);
    assert.equal(listed?.request, "req-0123456789abcdef");
    // No request: nothing written, so older records and other starts are unchanged.
    const plain = createFlowRun("acme", "desk", [step], "f", "queued");
    assert.equal("request" in plain, false);
    assert.equal("request" in summarizeRun(plain), false);
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("runs filter: request matches exactly, never by prefix", () => {
  const { filter, problems } = parseRunFilter(new URLSearchParams("request=req-1"));
  assert.deepEqual(problems, []);
  const run = { id: "r", flow: "f", status: "completed" as const, startedAt: "2026-11-29T00:00:00.000Z", finishedAt: null, request: "req-1", steps: [] };
  assert.equal(matchesRunFilter(run, filter), true);
  assert.equal(matchesRunFilter({ ...run, request: "req-11" }, filter), false);
  assert.equal(matchesRunFilter({ ...run, request: undefined }, filter), false);
});
