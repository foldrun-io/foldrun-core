// Replays every control against its fixtures, and checks that every rule's
// "## Controls" links point at a file that exists.
//   node test.mjs
//
// A fixture is fixtures/<control-id>.<pass|owner|fail>.<case>.diff: that one
// control, given that diff, must give that outcome. Each control needs at
// least one fixture it lets through and one it stops, so a control that
// stopped stopping anything is caught as surely as one that was deleted.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { HERE, loadControls, parseDiff, readConfig } from "./lib.mjs";

const config = readConfig();
const controls = await loadControls();
const byId = new Map(controls.map((c) => [c.id, c]));
const problems = [];
let ran = 0;

const fixtures = fs.readdirSync(path.join(HERE, "fixtures")).filter((n) => n.endsWith(".diff")).sort();
const seen = new Map(controls.map((c) => [c.id, new Set()]));
for (const name of fixtures) {
  const m = /^([a-z0-9-]+)\.(pass|owner|fail)\.[a-z0-9-]+\.diff$/.exec(name);
  if (!m) { problems.push(`fixtures/${name}: name it <control-id>.<pass|owner|fail>.<case>.diff`); continue; }
  const [, id, expected] = m;
  const control = byId.get(id);
  if (!control) { problems.push(`fixtures/${name}: no control ${id} (deleted or renamed?)`); continue; }
  // A fixture must be a patch git would accept, or a parser that reads hunks
  // properly could disagree with what the fixture claims. Skipped without git.
  const git = spawnSync("git", ["apply", "--numstat", path.join(HERE, "fixtures", name)], { encoding: "utf8" });
  if (!git.error && git.status !== 0) problems.push(`fixtures/${name}: not a valid patch (${git.stderr.trim().split("\n")[0]})`);
  const got = control.check(parseDiff(fs.readFileSync(path.join(HERE, "fixtures", name), "utf8")), config);
  ran++;
  seen.get(id).add(expected === "pass" ? "pass" : "stop");
  if (got.outcome !== expected) problems.push(`fixtures/${name}: expected ${expected}, got ${got.outcome}${got.reasons.length ? ` (${got.reasons.join("; ")})` : ""}`);
}
for (const [id, kinds] of seen) {
  if (!kinds.has("pass")) problems.push(`${id}: no fixture it lets through`);
  if (!kinds.has("stop")) problems.push(`${id}: no fixture it stops`);
}

// The parser tells a cut-off patch from a small change: a hunk that promises
// more lines than it holds is incomplete, and run.mjs refuses it.
{
  const cutOff = "diff --git a/src/api/routes.ts b/src/api/routes.ts\n--- a/src/api/routes.ts\n+++ b/src/api/routes.ts\n@@ -1 +1 @@\n";
  const [f] = parseDiff(cutOff);
  if (!f || f.complete !== false) problems.push("parser: a hunk with none of its promised lines reads as complete");
  const whole = fs.readFileSync(path.join(HERE, "fixtures", fixtures[0]), "utf8");
  if (parseDiff(whole).some((x) => !x.complete)) problems.push(`parser: fixtures/${fixtures[0]}, a real git patch, reads as incomplete`);
}

// Every rule names its controls; every named control must exist.
const project = path.resolve(HERE, "..", "..", "..");
const knowledge = path.join(project, "knowledge");
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
for (const doc of fs.existsSync(knowledge) ? walk(knowledge).filter((p) => p.endsWith(".md")) : []) {
  const text = fs.readFileSync(doc, "utf8");
  if (/^status:\s*deprecated\s*$/m.test(text)) continue;
  const section = /^## Controls\s*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text);
  if (!section) continue;
  for (const [, target] of section[1].matchAll(/\]\(([^)\s#]+)\)/g)) {
    if (/^[a-z]+:/i.test(target)) continue;
    if (!fs.existsSync(path.resolve(path.dirname(doc), target))) problems.push(`${path.relative(project, doc)}: its control ${target} does not exist`);
  }
}
for (const c of controls) {
  if (c.policy && !fs.existsSync(path.join(project, c.policy))) problems.push(`${c.file}: its rule ${c.policy} does not exist`);
}

if (problems.length) {
  for (const p of problems) console.error(`not ok  ${p}`);
  console.error(`${problems.length} problem${problems.length === 1 ? "" : "s"}; ${ran} fixture${ran === 1 ? "" : "s"} replayed`);
  process.exit(1);
}
console.log(`ok  ${ran} fixtures replayed over ${controls.length} controls; every rule's controls exist`);
