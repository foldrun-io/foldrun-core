// Runs every control on one candidate diff.
//   node run.mjs <review-root>
// The change is the .diff or .patch file the run was started with (a run
// input: held when the run is made, so a later upload cannot swap it). With
// none, it falls back to <review-root>/candidate.diff, which is read when
// this step starts and says so. Either way it is copied into this run's own
// folder (<review-root>/by-run/<run id>/) and every control runs on that copy.
// Writes controls.json there. Prints where the run's files are, one line per
// control, then "controls done". Exits 1 when a mandatory control failed (the
// review ends there), 0 otherwise. No line starts with a marker the flow
// routes on.
import fs from "node:fs";
import path from "node:path";
import { END_OF_CONTROLS, loadControls, parseDiff, readConfig, runDir } from "./lib.mjs";

const root = process.argv[2];
if (!root) {
  console.error("usage: node run.mjs <review-root>");
  process.exit(2);
}
/**
 * The run's held inputs are staged at ./inputs/ in the step's folder. A run
 * started with files reviews exactly its one file, whatever it is named; the
 * shared candidate.diff is read only when the run was given no file at all.
 * (Text written beside a media input, <file>.txt, is the platform's, not the
 * person's: a diff is not media, so none is written for it.)
 */
function heldInput() {
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const found = fs.existsSync("inputs") ? walk("inputs").sort() : [];
  if (found.length > 1) {
    console.error(`this run was given ${found.length} files (${found.join(", ")}); the review takes one: the change, as a git diff`);
    process.exit(1);
  }
  return found[0] ?? null;
}
const held = heldInput();
const source = held ?? path.join(root, "candidate.diff");
if (!fs.existsSync(source)) {
  console.error(`no change to review: start the run with the diff as its input (foldrun invoke review --file ./change.diff; dashboard Run with… → Files; inputs: on the API), or put it at ${source}`);
  process.exit(1);
}
const dir = runDir(root);
fs.mkdirSync(dir, { recursive: true });
const candidate = path.join(dir, "candidate.diff");
fs.copyFileSync(source, candidate);

const files = parseDiff(fs.readFileSync(candidate, "utf8"));
if (files.length === 0) {
  console.error(`no change to review: ${source} holds no file changes (it must be a git diff)`);
  process.exit(1);
}
const cut = files.filter((f) => !f.complete);
if (cut.length) {
  console.error(`not a complete patch: ${cut.map((f) => f.path).join(", ")} ${cut.length === 1 ? "has a hunk" : "have hunks"} missing lines the header promised. Make the diff again.`);
  process.exit(1);
}

const config = readConfig();
const results = [];
for (const c of await loadControls()) {
  const r = c.check(files, config);
  results.push({ id: c.id, policy: c.policy, outcome: r.outcome, reasons: r.reasons });
}
fs.writeFileSync(
  path.join(dir, "controls.json"),
  JSON.stringify({ candidate: "candidate.diff", files: files.map((f) => f.path), results }, null, 2) + "\n",
);

if (!held) console.log(`note: the change was read from ${path.basename(root)}/candidate.diff when the checker started, not held with the run; start it with --file ./change.diff to fix it`);
console.log(`the change: workspace/${path.relative(path.resolve(root, "..", ".."), candidate).replaceAll("\\", "/")}`);
console.log(`control results: workspace/${path.relative(path.resolve(root, "..", ".."), path.join(dir, "controls.json")).replaceAll("\\", "/")}`);
for (const r of results) {
  const word = { pass: "pass", owner: "needs the owner", fail: "FAILED" }[r.outcome];
  console.log(`control ${r.id}: ${word}${r.reasons.length ? ` (${r.policy})` : ""}`);
  for (const why of r.reasons) console.log(`  - ${why}`);
}
console.log(END_OF_CONTROLS);
const failed = results.filter((r) => r.outcome === "fail");
if (failed.length) {
  console.error(`review stopped: ${failed.map((r) => r.id).join(", ")} failed; see the lines above`);
  process.exit(1);
}
