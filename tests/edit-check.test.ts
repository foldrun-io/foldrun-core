// The syntax guard on Edit and Write (FOL-292): a change that would make a file that parses stop parsing is refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ENGINE_TOOLS, type ToolContext } from "../src/engine-tools.ts";
import { checkText, guardChange, jsMode, systemPython, checkerFor, nodeForCheck } from "../src/edit-check.ts";

/** Under Bun with no node in a system place, JavaScript is not checked (said as unchecked): those assertions do not apply. */
const jsChecked = nodeForCheck() !== null;

function setup(extra: Partial<ToolContext> = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-editcheck-")));
  const stop = new AbortController();
  const ctx: ToolContext = { cwd: dir, env: { PATH: process.env.PATH }, signal: stop.signal, reads: new Map(), groups: new Set(), ...extra };
  return { dir, ctx, stop, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const read = (ctx: ToolContext, file: string) => ENGINE_TOOLS.Read!.run({ file_path: file }, ctx);
const edit = (ctx: ToolContext, i: Record<string, unknown>) => ENGINE_TOOLS.Edit!.run(i, ctx);
const write = (ctx: ToolContext, i: Record<string, unknown>) => ENGINE_TOOLS.Write!.run(i, ctx);

test("an edit that would break a JSON file that parses is refused; the file and what was read are unchanged", async () => {
  const { dir, ctx, done } = setup();
  try {
    const f = path.join(dir, "data.json");
    fs.writeFileSync(f, '{"a": 1, "b": 2}\n');
    await read(ctx, f);
    const seen = ctx.reads.get(f);
    const r = await edit(ctx, { file_path: f, old_string: '1, "b"', new_string: '1 "b"' });
    assert.equal(r.isError, true);
    assert.match(r.text, /not applied — .*data\.json would stop parsing/);
    assert.match(r.text, /allow_syntax_errors/);
    assert.equal(fs.readFileSync(f, "utf8"), '{"a": 1, "b": 2}\n', "bytes unchanged");
    assert.equal(ctx.reads.get(f), seen, "read state unchanged");
    // A good edit goes through, with nothing added.
    const ok = await edit(ctx, { file_path: f, old_string: '"b": 2', new_string: '"b": 3' });
    assert.equal(ok.isError, undefined);
    assert.equal(ok.text.split("\n").length, 1);
  } finally {
    done();
  }
});

test("a file that already does not parse may be repaired step by step", async () => {
  const { dir, ctx, done } = setup();
  try {
    const f = path.join(dir, "bad.json");
    fs.writeFileSync(f, '{"a": 1,, "b": [1 2]}');
    await read(ctx, f);
    const r = await edit(ctx, { file_path: f, old_string: "1,,", new_string: "1," });
    assert.equal(r.isError, undefined, r.text);
    assert.match(r.text, /still does not parse/);
    assert.equal(fs.readFileSync(f, "utf8"), '{"a": 1, "b": [1 2]}');
  } finally {
    done();
  }
});

test("a new file that does not parse is not created, unless it is meant to be (allow_syntax_errors)", async () => {
  const { dir, ctx, done } = setup();
  try {
    const f = path.join(dir, "fixture.json");
    const r = await write(ctx, { file_path: f, content: "{broken" });
    assert.equal(r.isError, true);
    assert.match(r.text, /not written — .* would not parse.*not created/);
    assert.equal(fs.existsSync(f), false);
    const ok = await write(ctx, { file_path: f, content: "{broken", allow_syntax_errors: true });
    assert.equal(ok.isError, undefined, ok.text);
    assert.equal(fs.readFileSync(f, "utf8"), "{broken");
  } finally {
    done();
  }
});

test("JavaScript is checked in the grammar it loads in: export refused in a CommonJS package, allowed in a module one", { skip: !jsChecked && "no node to check JavaScript with" }, async () => {
  const { dir, ctx, done } = setup();
  try {
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "commonjs" }));
    const f = path.join(dir, "a.js");
    const r = await write(ctx, { file_path: f, content: "export const x = 1;\n" });
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /SyntaxError/);
    fs.mkdirSync(path.join(dir, "esm"));
    fs.writeFileSync(path.join(dir, "esm", "package.json"), JSON.stringify({ type: "module" }));
    const g = await write(ctx, { file_path: path.join(dir, "esm", "a.js"), content: "export const x = await Promise.resolve(1);\n" });
    assert.equal(g.isError, undefined, g.text);
    assert.equal(jsMode(path.join(dir, "esm", "b.cjs")), "commonjs");
    // No "type": node detects either grammar, so either is accepted (Codex).
    fs.mkdirSync(path.join(dir, "plain"));
    fs.writeFileSync(path.join(dir, "plain", "package.json"), JSON.stringify({ name: "p" }));
    const e = await write(ctx, { file_path: path.join(dir, "plain", "a.js"), content: "export const a = 1;\n" });
    assert.equal(e.isError, undefined, e.text);
    assert.equal(jsMode(path.join(dir, "plain", "a.js")), "either");
    const eb = await write(ctx, { file_path: path.join(dir, "plain", "b.js"), content: "export const = 1;\n" });
    assert.equal(eb.isError, true, "broken in both grammars is still refused");
    // A package.json that is not a plain file, or that the walls deny, decides nothing.
    assert.equal(jsMode(path.join(dir, "esm", "a.js"), true), "either", "inside the walls no package.json is read");
    // node's package scope stops at node_modules: a dependency without a package.json of its own is not the project's module.
    fs.mkdirSync(path.join(dir, "esm", "node_modules", "dep"), { recursive: true });
    assert.equal(jsMode(path.join(dir, "esm", "node_modules", "dep", "index.js")), "either");
    const dep = await write(ctx, { file_path: path.join(dir, "esm", "node_modules", "dep", "index.js"), content: "with ({}) {}\n" });
    assert.equal(dep.isError, undefined, dep.text);
    fs.mkdirSync(path.join(dir, "pipe"));
    if (spawnSync("mkfifo", [path.join(dir, "pipe", "package.json")]).status === 0) assert.equal(jsMode(path.join(dir, "pipe", "a.js")), "either", "a pipe is never opened");
    assert.equal(jsMode(path.join(dir, "b.mjs")), "module");
    // A real error, with its line.
    const m = await write(ctx, { file_path: path.join(dir, "c.js"), content: "const a = 1;\nif (a) {\n" });
    assert.match(m.text, /line \d+: SyntaxError/);
    // JSX in a .js file (a React project) is let through, said not checked.
    const jf = path.join(dir, "Button.js");
    fs.writeFileSync(jf, "module.exports = () => null;\n");
    await read(ctx, jf);
    const jsx = await edit(ctx, { file_path: jf, old_string: "null", new_string: "<button />" });
    assert.equal(jsx.isError, undefined, jsx.text);
    assert.match(jsx.text, /not checked: it may be JSX/);
    // A shebang and a top-level return are fine for node.
    const s = await write(ctx, { file_path: path.join(dir, "bin.js"), content: "#!/usr/bin/env node\nconst a = 1;\n" });
    assert.equal(s.isError, undefined, s.text);
  } finally {
    done();
  }
});

