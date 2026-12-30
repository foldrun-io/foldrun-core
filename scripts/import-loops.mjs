#!/usr/bin/env node
// Which files need themselves through other files (an import loop)? In a loop
// no file can be read, tested or moved alone, and which one runs first
// depends on who asked. Read from what Node runs once the types are stripped:
// `import type` is gone, `import { type A }` still loads the file and counts,
// and `import()` does not (it waits until it is called).
//
//   node scripts/import-loops.mjs [folder]     # prints each loop, exit 1 when there is one
import fs from "node:fs";
import path from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { execFileSync } from "node:child_process";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

const posix = (p) => p.split(path.sep).join("/");

/** What each file imports, as Node's own module parser says. It is behind a
 *  flag, so this file runs itself once with the flag on. */
function requests(dir, files) {
  const out = execFileSync(process.execPath, ["--experimental-vm-modules", "--no-warnings", fileURLToPath(import.meta.url), "--requests", dir], { input: JSON.stringify(files), encoding: "utf8", maxBuffer: 1 << 28 });
  return JSON.parse(out);
}

/** Every import that runs, file → files, inside `dir`. */
export function importGraph(dir) {
  const files = fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => /\.ts$/.test(f) && !f.endsWith(".d.ts")).map(posix).sort();
  const known = new Set(files);
  const asked = requests(dir, files);
  return new Map(files.map((f, i) => {
    const to = asked[i].filter((s) => s.startsWith(".")).map((s) => posix(path.normalize(path.join(path.dirname(f), s)))).filter((t) => known.has(t));
    return [f, [...new Set(to)]];
  }));
}

/** The loops: each a sorted list of the files that all reach each other.
 *  `except`: [from, to] imports left out, each one a loop somebody chose and
 *  wrote down why. */
export function importLoops(dir, except = []) {
  const graph = importGraph(dir);
  for (const [from, to] of except) graph.set(from, (graph.get(from) ?? []).filter((f) => f !== to));
  const at = new Map(), low = new Map(), stack = [], open = new Set(), loops = [];
  const visit = (f) => {
    at.set(f, at.size); low.set(f, at.get(f)); stack.push(f); open.add(f);
    for (const t of graph.get(f)) {
      if (!at.has(t)) { visit(t); low.set(f, Math.min(low.get(f), low.get(t))); }
      else if (open.has(t)) low.set(f, Math.min(low.get(f), at.get(t)));
    }
    if (low.get(f) !== at.get(f)) return;
    const loop = stack.splice(stack.indexOf(f));
    for (const x of loop) open.delete(x);
    if (loop.length > 1 || graph.get(f).includes(f)) loops.push(loop.sort());
  };
  for (const f of graph.keys()) if (!at.has(f)) visit(f);
  return loops.sort((a, b) => b.length - a.length || (a[0] < b[0] ? -1 : 1));
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  if (process.argv[2] === "--requests") {
    const files = JSON.parse(fs.readFileSync(0, "utf8"));
    const read = (f) => {
      const m = new vm.SourceTextModule(stripTypeScriptTypes(fs.readFileSync(path.join(process.argv[3], f), "utf8")), { identifier: f });
      return m.moduleRequests?.map((r) => r.specifier) ?? m.dependencySpecifiers; // Node 22 has only the older name
    };
    process.stdout.write(JSON.stringify(files.map(read)));
  } else {
    const loops = importLoops(process.argv[2] ?? "src");
    for (const l of loops) console.log(`${l.length} files need each other: ${l.join(", ")}`);
    if (!loops.length) console.log("no import loops");
    process.exitCode = loops.length ? 1 : 0;
  }
}
