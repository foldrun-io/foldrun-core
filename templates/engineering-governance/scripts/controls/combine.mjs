// Joins the controls' outcomes with the reviewer's verdict.
//   node combine.mjs <review-root>
//
// The reviewer's reply is the newest part of $FOLDRUN_PREVIOUS_FILE (earlier
// steps come first, oldest first). Its verdict is its LAST non-empty line:
// "PASS" or "OWNER-REVIEW: <why>". Anything else, an earlier PASS followed by
// more text included, counts as no verdict, and no verdict asks the owner.
// The reviewer may add a question; it can never take away one a control asked.
//
// Writes this run's report.md and decision.json in its own folder and, when
// the owner is asked, a copy at <review-root>/report.md: the path the gate's preview:
// names (a preview cannot name a run's folder). record.mjs refuses an
// approval when that copy is no longer this run's report.
// Prints PASS or OWNER-REVIEW lines: the flow's gate reads them.
import fs from "node:fs";
import path from "node:path";
import { END_OF_CONTROLS, runDir, sha256 } from "./lib.mjs";

const root = process.argv[2];
if (!root) {
  console.error("usage: node combine.mjs <review-root>");
  process.exit(2);
}
const dir = runDir(root);
const controls = JSON.parse(fs.readFileSync(path.join(dir, "controls.json"), "utf8"));

const previous = process.env.FOLDRUN_PREVIOUS_FILE && fs.existsSync(process.env.FOLDRUN_PREVIOUS_FILE)
  ? fs.readFileSync(process.env.FOLDRUN_PREVIOUS_FILE, "utf8")
  : "";
// The reply starts after the controls' last line, when it is still there (a
// long reply can push the oldest step out of what this step is handed).
const lines = previous.split(/\r?\n/);
const end = lines.map((l) => l.trim()).lastIndexOf(END_OF_CONTROLS);
const reply = lines.slice(end + 1).join("\n").trim();
const last = reply.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? "";
const said = last === "PASS" || last.startsWith("OWNER-REVIEW:") ? last : null;

const questions = [];
for (const r of controls.results.filter((x) => x.outcome === "owner")) {
  for (const why of r.reasons) questions.push(`${r.id}: ${why}`);
}
if (!said) questions.push("reviewer: its reply did not end with PASS or OWNER-REVIEW, so the owner decides");
else if (said.startsWith("OWNER-REVIEW:")) questions.push(`reviewer: ${said.slice(13).trim()}`);

const outcome = questions.length ? "owner-review" : "pass";

const report = [
  `# Review, run ${process.env.FOLDRUN_RUN_ID ?? "local"}`,
  "",
  `**Outcome: ${outcome === "pass" ? "pass" : "the owner decides"}**`,
  "",
  ...(questions.length ? ["## Questions for the owner", "", ...questions.map((q) => `- ${q}`), ""] : []),
  "## Controls",
  "",
  ...controls.results.map((r) => `- ${r.id}: ${r.outcome}${r.reasons.length ? ` — ${r.reasons.join("; ")}` : ""}`),
  "",
  "## Reviewer",
  "",
  reply || "_(no reply)_",
  "",
].join("\n");
fs.writeFileSync(path.join(dir, "report.md"), report);
// The shared copy is the gate's preview: only a run that opens the gate
// writes it, so a review that passes never displaces one waiting for a yes.
if (outcome !== "pass") fs.writeFileSync(path.join(root, "report.md"), report);
fs.writeFileSync(
  path.join(dir, "decision.json"),
  JSON.stringify({ outcome, questions, report: sha256(path.join(dir, "report.md")) }, null, 2) + "\n",
);

if (outcome === "pass") console.log("PASS");
else for (const q of questions) console.log(`OWNER-REVIEW: ${q}`);