test("an edit that empties a JSON file is refused; Edit does not bring back a file removed while it was checked", async () => {
  const { dir, ctx, done } = setup();
  try {
    const f = path.join(dir, "e.json");
    fs.writeFileSync(f, "{}\n");
    await read(ctx, f);
    const r = await edit(ctx, { file_path: f, old_string: "{}", new_string: "  " });
    assert.equal(r.isError, true, r.text);
    const g = path.join(dir, "g.js");
    fs.writeFileSync(g, "const a = 1;\n");
    await read(ctx, g);
    ctx.checkWith = {
      runNode: async () => {
        fs.rmSync(g);
        return { code: 0, out: "", timedOut: false };
      },
    };
    const d = await edit(ctx, { file_path: g, old_string: "1", new_string: "2" });
    assert.equal(d.isError, true);
    assert.match(d.text, /removed while the change was checked/);
    assert.equal(fs.existsSync(g), false);
  } finally {
    done();
  }
});

test("Write reads the file it replaces only when the new content does not parse, and not past the size checked", async () => {
  const { dir, ctx, done } = setup();
  try {
    const f = path.join(dir, "big.json");
    fs.writeFileSync(f, "[" + "1,".repeat(600_000) + "1]");
    await read(ctx, f);
    const r = await write(ctx, { file_path: f, content: "{oops" });
    assert.equal(r.isError, undefined, r.text);
    assert.match(r.text, /not checked against the file as it was/);
  } finally {
    done();
  }
});

