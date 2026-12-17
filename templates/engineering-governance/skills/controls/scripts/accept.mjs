// Accepts this run's drafted decision once the owner's gate let the step run.
//   node accept.mjs <decisions-root>
//
// The gate showed <decisions-root>/draft.md. If it is no longer this run's
// draft (another run wrote it while this one waited), the yes was given to
// something else: refuse. Otherwise write the decision to
// <decisions-root>/accepted/, status cleared, never over an earlier one.
// knowledge/ is read-only to agents, so a person moves it there (or into the
// repo's docs/decisions/) — the step says where.
import fs from "node:fs";
import path from "node:path";
import { runDir, sha256 } from "./lib.mjs";

const root = process.argv[2];
if (!root) {
  console.error("usage: node accept.mjs <decisions-root>");
  process.exit(2);
}
const draft = path.join(runDir(root), "draft.md");
const shown = path.join(root, "draft.md");
if (!fs.existsSync(draft)) {
  console.error("not accepted: this run has no draft");
  process.exit(1);
}
if (!fs.existsSync(shown) || sha256(shown) !== sha256(draft)) {
  console.error("not accepted: the draft shown for approval is no longer this run's (another run replaced it, or the draft changed after it was shown). Run decide again.");
  process.exit(1);
}

const text = fs.readFileSync(draft, "utf8");
const fm = /^---\n([\s\S]*?)\n---\n/.exec(text);
if (!fm) {
  console.error("not accepted: the draft has no frontmatter; it must follow knowledge/decisions/0000-template.md");
  process.exit(1);
}
const title = /^title:\s*["']?(.+?)["']?\s*$/m.exec(fm[1])?.[1];
if (!title) {
  console.error("not accepted: the draft has no title in its frontmatter");
  process.exit(1);
}
const today = new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, local
const head = fm[1]
  .split("\n")
  .filter((l) => !/^status:/.test(l) && !/^timestamp:/.test(l))
  .concat(`timestamp: ${today}`)
  .join("\n");
const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const out = path.join(root, "accepted", `${slug}.md`);
fs.mkdirSync(path.dirname(out), { recursive: true });
if (fs.existsSync(out)) {
  console.error(`not accepted: ${out} already exists, and an accepted decision is never overwritten. Give the draft a new number or title.`);
  process.exit(1);
}
fs.writeFileSync(out, `---\n${head}\n---\n${text.slice(fm[0].length)}`);
console.log(`ACCEPTED: ${title}`);
console.log(`Saved to ${out}. Copy it into knowledge/decisions/ (or your repo's docs/decisions/); agents cannot write knowledge/.`);
