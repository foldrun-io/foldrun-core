// The decide flow's bookkeeping. Every draft lives in its run's own folder.
//   node draft.mjs start <decisions-root>   say where this run's draft goes, and the question
//   node draft.mjs show  <decisions-root>   copy the draft to <decisions-root>/draft.md for the gate's preview
import fs from "node:fs";
import path from "node:path";
import { runDir } from "./lib.mjs";

const [verb, root] = process.argv.slice(2);
if (!root || !["start", "show"].includes(verb)) {
  console.error("usage: node draft.mjs start|show <decisions-root>");
  process.exit(2);
}
const dir = runDir(root);
const draft = path.join(dir, "draft.md");
const asWorkspace = (p) => `workspace/${path.relative(path.resolve(root, "..", ".."), p).replaceAll("\\", "/")}`;

if (verb === "start") {
  fs.mkdirSync(dir, { recursive: true });
  // The run's task (the question) arrives in this file on the first step;
  // printing it hands it to the steps after.
  const taskFile = process.env.FOLDRUN_TASK_FILE;
  const task = taskFile && fs.existsSync(taskFile) ? fs.readFileSync(taskFile, "utf8").trim() : "";
  console.log(`draft: ${asWorkspace(draft)}`);
  console.log("");
  console.log(task || "(no question was given: say so in the draft and stop)");
} else {
  if (!fs.existsSync(draft) || fs.statSync(draft).size === 0) {
    console.error(`no draft at ${asWorkspace(draft)}: the architect did not write this run's draft`);
    process.exit(1);
  }
  fs.copyFileSync(draft, path.join(root, "draft.md"));
  console.log(`for approval: ${asWorkspace(path.join(root, "draft.md"))} (a copy of ${asWorkspace(draft)})`);
}
