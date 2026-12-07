// A migration that has shipped is never edited, renamed or deleted: a new
// migration changes what an old one did. Mandatory: a breach ends the review.
import { under, verdict } from "./lib.mjs";

export const id = "migrations-append-only";
export const policy = "knowledge/policies/migrations-append-only.md";

export function check(files, config) {
  const reasons = files
    // A copy (git diff -C) is a new file: the file it was copied from is untouched.
    .filter((f) => under(f, config.migrations) && f.status !== "added" && f.status !== "copied")
    .map((f) => `${f.path}: an existing migration is ${f.status === "modified" ? "edited" : f.status}; add a new migration instead`);
  return verdict(reasons, "fail");
}