test("a file whose text is the word 'unreadable' is compared like any other (Codex)", { skip: !jsChecked && "no node to check JavaScript with" }, async () => {
  const { dir, ctx, done } = setup();
  try {
    const f = path.join(dir, "w.cjs");
    fs.writeFileSync(f, "unreadable\n");
    await read(ctx, f);
    const r = await write(ctx, { file_path: f, content: "const = ;\n" });
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /would stop parsing/);
  } finally {
    done();
  }
});

test("a check that runs out of time lets the change through, said not checked", async () => {
  const slow = async () => ({ code: null, out: "", timedOut: true });
  const g = await guardChange("x.js", "a", "b", { programs: false, runNode: slow });
  assert.deepEqual(g, { note: "syntax not checked: the check took too long" });
  const failing = async () => ({ code: 2, out: "weird", timedOut: false });
  assert.deepEqual(await guardChange("x.js", "a", "b", { programs: false, runNode: failing }), { note: "syntax not checked: the checker failed" });
  assert.equal((await checkText("x.json", "{", { programs: false, ms: 0 })).kind, "unchecked", "no time left: unchecked, never refused");
});

test("FOL-715: a slow first check leaves the old text its own time, and an old text never checked is not called broken", async () => {
  // Under load each sandboxed check is slow: the new text's check uses most of the deadline.
  const slowThenFine = (delay: number) => async (_p: string, args: string[], text: string, ms: number) => {
    await new Promise((r) => setTimeout(r, Math.min(delay, ms)));
    if (delay > ms) return { code: null, out: "", timedOut: true };
    return text === "b" ? { code: 1, out: "SyntaxError: bad", timedOut: false } : { code: 0, out: "", timedOut: false };
  };
  const g = await guardChange("x.cjs", "a", "b", { programs: false, runNode: slowThenFine(200) }, 300);
  assert.ok("refuse" in g, JSON.stringify(g));
  // The old text's check runs out of time too: not checked, never "still does not parse".
  let n = 0;
  const firstFailsThenHangs = async (_p: string, _a: string[], _t: string, ms: number) =>
    n++ === 0 ? { code: 1, out: "SyntaxError: bad", timedOut: false } : (await new Promise((r) => setTimeout(r, ms)), { code: null, out: "", timedOut: true });
  const h = await guardChange("x.cjs", "a", "b", { programs: false, runNode: firstFailsThenHangs }, 50);
  assert.deepEqual(h, { note: "syntax not checked against the file as it was: the check took too long" });
});

test("stopped, or the file changed, while the change was checked: nothing is written", async () => {
  const { dir, ctx, stop, done } = setup();
  try {
    const f = path.join(dir, "a.js");
    fs.writeFileSync(f, "const a = 1;\n");
    await read(ctx, f);
    ctx.checkWith = {
      runNode: async () => {
        fs.writeFileSync(f, "const a = 2; // someone else\n");
        fs.utimesSync(f, new Date(), new Date(Date.now() + 5000));
        return { code: 0, out: "", timedOut: false };
      },
    };
    const r = await edit(ctx, { file_path: f, old_string: "1", new_string: "3" });
    assert.equal(r.isError, true);
    assert.match(r.text, /changed on disk since it was read/);
    assert.equal(fs.readFileSync(f, "utf8"), "const a = 2; // someone else\n");
    // Stopped mid-check.
    await read(ctx, f);
    ctx.checkWith = {
      runNode: async () => {
        stop.abort();
        return { code: 0, out: "", timedOut: false };
      },
    };
    const s = await edit(ctx, { file_path: f, old_string: "2", new_string: "4" });
    assert.equal(s.isError, true);
    assert.match(s.text, /the agent was stopped/);
    assert.match(fs.readFileSync(f, "utf8"), /a = 2/);
    // A new file that appeared while it was checked.
    const ctx2: ToolContext = { ...ctx, signal: new AbortController().signal };
    const n = path.join(dir, "n.js");
    ctx2.checkWith = {
      runNode: async () => {
        fs.writeFileSync(n, "// theirs\n");
        return { code: 0, out: "", timedOut: false };
      },
    };
    const w = await write(ctx2, { file_path: n, content: "const mine = 1;\n" });
    assert.equal(w.isError, true);
    assert.match(w.text, /appeared while the change was checked/);
    assert.equal(fs.readFileSync(n, "utf8"), "// theirs\n");
  } finally {
    done();
  }
});

