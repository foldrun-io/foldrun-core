// Records the owner's yes once the gate let the step run.
//   node record.mjs <review-root> approved
//
// The gate showed <review-root>/report.md. If that file is no longer this
// run's report (another review wrote it while this one waited), the yes was
// given to something else: refuse, and ask for a fresh review. This guards
// the common case; it cannot prove what the approver's screen showed.
import fs from "node:fs";
import path from "node:path";
import { runDir, sha256 } from "./lib.mjs";

const [root, answer] = process.argv.slice(2);
if (!root || answer !== "approved") {
  console.error("usage: node record.mjs <review-root> approved");
  process.exit(2);
}
const dir = runDir(root);
const file = path.join(dir, "decision.json");
const decision = JSON.parse(fs.readFileSync(file, "utf8"));
const shown = path.join(root, "report.md");
if (!fs.existsSync(shown) || sha256(shown) !== decision.report) {
  console.error("not recorded: the report shown for approval is no longer this run's (another review replaced it). Run this review again and approve that one.");
  process.exit(1);
}
decision.outcome = "approved-by-owner";
decision.answeredAt = new Date().toISOString();
fs.writeFileSync(file, JSON.stringify(decision, null, 2) + "\n");
console.log(`APPROVED: the owner approved the change (${decision.questions.length} question${decision.questions.length === 1 ? "" : "s"} answered)`);
