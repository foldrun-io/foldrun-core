// The list of every door into agents and flows (src/door-capabilities.ts,
// FOL-684) stays true: one row per door × aspect, a supported cell names
// tests that exist under those names in the repos that hold them, a planned
// or not-applicable row names none, and the customer page generated from it
// (foldrun-docs/doors.md) is current. Rows proven in a sibling repo are
// checked where the siblings are checked out; core's own CI checks core's.
//
//   node --test tests/door-capabilities.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ASPECTS, DOORS, DOOR_CAPABILITIES } from "../src/door-capabilities.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const repoRoot = (repo: string) => (repo === "foldrun-core" ? path.resolve(import.meta.dirname, "..") : path.join(ROOT, repo));

test("one row per door and aspect, no more, each with a note", () => {
  const seen = new Set<string>();
  for (const c of DOOR_CAPABILITIES) {
    const id = `${c.door}.${c.aspect}`;
    assert.ok(DOORS.some((d) => d.id === c.door), `${id}: unknown door`);
    assert.ok(ASPECTS.includes(c.aspect), `${id}: unknown aspect`);
    assert.ok(!seen.has(id), `duplicate ${id}`);
    seen.add(id);
    assert.ok(c.note.trim(), id);
  }
  for (const d of DOORS) for (const a of ASPECTS) assert.ok(seen.has(`${d.id}.${a}`), `${d.id}.${a} has no row`);
});

test("a supported cell names at least one test, and every named test exists under that name", () => {
  let checked = 0;
  for (const c of DOOR_CAPABILITIES) {
    const id = `${c.door}.${c.aspect}`;
    if (c.flows === "supported" || c.agents === "supported") assert.ok(c.proof?.length, `${id} is supported but names no test`);
    for (const p of c.proof ?? []) {
      if (!fs.existsSync(repoRoot(p.repo))) continue; // a sibling not checked out here
      const file = path.join(repoRoot(p.repo), p.file);
      assert.ok(fs.existsSync(file), `${id}: ${p.repo}/${p.file} does not exist`);
      assert.ok(fs.readFileSync(file, "utf8").includes(p.test), `${id}: no test named "${p.test}" in ${p.repo}/${p.file}`);
      checked++;
    }
  }
  assert.ok(checked > 0);
});

test("a planned or not-applicable row names no test; an unsupported cell says why", () => {
  for (const c of DOOR_CAPABILITIES) {
    const id = `${c.door}.${c.aspect}`;
    const statuses = [c.flows, c.agents];
    if (statuses.every((s) => s === "planned" || s === "not-applicable")) assert.ok(!c.proof?.length, `${id} is not built but names tests`);
    if (statuses.includes("unsupported")) assert.ok(c.note.length > 20, `${id}: say why it is not supported`);
  }
});

test("/v1/messages is listed as a model door, never an agent door", () => {
  for (const c of DOOR_CAPABILITIES.filter((x) => x.door === "messages")) {
    assert.equal(c.flows, "not-applicable");
    assert.equal(c.agents, "not-applicable");
  }
});

test("the customer page foldrun-docs/doors.md is generated from this list and current", { skip: fs.existsSync(path.join(ROOT, "foldrun-docs")) ? false : "foldrun-docs is not checked out beside core" }, async () => {
  const { render } = await import("../scripts/doors-doc.mjs");
  const now = fs.readFileSync(path.join(ROOT, "foldrun-docs/doors.md"), "utf8");
  assert.equal(now, await render(), "stale — run node scripts/doors-doc.mjs in foldrun-core");
});
