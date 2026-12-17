// Shared by every control: read the settings, parse a unified diff, load the
// controls. No packages, so a control runs anywhere Node runs.
//
// A control is a file beside this one that exports:
//   id        the name fixtures and reports use
//   policy    the knowledge document it checks, relative to the project
//   check(files, config) -> { outcome: "pass" | "owner" | "fail", reasons: string[] }
// "owner" asks an approver; "fail" ends the review. The candidate diff is only
// ever data: no control runs code from it.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
const NOT_CONTROLS = new Set(["lib.mjs", "run.mjs", "combine.mjs", "record.mjs", "accept.mjs", "draft.mjs", "test.mjs"]);

/** run.mjs's last line; combine.mjs reads the reviewer's reply after it. */
export const END_OF_CONTROLS = "controls done";

/**
 * This run's own folder under a review or decisions root. Every file a run
 * makes lives there, so a run that waits at a gate cannot be overwritten by
 * the next one, and nothing an earlier run left can stand in for this one's.
 */
export function runDir(root) {
  const id = (process.env.FOLDRUN_RUN_ID ?? "local").replace(/[^A-Za-z0-9_-]/g, "_");
  // Not "runs": a path segment named runs is the platform's own and is
  // refused to every agent's file tools.
  return path.join(root, "by-run", id);
}

export function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export function readConfig() {
  return JSON.parse(fs.readFileSync(path.join(HERE, "config.json"), "utf8"));
}

/** Every control in this folder, sorted by file name. */
export async function loadControls() {
  const names = fs.readdirSync(HERE).filter((n) => n.endsWith(".mjs") && !NOT_CONTROLS.has(n)).sort();
  const out = [];
  for (const n of names) {
    const mod = await import(path.join(HERE, n));
    if (typeof mod.id !== "string" || typeof mod.check !== "function") throw new Error(`${n}: a control exports id and check()`);
    out.push({ file: n, id: mod.id, policy: mod.policy ?? null, check: mod.check });
  }
  return out;
}

/** Git's C-style quoting undone: "caf\\303\\251" is café again. */
function unquote(q) {
  const bytes = [];
  const body = q.slice(1, -1);
  const named = { n: 10, t: 9, r: 13, '"': 34, "\\": 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== "\\") { bytes.push(...Buffer.from(c, "utf8")); continue; }
    const oct = /^[0-7]{3}/.exec(body.slice(i + 1));
    if (oct) { bytes.push(parseInt(oct[0], 8)); i += 3; continue; }
    const n = named[body[i + 1]];
    if (n !== undefined) { bytes.push(n); i += 1; continue; }
    bytes.push(92);
  }
  return Buffer.from(bytes).toString("utf8");
}

