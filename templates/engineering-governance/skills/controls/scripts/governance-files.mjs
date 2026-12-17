// A change to the repo's own rules (instructions, decision records, CI,
// code owners) goes to an approver. Otherwise a change could relax the rule
// it is judged by and pass in the same step.
import { matches, under, verdict } from "./lib.mjs";

export const id = "governance-files";
export const policy = "knowledge/policies/governance-changes.md";

export function check(files, config) {
  const reasons = files
    // A copy adds only its new path: the file it was copied from is untouched.
    .filter((f) => (f.status === "copied" ? config.governance.some((p) => matches(f.newPath, p)) : under(f, config.governance)))
    .map((f) => `${f.path}: a rule file is ${f.status === "modified" ? "changed" : f.status}`);
  return verdict(reasons, "owner");
}
