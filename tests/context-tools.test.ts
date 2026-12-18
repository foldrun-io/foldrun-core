// tools: [search] and tools: [history] — ranked search over an agent's
// documents, and its workspace's past runs, both built from values.
//
//   node --test tests/context-tools.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { searchRoots, SearchIndex, digestRuns, buildSearchTools, buildHistoryTools, buildDeskTools } from "../src/context-tools.ts";
import type { RunRecord } from "../src/store.ts";

function bundle(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-search-"));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}

test("search ranks the file about the thing above the file that mentions it once, and skips OKF's generated files", () => {
  const dir = bundle({
    "index.md": "# Memory\n- rg-40 price\n- rain gauge",
    "log.md": "2026-01-01 Creation rg-40-price.md",
    "rg-40-price.md": "---\ntype: Fact\nname: RG-40 price\ndescription: what the RG-40 costs\n---\nThe RG-40 costs $34 including the bracket.",
    "farmers.md": "---\ntype: Fact\nname: audience\n---\nWe write for working farmers. The RG-40 is mentioned once here.",
    "nested/soil.md": "---\ntype: Fact\nname: soil\n---\nSoil moisture probes are a different product line.",
    "big.bin": "not text",
  });
  try {
    const hits = searchRoots([{ label: "memory/", dir }], "RG-40 price");
    assert.equal(hits[0].path, "memory/rg-40-price.md");
    assert.match(hits[0].snippet, /RG-40/);
    assert.ok(hits.some((h) => h.path === "memory/farmers.md"));
    assert.ok(!hits.some((h) => /index\.md|log\.md/.test(h.path)));
    assert.deepEqual(searchRoots([{ label: "memory/", dir }], "zzzz"), []);
    assert.deepEqual(searchRoots([{ label: "missing/", dir: path.join(dir, "nope") }], "soil"), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the index reads a file once, notices a change by mtime, and forgets a file that went", () => {
  const dir = bundle({
    "a.md": "---\nname: alpha\n---\nThe alpha note mentions rain gauges.",
    "b.md": "---\nname: beta\n---\nThe beta note is about soil.",
  });
  try {
    const index = new SearchIndex([{ label: "memory/", dir }]);
    index.refresh();
    assert.equal(index.lastRead, 2, "first refresh reads everything");
    assert.equal(index.size, 2);
    index.refresh();
    assert.equal(index.lastRead, 0, "nothing changed, nothing re-read");
    assert.equal(index.search("soil")[0]?.path, "memory/b.md");

    // A file written mid-step — the agent's own state — is found on the next
    // call, and it is the only file read.
    fs.writeFileSync(path.join(dir, "c.md"), "---\nname: gamma\n---\nGamma holds the moisture probe price.");
    index.refresh();
    assert.equal(index.lastRead, 1);
    assert.equal(index.search("moisture probe")[0]?.path, "memory/c.md");

    // An edit moves mtime; the old words stop matching and the new ones start.
    const later = new Date(Date.now() + 5_000);
    fs.writeFileSync(path.join(dir, "b.md"), "---\nname: beta\n---\nThe beta note is now about drainage.");
    fs.utimesSync(path.join(dir, "b.md"), later, later);
    index.refresh();
    assert.equal(index.lastRead, 1);
    assert.deepEqual(index.search("soil"), []);
    assert.equal(index.search("drainage")[0]?.path, "memory/b.md");

    // A deleted file is dropped from the postings, not left as a ghost hit.
    fs.rmSync(path.join(dir, "a.md"));
    index.refresh();
    assert.equal(index.size, 2);
    assert.deepEqual(index.search("rain gauges"), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the search server exists only when there are roots, and names its one tool", () => {
  assert.equal(buildSearchTools([]).server, null);
  const built = buildSearchTools([{ label: "x/", dir: os.tmpdir() }]);
  assert.ok(built.server);
  assert.deepEqual(built.toolNames, ["mcp__foldrun_search__search_files"]);
});

const run = (id: string, status: RunRecord["status"], startedAt: string, result: string | null, flow = "publish"): RunRecord => ({
  id,
  flow,
  status,
  startedAt,
  finishedAt: startedAt,
  summary: result?.split("\n")[0] ?? null,
  steps: [{ agent: "writer", instruction: "x", group: 1, optional: false, status: status === "completed" ? "completed" : "failed", events: [], result, costUsd: 0.5 }],
});

test("the history digest is newest-first, finished runs only, minus the run being driven, results trimmed", () => {
  const runs = [
    run("r1", "completed", "2026-09-01T00:00:00Z", "Monday's piece.\n" + "x".repeat(10_000)),
    run("r2", "failed", "2026-09-02T00:00:00Z", null),
    run("r3", "running", "2026-09-03T00:00:00Z", null),
    run("r4", "completed", "2026-09-04T00:00:00Z", "Thursday's piece."),
  ];
  const digest = digestRuns(runs, 30, "r4");
  assert.deepEqual(digest.map((d) => d.id), ["r2", "r1"]);
  assert.equal(digest[1].summary, "Monday's piece.");
  assert.ok(digest[1].steps[0].result!.length < 6_100);
  assert.equal(digest[0].costUsd, 0.5);
  const built = buildHistoryTools(digest);
  assert.deepEqual(built.toolNames, ["mcp__foldrun_history__recall_runs", "mcp__foldrun_history__read_run"]);
});

test("desks: the account's other workspaces, named per line, filterable, read in full", async () => {
  // What the runner assembles host-side for tools: [desks] — every other
  // workspace's recent runs, each stamped with where it ran.
  const digest = [
    ...digestRuns([run("h1", "completed", "2026-09-05T02:00:00Z", "GOOD — nothing broken this week.", "health")]).map((d) => ({ ...d, workspace: "health-desk" })),
    ...digestRuns([run("r1", "completed", "2026-09-05T01:00:00Z", "BAD — 3 targets fell out of the top 20.", "rankings")]).map((d) => ({ ...d, workspace: "rank-desk" })),
    ...digestRuns([run("r0", "failed", "2026-08-29T01:00:00Z", null, "rankings")]).map((d) => ({ ...d, workspace: "rank-desk" })),
  ];
  const built = buildDeskTools(digest);
  assert.deepEqual(built.toolNames, ["mcp__foldrun_desks__recall_desk_runs", "mcp__foldrun_desks__read_desk_run"]);
  assert.match(built.promptLines[0], /health-desk, rank-desk/);
  assert.ok(built.server, "a server exists when there is a digest");
});

test("desks: recall filters by project through its public MCP tool", async () => {
  const digest = [
    ...digestRuns([run("h1", "completed", "2026-09-05T02:00:00Z", "GOOD — nothing broken.", "health")]).map((d) => ({ ...d, workspace: "health-desk" })),
    ...digestRuns([run("r1", "completed", "2026-09-05T01:00:00Z", "BAD — 3 targets fell out.", "rankings")]).map((d) => ({ ...d, workspace: "rank-desk" })),
    ...digestRuns([run("r0", "failed", "2026-08-29T01:00:00Z", null, "rankings")]).map((d) => ({ ...d, workspace: "rank-desk" })),
  ];
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = buildDeskTools(digest).server!;
  const client = new Client({ name: "test", version: "1" });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  try {
    await server.instance.connect(serverSide);
    await client.connect(clientSide);
    const recall = (await client.listTools()).tools.find((tool) => tool.name === "recall_desk_runs");
    assert.ok(recall?.inputSchema.properties?.project);
    assert.ok(recall?.inputSchema.properties?.workspace);
    for (const selection of [{ project: "rank-desk" }, { workspace: "rank-desk" }, { project: "rank-desk", workspace: "health-desk" }]) {
      const result = await client.callTool({ name: "recall_desk_runs", arguments: { ...selection, since: "2026-09-01", limit: 1 } });
      const text = (result.content as { text: string }[])[0].text;
      assert.match(text, /rank-desk\s+r1.*BAD/);
      assert.doesNotMatch(text, /health-desk|r0/);
    }
  } finally {
    await client.close();
    await server.instance.close();
  }
});
