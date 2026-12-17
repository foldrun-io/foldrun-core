// Removing or renaming something in the public API breaks the people who
// call it. Allowed, but only with the API owner's yes.
//
// The control lists what the changed hunks of a public file declare on each
// side (exports, routes, OpenAPI paths) and asks the owner about anything
// the old side declares and the new side no longer does. It reads only what
// the diff shows: a multi-line export list whose opening line is outside the
// hunk's context is not seen, and the reviewer looks for the rest.
import { matches, sides, under, verdict } from "./lib.mjs";

export const id = "public-api-removals";
export const policy = "knowledge/policies/public-api.md";

const DECLARED = /^\s*export\s+(default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z0-9_$]+)/;
const DEFAULT = /^\s*export\s+default\b/;
// Any declaration, exported or not: what a name in an export list is.
const LOCAL = /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z0-9_$]+)/;
// A class or enum is a value and a type; an interface or type alias only a
// type; a function, const, let or var only a value.
const SUPPLIES = { class: ["value", "type"], enum: ["value", "type"], interface: ["type"], type: ["type"], function: ["value"], const: ["value"], let: ["value"], var: ["value"] };
// export [type] { … } [from "x"], whole or opening a multi-line list.
const LIST_OPEN = /^\s*export\s+(type\s+)?\{([^}]*)(\})?/;
// export * from "x" / export * as ns from "x"
const STAR = /^\s*export\s+(type\s+)?\*\s*(?:as\s+([A-Za-z0-9_$]+)\s+)?from\s+["'`]([^"'`]+)["'`]/;
// A route: <receiver>.<verb>("/path", handler…), possibly over several lines.
// A handler argument after the path, and a receiver that is not a known HTTP
// client, tell a route declaration from an outbound request.
const ROUTE = /\b([A-Za-z_$][\w$]*)\s*\.\s*(get|post|put|patch|delete|head|options|all)\s*\(\s*["'`](\/[^"'`]*)["'`]\s*,/gi;
const CLIENT = /^(axios|fetch|http|https|got|ky|superagent|request|client|httpClient|apiClient)$/i;
// An OpenAPI path key: "  /invoices:" in YAML, "\"/invoices\": {" in JSON.
const OPENAPI_PATH = /^\s*["']?(\/[^"'\s:]*)["']?\s*:\s*(\{.*)?$/;

/**
 * One entry of an export list: "type A", "B as C" → what it exports. A list
 * cannot say whether a plain name is a class (value and type) or a const
 * (value only), so a plain entry counts as both; a type-only entry as a type.
 */
function listEntries(text, listIsType, local) {
  const out = [];
  for (const raw of text.split(",")) {
    let part = raw.trim();
    if (!part) continue;
    let type = listIsType;
    if (part.startsWith("type ")) { type = true; part = part.slice(5).trim(); }
    const [orig, alias] = part.split(/\s+as\s+/).map((x) => x.trim());
    const name = alias ?? orig;
    if (name && /^[A-Za-z_$][\w$]*$/.test(name)) {
      // Declared on this side of the hunk: what it supplies. Not seen
      // (re-exported from elsewhere): count it as both.
      const supplies = type ? ["type"] : local.get(orig) ?? ["value", "type"];
      if (supplies.includes("value")) out.push(`export ${name}`);
      if (supplies.includes("type")) out.push(`export type ${name}`);
    }
  }
  return out;
}

/** What one side of the hunks declares. Each hunk starts outside any list. */
function declared(hunks, openapi) {
  const out = new Set();
  for (const lines of hunks) {
    let list = null; // null, or { type: boolean } while inside export { … }
    // Commented-out code declares nothing: // and # lines, and everything
    // inside /* … */ (as far as the hunk shows it).
    const code = [];
    let inBlock = false;
    for (const l of lines) {
      let kept = "";
      let rest = l;
      while (rest.length) {
        if (inBlock) {
          const end = rest.indexOf("*/");
          if (end < 0) { rest = ""; break; }
          inBlock = false;
          rest = rest.slice(end + 2);
        } else {
          const start = rest.indexOf("/*");
          if (start < 0) { kept += rest; break; }
          kept += rest.slice(0, start);
          inBlock = true;
          rest = rest.slice(start + 2);
        }
      }
      code.push(/^\s*(\/\/|#)/.test(kept) ? "" : kept);
    }
    // What the names declared on this side (exported or not) supply, so a
    // plain export list entry can be read as a value, a type, or both.
    const local = new Map();
    for (const l of code) {
      const m = LOCAL.exec(l);
      if (m) local.set(m[2], SUPPLIES[m[1].replace("*", "")] ?? ["value"]);
    }
    for (const l of code) {
      if (list) {
        const close = l.indexOf("}");
        for (const e of listEntries(close >= 0 ? l.slice(0, close) : l, list.type, local)) out.add(e);
        if (close >= 0) list = null;
        continue;
      }
      const d = DECLARED.exec(l);
      if (d) {
        // What a declaration supplies: a value, a type, or both.
        const name = d[1] ? "default" : d[3];
        const supplies = SUPPLIES[d[2].replace("*", "")] ?? ["value"];
        if (supplies.includes("value")) out.add(`export ${name}`);
        if (supplies.includes("type")) out.add(`export type ${name}`);
      } else if (DEFAULT.test(l)) out.add("export default");
      const s = STAR.exec(l);
      if (s) out.add(s[2] ? `export ${s[1] ? "type " : ""}${s[2]}` : `export ${s[1] ? "type " : ""}* from ${s[3]}`);
      else {
        const o = LIST_OPEN.exec(l);
        if (o) {
          for (const e of listEntries(o[2], Boolean(o[1]), local)) out.add(e);
          if (!o[3]) list = { type: Boolean(o[1]) };
        }
      }
      if (openapi) {
        const p = OPENAPI_PATH.exec(l);
        if (p) out.add(`path ${p[1]}`);
      }
    }
    for (const r of code.join("\n").matchAll(ROUTE)) if (!CLIENT.test(r[1])) out.add(`route ${r[2].toUpperCase()} ${r[3]}`);
  }
  return out;
}

export function check(files, config) {
  const reasons = [];
  const isPublic = (p) => config.publicApi.some((pat) => matches(p, pat));
  for (const f of files.filter((x) => under(x, config.publicApi))) {
    if (f.status === "copied") continue; // a copy adds a file; the original is untouched
    if (f.status === "deleted") {
      if (isPublic(f.oldPath)) reasons.push(`${f.path}: a public API file is deleted`);
      continue;
    }
    if (f.status === "renamed" && isPublic(f.oldPath) && !isPublic(f.newPath)) {
      reasons.push(`${f.oldPath}: moved out of the public API to ${f.newPath}`);
      continue;
    }
    if (f.status === "renamed" && isPublic(f.oldPath) && f.oldPath !== f.newPath) {
      reasons.push(`${f.oldPath}: a public module moved to ${f.newPath}; imports of the old path break`);
    }
    if (!isPublic(f.oldPath ?? f.path)) continue; // newly public: nothing old to break
    const openapi = /openapi/i.test(f.path ?? "");
    const { old, new: now } = sides(f);
    const kept = declared(now, openapi);
    for (const n of declared(old, openapi)) {
      if (kept.has(n)) continue;
      // A runtime export that became type-only is a removal; the reverse
      // (type → runtime) adds, and is not.
      reasons.push(`${f.path}: ${n} is removed or renamed${kept.has(n.replace("export ", "export type ")) ? " (now type-only)" : ""}`);
    }
  }
  return verdict(reasons, "owner");
}