/** A path as git prints it: maybe quoted (non-ASCII, spaces), maybe a/ or b/ prefixed. */
function gitPath(raw) {
  let p = raw.trim();
  if (p === "/dev/null") return null;
  if (p.startsWith('"') && p.endsWith('"')) p = unquote(p);
  return p.replace(/^[ab]\//, "");
}

/** The two paths of a `diff --git` line, quoted or not. */
function gitHeaderPaths(rest) {
  const quoted = /^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/.exec(rest);
  if (quoted) return [gitPath(quoted[1]), gitPath(quoted[2])];
  // Unquoted paths with spaces: split where " b/" starts the second one.
  const at = rest.indexOf(" b/");
  return at > 0 ? [gitPath(rest.slice(0, at)), gitPath(rest.slice(at + 1))] : [null, null];
}

/**
 * A unified diff (git diff) as one record per file. Header lines (---, +++,
 * mode, rename) are read only before a file's first hunk: inside a hunk, a
 * removed line that starts with "--" (an SQL comment) is a removed line.
 */
export function parseDiff(text) {
  const files = [];
  let cur = null;
  let inHunk = false;
  let left = { old: 0, new: 0 };
  // The text's final newline ends its last line; it does not start an empty
  // one (which, inside a hunk, would read as a blank context line).
  for (const line of text.replace(/\r?\n$/, "").split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const [oldPath, newPath] = gitHeaderPaths(line.slice(11));
      if (cur && inHunk) cur.broken = true; // the previous file's last hunk was cut short
      cur = { oldPath, newPath, status: "modified", added: [], removed: [], hunks: [], headers: false, broken: false };
      files.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("@@")) {
      if (inHunk) cur.broken = true; // a new hunk began before the last one held its lines
      // @@ -a[,b] +c[,d] @@: b old lines and d new lines follow. Counted, so
      // a cut-off patch is told apart from a small change.
      // The hunk ends when both counts are used up; what follows (the next
      // header, or format-patch's "-- " signature) is not part of it.
      const m = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      left = m ? { old: Number(m[1] ?? 1), new: Number(m[2] ?? 1) } : { old: 0, new: 0 };
      if (!m) cur.broken = true;
      cur.hunks.push([]);
      inHunk = left.old > 0 || left.new > 0;
      continue;
    }
    if (inHunk) {
      const hunk = cur.hunks[cur.hunks.length - 1];
      if (line.startsWith("\\")) continue; // "\ No newline at end of file"
      if (line.startsWith("+")) { cur.added.push(line.slice(1)); hunk.push({ t: "+", s: line.slice(1) }); left.new--; }
      else if (line.startsWith("-")) { cur.removed.push(line.slice(1)); hunk.push({ t: "-", s: line.slice(1) }); left.old--; }
      else if (line.startsWith(" ") || line === "") { hunk.push({ t: " ", s: line.slice(1) }); left.old--; left.new--; }
      else { cur.broken = true; inHunk = false; continue; }
      if (left.old < 0 || left.new < 0) cur.broken = true;
      if (left.old <= 0 && left.new <= 0) inHunk = false;
      continue;
    }
    if (line.startsWith("new file mode")) cur.status = "added";
    else if (line.startsWith("deleted file mode")) cur.status = "deleted";
    else if (line.startsWith("copy from ")) { cur.status = "copied"; cur.oldPath = gitPath(line.slice(10)); }
    else if (line.startsWith("copy to ")) cur.newPath = gitPath(line.slice(8));
    else if (line.startsWith("rename from ")) { cur.status = "renamed"; cur.oldPath = gitPath(line.slice(12)); }
    else if (line.startsWith("rename to ")) cur.newPath = gitPath(line.slice(10));
    else if (line.startsWith("--- ")) { cur.headers = true; const p = gitPath(line.slice(4)); if (p) cur.oldPath = p; else cur.status = "added"; }
    else if (line.startsWith("+++ ")) { const p = gitPath(line.slice(4)); if (p) cur.newPath = p; else cur.status = "deleted"; }
  }
  if (cur && inHunk) cur.broken = true; // the text ended inside a hunk
  for (const f of files) {
    f.path = f.status === "deleted" ? f.oldPath : f.newPath ?? f.oldPath;
    // Complete: every hunk held the lines its header promised, and a file
    // that announced a content change (---/+++) has at least one hunk.
    f.complete = !f.broken && !(f.headers && f.hunks.length === 0);
    delete f.broken;
    delete f.headers;
  }
  return files;
}

/**
 * "dir/" matches a folder anywhere in the path; "*text" matches a path that
 * contains text; anything else a file name or path.
 */
export function matches(p, pattern) {
  if (!p) return false;
  if (pattern.startsWith("*")) return p.includes(pattern.slice(1));
  if (pattern.endsWith("/")) return p.startsWith(pattern) || p.includes(`/${pattern}`);
  return p === pattern || p.endsWith(`/${pattern}`);
}

/**
 * The file as it was ("old") and as it is ("new"), hunk by hunk: context
 * lines plus that side's changed lines, in order. A control that needs
 * structure (is this line inside an export list?) reads these, not the bare
 * added/removed lists.
 */
export function sides(file) {
  return {
    old: file.hunks.map((h) => h.filter((l) => l.t !== "+").map((l) => l.s)),
    new: file.hunks.map((h) => h.filter((l) => l.t !== "-").map((l) => l.s)),
  };
}

export function under(file, patterns) {
  return patterns.some((pat) => matches(file.path, pat) || matches(file.oldPath, pat) || matches(file.newPath, pat));
}

export function verdict(reasons, outcome) {
  return reasons.length ? { outcome, reasons } : { outcome: "pass", reasons: [] };
}