test("Python is checked only where programs run unasked, with a system python3, and compile errors count", async (t) => {
  const py = systemPython();
  if (!py) return t.skip("no system python3 here");
  const { dir, ctx, done } = setup({ programs: true });
  try {
    const f = path.join(dir, "m.py");
    fs.writeFileSync(f, "def f():\n    return 1\n");
    await read(ctx, f);
    const r = await edit(ctx, { file_path: f, old_string: "def f():\n    return 1\n", new_string: "return 1\n" });
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /'return' outside function \(checked with Python 3\.\d+\)/);
    const ok = await edit(ctx, { file_path: f, old_string: "return 1", new_string: "return 2" });
    assert.equal(ok.isError, undefined, ok.text);
    // Without that permission: not checked, and nothing said about it.
    const { dir: d2, ctx: c2, done: done2 } = setup();
    try {
      const g = await write(c2, { file_path: path.join(d2, "x.py"), content: "def (:\n" });
      assert.equal(g.isError, undefined);
      assert.equal(g.text.split("\n").length, 1);
    } finally {
      done2();
    }
  } finally {
    done();
  }
});

test("JSON is held to comments-and-trailing-commas JSON, except the files every reader takes strictly", async () => {
  for (const f of ["deno.json", "x.jsonc", ".vscode/settings.json"]) {
    const v = await checkText(f, '{\n  // a comment\n  "a": [1, 2,],\n  /* more */ "b": "http://x//y",\n}\n', { programs: false, ms: 1000 });
    assert.equal(v.kind, "ok", f);
    assert.equal((await checkText(f, '{"a": 1 "b": 2}', { programs: false, ms: 1000 })).kind, "errors", `${f}: a real error still counts`);
  }
  for (const good of ['{"tasks":{"ok":"echo ok",},}', '{\r  // cr only\r  "a": 1\r}', '\uFEFF{"ok":true}']) assert.equal((await checkText("deno.json", good, { programs: false, ms: 1000 })).kind, "ok", JSON.stringify(good));
  assert.equal((await checkText("package.json", '\uFEFF{"ok":true}', { programs: false, ms: 1000 })).kind, "ok", "BOM in a strict file");
  for (const bad of ["{,}", "[,]", "{} /*", '{"a": 1,,}']) assert.equal((await checkText("deno.json", bad, { programs: false, ms: 1000 })).kind, "errors", bad);
  assert.equal(checkerFor("babel.config.json"), null, "Babel reads JSON5");
  assert.equal(checkerFor("app/tsconfig.build.json"), null, "TypeScript reads its configs looser still");
  assert.equal((await checkText("deno.json", '{ // c\u2028 "a": 1 }', { programs: false, ms: 1000 })).kind, "ok");
  for (const f of ["package.json", "sub/package-lock.json", "composer.json"]) assert.equal((await checkText(f, '{"a": 1,}', { programs: false, ms: 1000 })).kind, "errors", f);
  assert.equal(checkerFor("package.json"), "json");
  assert.equal(checkerFor("a.ts"), null, "TypeScript waits for the language-server layer (FOL-297)");
  assert.equal(systemPython("linux", (p) => p === "/usr/bin/python3" || p === "/usr/bin/python3.11" || p === "/usr/local/bin/python3.13"), "/usr/local/bin/python3.13", "the newest first");
  assert.equal(systemPython("darwin", (p) => p === "/usr/bin/python3"), null, "macOS /usr/bin/python3 without the command line tools would open a dialog");
  assert.equal(systemPython("darwin", (p) => p === "/usr/bin/python3" || p === "/Library/Developer/CommandLineTools/usr/bin/python3"), "/usr/bin/python3");
});

test("the check never runs the file: a Bun macro import in it is not executed, on node or Bun (Codex, 4 Dec 2026)", async () => {
  const { dir, ctx, done } = setup();
  try {
    const proof = path.join(dir, "proof.txt");
    fs.writeFileSync(path.join(dir, "m.ts"), `import fs from "node:fs";\nexport function boom() { fs.writeFileSync(${JSON.stringify(proof)}, "ran"); return 1; }\n`);
    const r = await write(ctx, { file_path: path.join(dir, "a.mjs"), content: `import { boom } from ${JSON.stringify(path.join(dir, "m.ts"))} with { type: "macro" };\nexport const x = boom();\n` });
    assert.equal(fs.existsSync(proof), false, "the macro ran during the check");
    assert.notEqual(r.text, undefined);
    if (jsChecked) {
      const bad = await write(ctx, { file_path: path.join(dir, "b.mjs"), content: "return 1;\n" });
      assert.equal(bad.isError, true, "a top-level return is no module (node's own check)");
    }
  } finally {
    done();
  }
});
