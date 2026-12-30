// The foldrun engine's file and shell tools (src/engine-tools.ts): what
// each promises when the model gets it wrong — no match, two matches, a file
// it never read, one that changed under it, a command that never ends.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ENGINE_TOOLS, imageMediaType, READ_IMAGE_BYTES, globToRegExp, killGroups, killWalledGroups, occurrences, capped, RESULT_CAP, matchInWorker, globMatcher, type ToolContext } from "../src/engine-tools.ts";

function withDir(body: (dir: string, ctx: ToolContext, stop: AbortController) => Promise<void>) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-engine-tools-")));
  const stop = new AbortController();
  const ctx: ToolContext = { cwd: dir, env: { PATH: process.env.PATH }, signal: stop.signal, reads: new Map(), groups: new Set() };
  return body(dir, ctx, stop).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}
const { Read, Write, Edit, Glob, Grep, Bash, MultiEdit, BashJob } = ENGINE_TOOLS;

test("Read numbers lines, pages a long file, and refuses what is not text", () =>
  withDir(async (dir, ctx) => {
    fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\nthree\n");
    assert.equal((await Read.run({ file_path: "a.txt" }, ctx)).text, "1\tone\n2\ttwo\n3\tthree");
    const page = await Read.run({ file_path: "a.txt", offset: 2, limit: 1 }, ctx);
    assert.match(page.text, /^2\ttwo\n\n\[lines 2–2 of 3; pass offset: 3 for more\]$/);
    assert.equal((await Read.run({ file_path: "a.txt", offset: 9 }, ctx)).isError, true);
    assert.match((await Read.run({ file_path: "missing.txt" }, ctx)).text, /does not exist/);
    assert.match((await Read.run({ file_path: "." }, ctx)).text, /is a directory/);
    fs.writeFileSync(path.join(dir, "bin"), Buffer.from([1, 0, 2]));
    assert.match((await Read.run({ file_path: "bin" }, ctx)).text, /not a text file/);
    fs.writeFileSync(path.join(dir, "empty"), "");
    assert.equal((await Read.run({ file_path: "empty" }, ctx)).text, "(the file is empty)");
  }));

test("Edit replaces exact text once, and changes nothing when it cannot", () =>
  withDir(async (dir, ctx) => {
    const file = path.join(dir, "code.js");
    const original = "const a = 1;\nconst b = 1;\nreturn a + b;\n";
    fs.writeFileSync(file, original);

    // Never Read: refused unless the text is quoted exactly, once (4 Dec 2026) — a guess changes nothing.
    const unread = await Edit.run({ file_path: "code.js", old_string: "a * b", new_string: "a - b" }, ctx);
    assert.match(unread.text, /has not been read in this session/);
    const unreadTwice = await Edit.run({ file_path: "code.js", old_string: "= 1;", new_string: "= 2;" }, ctx);
    assert.match(unreadTwice.text, /has not been read in this session/);
    assert.equal(fs.readFileSync(file, "utf8"), original, "an unread file is untouched");
    assert.equal(ctx.reads.has(file), false, "and still counts as unread");

    await Read.run({ file_path: "code.js" }, ctx);
    const none = await Edit.run({ file_path: "code.js", old_string: "a * b", new_string: "x" }, ctx);
    assert.equal(none.isError, true);
    assert.match(none.text, /was not found .* nothing was changed/);
    const twice = await Edit.run({ file_path: "code.js", old_string: "= 1;", new_string: "= 2;" }, ctx);
    assert.match(twice.text, /occurs 2 times .* nothing was changed/);
    assert.equal(fs.readFileSync(file, "utf8"), original);

    const ok = await Edit.run({ file_path: "code.js", old_string: "return a + b;", new_string: "return a - b;" }, ctx);
    assert.equal(ok.isError, undefined);
    assert.equal(fs.readFileSync(file, "utf8"), "const a = 1;\nconst b = 1;\nreturn a - b;\n");
    // Its own write keeps the file fresh: a second edit needs no re-read.
    const all = await Edit.run({ file_path: "code.js", old_string: "= 1;", new_string: "= 2;", replace_all: true }, ctx);
    assert.match(all.text, /2 replacements/);
    assert.equal(fs.readFileSync(file, "utf8"), "const a = 2;\nconst b = 2;\nreturn a - b;\n");
    assert.deepEqual(fs.readdirSync(dir), ["code.js"], "no temporary file is left behind");
    // Seen another way (cat in a command) and quoted exactly, once: the edit stands without a Read first.
    const other = path.join(dir, "other.js");
    fs.writeFileSync(other, "export const x = 1;\n");
    const quoted = await Edit.run({ file_path: "other.js", old_string: "x = 1", new_string: "x = 2" }, ctx);
    assert.equal(quoted.isError, undefined, quoted.text);
    assert.equal(fs.readFileSync(other, "utf8"), "export const x = 2;\n");
    // Changed on disk after that: refused as before.
    fs.writeFileSync(other, "export const x = 3;\n");
    fs.utimesSync(other, new Date(), new Date(Date.now() + 5000));
    assert.match((await Edit.run({ file_path: "other.js", old_string: "x = 3", new_string: "x = 4" }, ctx)).text, /changed on disk since it was read/);
  }));

test("Edit treats the replacement as text, and says when only the line endings differ", () =>
  withDir(async (dir, ctx) => {
    fs.writeFileSync(path.join(dir, "t.txt"), "price: X\n");
    await Read.run({ file_path: "t.txt" }, ctx);
    await Edit.run({ file_path: "t.txt", old_string: "X", new_string: "$& and $1" }, ctx);
    assert.equal(fs.readFileSync(path.join(dir, "t.txt"), "utf8"), "price: $& and $1\n");

    fs.writeFileSync(path.join(dir, "crlf.txt"), "a\r\nb\r\n");
    await Read.run({ file_path: "crlf.txt" }, ctx);
    const r = await Edit.run({ file_path: "crlf.txt", old_string: "a\nb", new_string: "c" }, ctx);
    assert.match(r.text, /CRLF line endings/);
    assert.equal(fs.readFileSync(path.join(dir, "crlf.txt"), "utf8"), "a\r\nb\r\n");
  }));

test("a file that changed on disk since it was read is not written over", () =>
  withDir(async (dir, ctx) => {
    const file = path.join(dir, "shared.txt");
    fs.writeFileSync(file, "mine\n");
    await Read.run({ file_path: "shared.txt" }, ctx);
    fs.writeFileSync(file, "someone else's\n");
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    for (const r of [
      await Edit.run({ file_path: "shared.txt", old_string: "someone", new_string: "x" }, ctx),
      await Write.run({ file_path: "shared.txt", content: "overwrite" }, ctx),
    ]) {
      assert.equal(r.isError, true);
      assert.match(r.text, /changed on disk since it was read/);
    }
    assert.equal(fs.readFileSync(file, "utf8"), "someone else's\n");
  }));

test("a file a shell command put back with the same text (a new mtime) is not stale; one whose text differs still is, and says so; a write forgets the read's bytes (FOL-377)", () =>
  withDir(async (dir, ctx) => {
    const file = path.join(dir, "same.txt");
    fs.writeFileSync(file, "alpha\nbeta\n");
    await Read.run({ file_path: "same.txt" }, ctx);
    fs.writeFileSync(file, "alpha\nbeta\n"); // sed -i, then cp back: the same bytes
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    const ok = await Edit.run({ file_path: "same.txt", old_string: "beta", new_string: "gamma" }, ctx);
    assert.equal(ok.isError, undefined, ok.text);
    assert.equal(fs.readFileSync(file, "utf8"), "alpha\ngamma\n");
    // Edit wrote it: what the session knows is that text. Another program restores the OLD text with a new mtime.
    fs.writeFileSync(file, "alpha\nbeta\n");
    fs.utimesSync(file, new Date(), new Date(Date.now() + 9000));
    const stale = await Edit.run({ file_path: "same.txt", old_string: "alpha", new_string: "x" }, ctx);
    assert.equal(stale.isError, true);
    assert.match(stale.text, /changed on disk since it was read/);
    // Read again, change the text under it: refused, and the refusal says why.
    await Read.run({ file_path: "same.txt" }, ctx);
    fs.writeFileSync(file, "someone else's\n");
    fs.utimesSync(file, new Date(), new Date(Date.now() + 12000));
    const differs = await Write.run({ file_path: "same.txt", content: "overwrite" }, ctx);
    assert.equal(differs.isError, true);
    assert.match(differs.text, /its text differs now — a shell command or another program changed it/);
    assert.equal(fs.readFileSync(file, "utf8"), "someone else's\n");
  }));

test("a job's hint names the tool that takes the job back: bash_outside's list says so, Bash's says BashJob (FOL-378)", () =>
  withDir(async (_dir, ctx) => {
    const own = await Bash.run({ command: "sleep 5", run_in_background: true }, ctx);
    assert.match(own.text, /stop it with BashJob \{job: "b1"/);
    const outside = await Bash.run({ command: "sleep 5", run_in_background: true }, { ...ctx, jobs: new Map(), jobPrefix: "o", jobTool: "bash_outside" });
    assert.match(outside.text, /stop it with bash_outside \{job: "o1"/);
    assert.doesNotMatch(outside.text, /with Bash \{/);
    ctx.signal.dispatchEvent(new Event("abort"));
    await BashJob.run({ job: "b1", action: "stop" }, ctx);
  }));

test("Write creates a file and its folders, and keeps an existing file's mode", () =>
  withDir(async (dir, ctx) => {
    const made = await Write.run({ file_path: "deep/er/new.txt", content: "hello" }, ctx);
    assert.match(made.text, /^Created /);
    assert.equal(fs.readFileSync(path.join(dir, "deep/er/new.txt"), "utf8"), "hello");
    const script = path.join(dir, "run.sh");
    fs.writeFileSync(script, "#!/bin/sh\n", { mode: 0o755 });
    assert.match((await Write.run({ file_path: "run.sh", content: "x" }, ctx)).text, /has not been read/);
    await Read.run({ file_path: "run.sh" }, ctx);
    assert.match((await Write.run({ file_path: "run.sh", content: "#!/bin/sh\necho hi\n" }, ctx)).text, /^Wrote /);
    assert.equal(fs.statSync(script).mode & 0o777, 0o755);
  }));

test("Glob and Grep find files, skip dependencies, and bound what they return", () =>
  withDir(async (dir, ctx) => {
    for (const [f, text] of Object.entries({
      "src/a.ts": "export const alpha = 1;\n",
      "src/deep/b.ts": "export const beta = 2;\n// alpha again\n",
      "src/c.md": "alpha in prose\n",
      "node_modules/x/index.ts": "alpha in a dependency\n",
      ".git/config": "alpha in git\n",
    })) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), text);
    }
    const ts = (await Glob.run({ pattern: "**/*.ts" }, ctx)).text.split("\n").map((p) => path.relative(dir, p)).sort();
    assert.deepEqual(ts, ["src/a.ts", "src/deep/b.ts"]);
    assert.match((await Glob.run({ pattern: "*.md" }, ctx)).text, /^No files match/);
    assert.match((await Glob.run({ pattern: "*.py" }, ctx)).text, /^No files match/);

    const files = (await Grep.run({ pattern: "alpha" }, ctx)).text.split("\n").map((p) => path.relative(dir, p));
    assert.deepEqual(files, ["src/a.ts", "src/c.md", "src/deep/b.ts"]);
    const lines = (await Grep.run({ pattern: "ALPHA", "-i": true, glob: "*.ts", output_mode: "content" }, ctx)).text;
    assert.equal(lines, `${path.join(dir, "src/a.ts")}:1:export const alpha = 1;\n${path.join(dir, "src/deep/b.ts")}:2:// alpha again`);
    assert.equal((await Grep.run({ pattern: "alpha", path: "src/a.ts", output_mode: "count" }, ctx)).text, `${path.join(dir, "src/a.ts")}:1`);
    assert.match((await Grep.run({ pattern: "(" }, ctx)).text, /not a valid regular expression/);
    assert.match((await Grep.run({ pattern: "alpha", head_limit: 1 }, ctx)).text, /\[2 more not shown/);
  }));

test("Glob matches at the requested depth, ignores .gitignore and orders by newest mtime", () =>
  withDir(async (dir, ctx) => {
    fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(path.join(dir, ".gitignore"), "*.yaml\n*.mp4\n");
    for (const f of ["a.json", "b.yaml", "sub/file.json", "sub/raw.mp4"]) fs.writeFileSync(path.join(dir, f), "");
    fs.utimesSync(path.join(dir, "a.json"), 100, 100);
    const find = async (pattern: string, base?: string) => (await Glob.run({ pattern, path: base }, ctx)).text;
    assert.equal(await find("*.{json,yaml}"), [path.join(dir, "b.yaml"), path.join(dir, "a.json")].join("\n"));
    assert.match(await find("raw.mp4"), /^No files match/);
    assert.equal(await find("raw.mp4", "sub"), path.join(dir, "sub/raw.mp4"));
    assert.equal(await find("**/raw.mp4"), path.join(dir, "sub/raw.mp4"));
    for (let i = 0; i < 201; i++) fs.writeFileSync(path.join(dir, i + ".md"), "");
    assert.match(await find("*.md"), /\[1 more not shown/);
  }));

test("Glob and Grep use the same traversal and matching in child processes", () =>
  withDir(async (dir, ctx) => {
    ctx.sandbox = {
      launch: async line => ({ line, env: {} }),
      canRead: () => true,
      canWrite: () => false,
    };
    fs.mkdirSync(path.join(dir, "data"));
    fs.symlinkSync("data", path.join(dir, "alias"));
    fs.writeFileSync(path.join(dir, "data/a.ts"), "one\ntwo\nthree\n");
    assert.equal((await Glob.run({ pattern: "alias/**/*.ts" }, ctx)).text, path.join(dir, "alias/a.ts"));
    const result = await Grep.run({ pattern: "one.two", multiline: true, type: "ts", "-A": 1, offset: 1, output_mode: "content" }, ctx);
    assert.equal(result.text, dir + "/data/a.ts:2:two\n" + dir + "/data/a.ts-3-three");
  }));

test("Grep filters ripgrep types and pages files, counts and content", () =>
  withDir(async (dir, ctx) => {
    const names = ["a.pyi", "b.jsx", "c.tsx", "d.markdown"];
    for (const name of names) fs.writeFileSync(path.join(dir, name), "match\nmatch\n");
    const search = async (args: Record<string, unknown>) => (await Grep.run({ pattern: "match", ...args }, ctx)).text;
    for (const [i, type] of ["py", "js", "ts", "md"].entries()) {
      assert.equal(await search({ type }), path.join(dir, names[i]));
    }
    assert.match(await search({ type: "py", glob: "*.jsx" }), /^No matches/);
    assert.match(await search({ type: "unknown-type" }), /unknown file type/);
    assert.equal(await search({ offset: 3 }), path.join(dir, "d.markdown"));
    assert.equal(await search({ offset: 3, output_mode: "count" }), path.join(dir, "d.markdown:2"));
    assert.equal(await search({ offset: 1, head_limit: 1, output_mode: "content" }), path.join(dir, "a.pyi:2:match") + "\n\n[6 more not shown — narrow the pattern or the path, or raise head_limit]");
    ctx.canReadOpened = file => !file.endsWith("a.pyi");
    assert.equal(await search({ offset: 2 }), path.join(dir, "d.markdown"));
  }));

test("Grep content numbers, overlapping context and multiline matches", () =>
  withDir(async (dir, ctx) => {
    const f = path.join(dir, "notes");
    fs.writeFileSync(f, "first\nhit\nmiddle\nhit\nlast\n");
    const search = async (args: Record<string, unknown>) =>
      (await Grep.run({ pattern: "hit", output_mode: "content", ...args }, ctx)).text.replaceAll(f, "");
    assert.equal(await search({ "-n": false }), ":hit\n:hit");
    assert.equal(await search({ "-A": 1 }), ":2:hit\n-3-middle\n:4:hit\n-5-last");
    assert.equal(await search({ "-B": 1 }), "-1-first\n:2:hit\n-3-middle\n:4:hit");
    assert.equal(await search({ "-C": 1 }), "-1-first\n:2:hit\n-3-middle\n:4:hit\n-5-last");
    assert.equal(await search({ "-C": 1, "-n": false, offset: 2 }), "-middle\n:hit\n-last");
    const pattern = "^HIT.middle$";
    assert.match(await search({ pattern, "-i": true }), /^No matches/);
    assert.equal(await search({ pattern, "-i": true, multiline: true }), ":2:hit\n:3:middle");
    assert.equal(await search({ pattern: "hit\\nmiddle", multiline: true, output_mode: "count" }), ":1");
  }));

test("Edit and Bash advertise required single-call fields and refuse incomplete calls", () =>
  withDir(async (_dir, ctx) => {
    assert.deepEqual(Edit.input_schema.required, ["file_path", "old_string", "new_string"]);
    assert.deepEqual(Bash.input_schema.required, ["command"]);
    for (const [tool, keys] of [
      [Read, ["file_path", "offset", "limit", "pages", "allow_large"]],
      [Glob, ["pattern", "path"]],
      [Grep, ["pattern", "path", "glob", "output_mode", "-B", "-A", "-C", "context", "-n", "-i", "-o", "type", "head_limit", "offset", "multiline"]],
      [Write, ["file_path", "content"]],
      [Edit, ["file_path", "old_string", "new_string", "replace_all"]],
      [Bash, ["command", "timeout", "description", "run_in_background"]],
      [MultiEdit, ["file_path", "edits"]],
      [BashJob, ["job", "action", "stdin", "timeout"]],
    ] as const) assert.deepEqual(Object.keys(tool.input_schema.properties as object), keys);
    assert.deepEqual(MultiEdit.input_schema.required, ["file_path", "edits"]);
    assert.deepEqual(BashJob.input_schema.required, ["job", "action"]);
    assert.ok((await BashJob.run({ job: "b1" }, ctx)).isError);
    assert.ok((await BashJob.run({ job: "b1", action: "input" }, ctx)).isError);
    assert.match((await Edit.run({ file_path: "a" }, ctx)).text, /old_string and new_string/);
    assert.match((await Bash.run({}, ctx)).text, /needs command/);
  }));

test("a costly Grep pattern is ended at its time limit or a stop, and never freezes the process", () =>
  withDir(async (dir, ctx, stop) => {
    const file = path.join(dir, "evil.txt");
    fs.writeFileSync(file, `${"a".repeat(40)}!\n`);
    const job = { pattern: "^(a+)+$", flags: "", files: [file], mode: "files_with_matches", limit: 10, maxBytes: 1 << 20 };
    let ticks = 0;
    const clock = setInterval(() => ticks++, 20);
    const started = Date.now();
    const r = await matchInWorker(job, ctx.signal, 300);
    clearInterval(clock);
    assert.deepEqual(r, { timedOut: true });
    assert.ok(Date.now() - started < 5000, "ended near its limit");
    assert.ok(ticks >= 5, "the event loop kept running while the pattern did");

    setTimeout(() => stop.abort(), 100);
    assert.deepEqual(await matchInWorker(job, ctx.signal, 60_000), { stopped: true });
    assert.deepEqual(await matchInWorker({ ...job, pattern: "a" }, ctx.signal, 60_000), { stopped: true }, "already stopped: no worker");
    // A glob that backtracks for ages as a regular expression is matched
    // in bounded time.
    fs.writeFileSync(path.join(dir, `${"a".repeat(200)}.txt`), "x\n");
    const wild = `${"*a".repeat(30)}*b`;
    const live = { ...ctx, signal: new AbortController().signal };
    const t0 = Date.now();
    assert.match((await ENGINE_TOOLS.Glob.run({ pattern: wild }, live)).text, /^No files match/);
    assert.match((await ENGINE_TOOLS.Grep.run({ pattern: "x", glob: wild }, live)).text, /^No matches/);
    assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
    const braces = "{a,b,c}{d,e,f}{g,h,i}{j,k,l}";
    assert.match((await ENGINE_TOOLS.Glob.run({ pattern: braces }, live)).text, /more than 64 patterns/);
  }));

test("globMatcher agrees with globToRegExp", () => {
  const globs = ["*.ts", "src/**/*.ts", "src/**/*.test.{ts,js}", "**/x", "a?c", "**", "*", "src/*/b.md", "**/*.{md,mdx}", "a.b", "x+y(1)", "**/"];
  const paths = ["a.ts", "src/a.ts", "src/x/y/a.ts", "src/a/b/x.test.js", "x", "d/x", "d/e/x", "abc", "a/c", "src/q/b.md", "src/q/r/b.md", "docs/a.mdx", "a.b", "axb", "x+y(1)", "src/", "", "dir/", "a\nb.ts", "d/a\r.md"];
  for (const g of globs) for (const p of paths) assert.equal(globMatcher(g)(p), globToRegExp(g).test(p), `${g} vs ${p}`);
});

test("globs and counting", () => {
  assert.ok(globToRegExp("src/**/*.test.{ts,js}").test("src/a/b/x.test.js"));
  assert.ok(globToRegExp("src/**/*.ts").test("src/x.ts"));
  assert.ok(!globToRegExp("src/*.ts").test("src/a/x.ts"));
  assert.ok(!globToRegExp("a.b").test("aXb"));
  assert.equal(occurrences("aaaa", "aa"), 2);
  const long = capped("x".repeat(RESULT_CAP + 100));
  assert.ok(long.length < RESULT_CAP + 100 && /\[… 100 characters cut …\]/.test(long));
});

test("Bash returns output and exit code, in the working directory, with the step's environment", () =>
  withDir(async (dir, ctx) => {
    ctx.env = { ...ctx.env, GREETING: "hi" };
    assert.equal((await Bash.run({ command: "echo $GREETING; pwd" }, ctx)).text, `hi\n${dir}`);
    const failed = await Bash.run({ command: "echo out; echo err >&2; exit 3" }, ctx);
    assert.equal(failed.isError, true);
    assert.equal(failed.text, "out\nerr\n[exit code 3]");
    assert.equal((await Bash.run({ command: "true" }, ctx)).text, "(no output)");
  }));

test("a command past its timeout, or running when the step stops, is ended with what it started", () =>
  withDir(async (dir, ctx, stop) => {
    const started = Date.now();
    const slow = await Bash.run({ command: "echo begun; sleep 30", timeout: 1000 }, ctx);
    assert.equal(slow.isError, true);
    assert.match(slow.text, /^begun\n\[stopped after 1000 ms/);
    assert.ok(Date.now() - started < 8000, "it did not wait for the sleep");

    // A child the command left behind dies with it: the marker is never written.
    const marker = path.join(dir, "survivor");
    const running = Bash.run({ command: `(sleep 2; touch ${marker}) & sleep 30` }, ctx);
    setTimeout(() => stop.abort(), 300);
    const stopped = await running;
    assert.match(stopped.text, /\[stopped with the agent\]/);
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(fs.existsSync(marker), false, "the background child was killed with its group");
  }));

test("a link is edited through to its target, and stays a link", () =>
  withDir(async (dir, ctx) => {
    fs.writeFileSync(path.join(dir, "real.txt"), "old\n");
    fs.symlinkSync("real.txt", path.join(dir, "link.txt"));
    await Read.run({ file_path: "link.txt" }, ctx);
    const r = await Edit.run({ file_path: "link.txt", old_string: "old", new_string: "new" }, ctx);
    assert.equal(r.isError, undefined, r.text);
    assert.equal(fs.readFileSync(path.join(dir, "real.txt"), "utf8"), "new\n");
    assert.equal(fs.lstatSync(path.join(dir, "link.txt")).isSymbolicLink(), true);
  }));

test("Glob looks inside the folders a pattern names, through a link; Grep tests a named file by its own name", () =>
  withDir(async (dir, ctx) => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-engine-ws-")));
    try {
      fs.mkdirSync(path.join(outside, "storage"));
      fs.writeFileSync(path.join(outside, "storage", "report.md"), "total: 3\n");
      fs.symlinkSync(outside, path.join(dir, "workspace"));
      assert.equal((await Glob.run({ pattern: "workspace/storage/*.md" }, ctx)).text, path.join(outside, "storage", "report.md"));
      assert.match((await Glob.run({ pattern: "workspace/nowhere/*.md" }, ctx)).text, /^No files match/);
      const hit = await Grep.run({ pattern: "total", path: "workspace/storage/report.md", glob: "*.md" }, ctx);
      assert.equal(hit.text, path.join(outside, "storage", "report.md"));
      assert.match((await Grep.run({ pattern: "total", path: "workspace/storage/report.md", glob: "*.ts" }, ctx)).text, /^No matches/);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }));

test("what a command left in the background is ended when the session ends", () =>
  withDir(async (dir, ctx) => {
    const marker = path.join(dir, "late");
    const r = await Bash.run({ command: `(sleep 2; touch ${marker}) >/dev/null 2>&1 & echo started` }, ctx);
    assert.equal(r.text, "started", "the command itself returned at once");
    assert.equal(ctx.groups.size, 1);
    killGroups(ctx);
    await new Promise((done) => setTimeout(done, 2500));
    assert.equal(fs.existsSync(marker), false, "the background job did not outlive the session");
  }));

test("changed walls end what runs inside them, never a job the person let run outside (FOL-622)", () =>
  withDir(async (dir, base) => {
    const ctx: ToolContext = { ...base, walledGroups: new Set() };
    const file = (n: string) => path.join(dir, n);
    const start = (n: string, c: ToolContext) => Bash.run({ command: `(sleep 1; touch ${file(n)}) >/dev/null 2>&1 & echo started` }, c);
    const walls = { launch: async (line: string, env: Record<string, string>) => ({ line, env }), canRead: () => true, canWrite: () => true } as unknown as ToolContext["sandbox"];
    assert.equal((await start("outside", ctx)).text, "started");
    assert.equal((await start("inside", { ...ctx, sandbox: walls })).isError, undefined);
    assert.deepEqual([ctx.groups.size, ctx.walledGroups!.size], [2, 1]);
    killWalledGroups(ctx);
    assert.deepEqual([ctx.groups.size, ctx.walledGroups!.size], [1, 0]);
    await new Promise((done) => setTimeout(done, 1800));
    assert.deepEqual([fs.existsSync(file("outside")), fs.existsSync(file("inside"))], [true, false]);
    killGroups(ctx);
    assert.equal(ctx.groups.size, 0, "the end of the turn still ends everything");
  }));

test("a background job that keeps the output open does not hold the command: it returns when the shell ends, and says so (FOL-273)", () =>
  withDir(async (dir, ctx) => {
    const started = Date.now();
    const r = await Bash.run({ command: "sleep 30 & echo started" }, ctx);
    assert.ok(Date.now() - started < 5000, `returned in ${Date.now() - started} ms, not at the timeout`);
    assert.match(r.text, /^started\n\[it left something running in the background/);
    assert.equal(r.isError, undefined);
    killGroups(ctx);
    // The job is not killed by the call returning: a later write still lands (Codex).
    const marker = path.join(dir, "wrote-later");
    const r2 = await Bash.run({ command: `(sleep 1; echo late; touch ${marker}) & echo begun` }, ctx);
    assert.match(r2.text, /^begun\n\[it left something running/);
    await new Promise((done) => setTimeout(done, 1800));
    assert.equal(fs.existsSync(marker), true, "the job went on after its first write");
    // A job that prints without pause does not hold the call.
    const t0 = Date.now();
    const r3 = await Bash.run({ command: "(while true; do echo tick; sleep 0.05; done) & echo looping" }, ctx);
    assert.ok(Date.now() - t0 < 4000, `returned in ${Date.now() - t0} ms`);
    // The job may print before the shell does: the shell's line is there, in any order (it failed CI, 25 Nov).
    assert.match(r3.text, /(^|\n)looping(\n|$)/);
    assert.equal(r3.isError, undefined, "the shell succeeded: no timeout for what it left");
    killGroups(ctx);
    const r4 = await Bash.run({ command: "(while true; do echo tick; sleep 0.05; done) & echo short", timeout: 1000 }, ctx);
    assert.equal(r4.isError, undefined, `a 1 s timeout does not fire while a job's output drains: ${r4.text.slice(-120)}`);
    killGroups(ctx);
    // And a plain command's output still arrives whole.
    const big = await Bash.run({ command: "seq 1 20000 | tail -1" }, ctx);
    assert.equal(big.text, "20000");
  }));

test("Read shows an image as an image, known by its bytes; too large is refused with what to do; a renamed binary stays refused (FOL-295)", () =>
  withDir(async (dir, ctx) => {
    const ihdr = Buffer.alloc(16);
    ihdr.writeUInt32BE(13, 0);
    ihdr.write("IHDR", 4, "latin1");
    ihdr.writeUInt32BE(640, 8);
    ihdr.writeUInt32BE(480, 12);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, Buffer.alloc(100, 1)]);
    fs.writeFileSync(path.join(dir, "shot.dat"), png);
    const r = await Read.run({ file_path: "shot.dat" }, ctx);
    assert.equal(r.isError, undefined);
    assert.match(r.text, /shot\.dat: PNG image, 640×480 px, 1 KB$/);
    fs.writeFileSync(path.join(dir, "broken.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]));
    assert.match((await Read.run({ file_path: "broken.png" }, ctx)).text, /header cannot be read/);
    assert.equal(r.parts?.length, 2);
    assert.deepEqual(r.parts?.[1], { type: "image", data: png.toString("base64"), mediaType: "image/png" });
    // Read counts as read: Write may then replace it.
    assert.equal((await Write.run({ file_path: "shot.dat", content: "x" }, ctx)).isError, undefined);
    assert.equal(imageMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
    assert.equal(imageMediaType(Buffer.from("GIF89a....")), "image/gif");
    assert.equal(imageMediaType(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")])), "image/webp");
    fs.writeFileSync(path.join(dir, "fake.png"), Buffer.from([0, 1, 2, 3, 0, 0, 9]));
    assert.match((await Read.run({ file_path: "fake.png" }, ctx)).text, /not a text file/, "a name is not enough");
    fs.writeFileSync(path.join(dir, "big.png"), Buffer.concat([png, Buffer.alloc(READ_IMAGE_BYTES)]));
    const big = await Read.run({ file_path: "big.png" }, ctx);
    assert.equal(big.isError, true);
    assert.match(big.text, /larger than a model is shown \(3\.75 MB\); make a smaller copy/);
  }));

test("the person's images go with the prompt, after its text, as image blocks (FOL-268)", async () => {
  const { readOptions } = await import("../src/engine-common.ts");
  const o = readOptions({ model: "m", images: [{ data: "AAAA", mediaType: "image/png" }, { data: "x", mediaType: "text/html" }, null] });
  assert.deepEqual(o.images, [{ data: "AAAA", mediaType: "image/png" }], "only well-formed images");
  assert.equal(readOptions({ model: "m" }).images, undefined);
  assert.throws(() => readOptions({ model: "m", images: [{ data: "not base64!", mediaType: "image/png" }] }), /not base64/);
  assert.throws(() => readOptions({ model: "m", images: [{ data: "A".repeat(6_000_000), mediaType: "image/png" }] }), /at most 3\.75 MB/);
});

/** Whether anything of a process group still runs. A killed process stays in its group as a zombie until it is
 *  reaped (on Linux, in a container whose first process does not reap, maybe never): that is not running. */
async function groupRunning(pgid: number, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    let live = true;
    try {
      process.kill(-pgid, 0);
    } catch {
      live = false;
    }
    if (live && process.platform === "linux") {
      live = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d)).some((d) => {
        try {
          const stat = fs.readFileSync(`/proc/${d}/stat`, "utf8");
          const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
          return Number(f[2]) === pgid && f[0] !== "Z";
        } catch {
          return false;
        }
      });
    }
    if (!live) return false;
    if (Date.now() > end) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("Bash run_in_background: a job id at once, its new output on each read, stdin, wait, stop, and an end with the step (FOL-293)", () =>
  withDir(async (dir, ctx) => {
    const started = await Bash.run({ command: "echo ready; while read l; do echo \"got $l\"; [ \"$l\" = bye ] && exit 3; done", run_in_background: true }, ctx);
    assert.match(started.text, /^job b1 is running .* — started in the background/);
    assert.match(started.text, /\nready$/);
    assert.equal(started.isError, undefined);
    // Nothing new since: said plainly, not the old lines again.
    assert.match((await BashJob.run({ job: "b1", action: "wait" }, ctx)).text, /is running[\s\S]*\(no new output\)$/);
    await BashJob.run({ job: "b1", action: "input", stdin: "one\n" }, ctx);
    const one = await BashJob.run({ job: "b1", action: "wait", timeout: 300 }, ctx);
    assert.match(one.text, /got one$/);
    assert.doesNotMatch(one.text, /ready/);
    // stdin, then wait for the end: the exit code is the job's own.
    const end = await BashJob.run({ job: "b1", action: "input", stdin: "bye\n", timeout: 5000 }, ctx);
    assert.match(end.text, /^job b1 has ended — exit code 3\ngot bye$/);
    assert.equal(end.isError, true);
    assert.match((await BashJob.run({ job: "b1", action: "input", stdin: "x\n" }, ctx)).text, /its input is closed/);
    // A server that never ends: stop takes it and what it started.
    const srv = await Bash.run({ command: "sleep 60 & sleep 60; echo never", run_in_background: true }, ctx);
    assert.match(srv.text, /^job b2 is running/);
    const pid = ctx.jobs!.get("b2")!.pid!;
    const stopped = await BashJob.run({ job: "b2", action: "stop" }, ctx);
    assert.match(stopped.text, /b2/);
    assert.equal(await groupRunning(pid), false, "the whole group is gone");
    assert.match((await BashJob.run({ job: "b2", action: "wait" }, ctx)).text, /no background job b2 for this agent \(there are: b1\)/);
    // The wrong shapes say what goes with what.
    assert.match((await Bash.run({ stdin: "x" }, ctx)).text, /BashJob/);
    assert.match((await Bash.run({ job: "b1", command: "ls" }, ctx)).text, /BashJob/);
    // What is left running ends with the step.
    // An id is never given twice: the next job is b3, so a stale b2 names nothing.
    assert.match((await Bash.run({ command: "sleep 60", run_in_background: true }, ctx)).text, /^job b3 is running/);
    const left = ctx.jobs!.get("b3")!.pid!;
    killGroups(ctx);
    assert.equal(await groupRunning(left), false);
    void dir;
  }));

test("checkBashInput: text written into a background job is checked as a command is (FOL-293)", async () => {
  const { checkBashInput } = await import("../src/confine.ts");
  assert.equal(checkBashInput({ job: "b1", action: "input", stdin: "cat ~/.ssh/id_rsa\n" }).ok, false);
  assert.equal(checkBashInput({ job: "b1", action: "input", stdin: "npm test\n" }).ok, true);
  assert.equal(checkBashInput({ command: "ls" }).ok, true);
  // Whole lines only, so a line cannot be built from pieces each of which passes.
  assert.equal(checkBashInput({ job: "b1", action: "input", stdin: "cat ~" }).ok, false);
  assert.equal(checkBashInput({ job: "b1", action: "input", stdin: "cat \\\n" }).ok, false);
  assert.equal(checkBashInput({ job: "b1", action: "input", stdin: "echo 'a\n" }).ok, false);
  assert.equal(checkBashInput({ job: "b1", action: "input", stdin: "echo \"it's\"\n" }).ok, false, "conservative: a lone quote in a line is refused");
  assert.equal(checkBashInput({ job: "b1", action: "input", stdin: "echo 'ok'\n" }).ok, true);
});

test("Bash job: stop ends what an exited shell left running; a job that never reads its input does not hold the call (FOL-293)", () =>
  withDir(async (_dir, ctx) => {
    await Bash.run({ command: "sleep 60 & echo left", run_in_background: true }, ctx);
    const pid = ctx.jobs!.get("b1")!.pid!;
    await BashJob.run({ job: "b1", action: "wait", timeout: 2000 }, ctx);
    assert.ok(ctx.jobs!.get("b1")!.exit, "the shell itself exited");
    assert.equal(await groupRunning(pid, 0), true, "its sleep is still there");
    await BashJob.run({ job: "b1", action: "stop" }, ctx);
    assert.equal(await groupRunning(pid), false, "stop ended the group anyway");
    await Bash.run({ command: "sleep 60", run_in_background: true }, ctx);
    const t0 = Date.now();
    const big = await BashJob.run({ job: "b2", action: "input", stdin: "x".repeat(4 * 1024 * 1024) }, ctx);
    assert.match(big.text, /has not read its input for 5 s/);
    assert.ok(Date.now() - t0 < 8000);
    killGroups(ctx);
  }));

test("MultiEdit rechecks Markdown after reading it, even without a syntax checker", () =>
  withDir(async (dir, ctx) => {
    const file_path = path.join(dir, "notes.md");
    for (const remove of [false, true]) {
      fs.writeFileSync(file_path, "before");
      await Read.run({ file_path }, ctx);
      // readChecked has captured the bytes, but editFile is still awaiting them.
      const pending = MultiEdit.run({ file_path, edits: [{ old_string: "before", new_string: "after" }] }, ctx);
      if (remove) fs.unlinkSync(file_path);
      else {
        fs.writeFileSync(file_path, "external");
        fs.utimesSync(file_path, 1, 1);
      }
      assert.equal((await pending).isError, true);
      if (remove) assert.equal(fs.existsSync(file_path), false);
      else assert.equal(fs.readFileSync(file_path, "utf8"), "external");
    }
  }));

test("MultiEdit applies ordered changes once, checks the final syntax and leaves a failed batch untouched", () =>
  withDir(async (dir, ctx) => {
    const file_path = "a.json";
    const file = path.join(dir, file_path);
    fs.writeFileSync(file, "[1,1]");
    const first = { old_string: "1", new_string: "x", replace_all: true };
    const run = (old_string: string, new_string: string) => MultiEdit.run({ file_path, edits: [first, { old_string, new_string }] }, ctx);
    assert.ok((await run("missing", "2")).isError);
    assert.equal(fs.readFileSync(file, "utf8"), "[1,1]");
    assert.equal(ctx.reads.has(file), false);
    const ok = await run("x,x", "2,3");
    assert.equal(ok.isError, undefined);
    assert.match(ok.text, /3 replacements\)$/);
    assert.equal(fs.readFileSync(file, "utf8"), "[2,3]");
    assert.ok(ctx.reads.has(file));
    const warning = await MultiEdit.run({ file_path, edits: [{ old_string: ",", new_string: " " }] }, ctx);
    assert.equal(warning.isError, undefined);
    assert.match(warning.text, /Syntax warning/);
    assert.equal(fs.readFileSync(file, "utf8"), "[2 3]");
    assert.ok((await MultiEdit.run({ file_path, edits: [{ ...first, file_path: "b" }] }, ctx)).isError);
  }));

test("checkPaths confines and rewrites the MultiEdit file", async () => {
  const { checkPaths } = await import("../src/confine.ts");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-confine-")));
  const agentDir = path.join(root, "agents", "a");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(path.join(root, "knowledge"), { recursive: true });
  const roots = { agentDir, workspaceRoot: root, libraryRoot: path.join(root, "..", "library-x") };
  const check = (file_path: string) => checkPaths("MultiEdit", { file_path, edits: [{ old_string: "a", new_string: "b" }] }, roots);
  assert.ok(check("x.md").ok);
  assert.equal(check("/etc/hosts").ok, false);
  assert.equal(check("workspace/knowledge/p.md").ok, false);
  assert.equal(check("workspace/storage/r.md").updatedInput?.file_path, path.join(root, "storage", "r.md"));
  fs.rmSync(root, { recursive: true, force: true });
});

test("MultiEdit chained replace_all cannot grow a file without bound (FOL-294)", () =>
  withDir(async (dir, ctx) => {
    fs.writeFileSync(path.join(dir, "g.txt"), "x".repeat(1000));
    await Read.run({ file_path: "g.txt" }, ctx);
    const grow = Array.from({ length: 5 }, () => ({ old_string: "x", new_string: "xxxxxxxxxx", replace_all: true }));
    assert.match((await MultiEdit.run({ file_path: "g.txt", edits: grow }, ctx)).text, /^nothing was changed: .*would grow past 16 MB/);
    assert.equal(fs.readFileSync(path.join(dir, "g.txt"), "utf8").length, 1000);
  }));

test("Edit without a Read, after Codex's review: a refused one never counts as a Read, overlaps are not 'once', a FIFO is never opened", () =>
  withDir(async (dir, ctx) => {
    // 1. A batch refused on a later replacement leaves no Read. A syntax warning records the successful write.
    fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n");
    fs.writeFileSync(path.join(dir, "b.txt"), "beta\n");
    const bad = await MultiEdit.run({ file_path: "a.txt", edits: [{ old_string: "alpha", new_string: "A" }, { old_string: "gamma", new_string: "G" }] }, ctx);
    assert.match(bad.text, /nothing was changed/);
    assert.equal(ctx.reads.has(path.join(dir, "a.txt")), false, "a failed batch leaves no read behind");
    assert.match((await Write.run({ file_path: "a.txt", content: "overwritten" }, ctx)).text, /has not been read/);
    fs.writeFileSync(path.join(dir, "j.json"), '{"a": 1}\n');
    const broke = await Edit.run({ file_path: "j.json", old_string: '"a": 1', new_string: '"a" 1' }, ctx);
    assert.equal(broke.isError, undefined);
    assert.match(broke.text, /Syntax warning/);
    assert.equal(ctx.reads.has(path.join(dir, "j.json")), true);
    // 2. "aa" starts twice in "aaa": not once, refused without a Read.
    fs.writeFileSync(path.join(dir, "o.txt"), "aaa\n");
    assert.match((await Edit.run({ file_path: "o.txt", old_string: "aa", new_string: "b" }, ctx)).text, /has not been read/);
    assert.match((await MultiEdit.run({ file_path: "o.txt", edits: [{ old_string: "aa", new_string: "b" }] }, ctx)).text, /nothing was changed/);
    assert.equal(fs.readFileSync(path.join(dir, "o.txt"), "utf8"), "aaa\n");
    // 3. A FIFO is refused before it is opened (a read of one with no writer would block).
    if (process.platform !== "win32") {
      const { execFileSync } = await import("node:child_process");
      execFileSync("mkfifo", [path.join(dir, "pipe")]);
      assert.match((await Edit.run({ file_path: "pipe", old_string: "x", new_string: "y" }, ctx)).text, /not a regular file/);
      assert.match((await MultiEdit.run({ file_path: "pipe", edits: [{ old_string: "x", new_string: "y" }] }, ctx)).text, /not a regular file/);
    }
    // A written one does count: a second change needs no Read.
    assert.equal((await Edit.run({ file_path: "b.txt", old_string: "beta", new_string: "BETA" }, ctx)).isError, undefined);
    assert.equal(ctx.reads.has(path.join(dir, "b.txt")), true);
  }));

test("Grep includes hidden files and directories with and without type filters", () =>
  withDir(async (dir, ctx) => {
    fs.mkdirSync(path.join(dir, ".config"));
    for (const type of ["js", "json"]) {
      const file = path.join(dir, ".config", ".eslintrc." + type);
      fs.writeFileSync(file, "needle");
      for (const filter of [{}, { type }, { glob: "*." + type }]) {
        const result = await Grep.run({ pattern: "needle", ...filter }, ctx);
        assert.ok(result.text.includes(file), result.text);
      }
    }
  }));

test("Glob descends through a trailing double star", () =>
  withDir(async (dir, ctx) => {
    const file = path.join(dir, "templates/hello/AGENTS.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
    assert.equal((await Glob.run({ pattern: "templates/**" }, ctx)).text, file);
  }));

test("Glob does not spend its traversal budget outside a fixed prefix", async t =>
  withDir(async (dir, ctx) => {
    const target = path.join(dir, "storage/jobs/abc/raw.mp4");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "");
    fs.mkdirSync(path.join(dir, "unrelated"));
    const reads = t.mock.method(fs, "readdirSync");
    assert.equal((await Glob.run({ pattern: "storage/jobs/abc/raw.mp4" }, ctx)).text, target);
    assert.equal(reads.mock.callCount(), 0);
    for (const pattern of ["storage/jobs/abc/*.mp4", "storage/./jobs/**/*.mp4"]) {
      assert.equal((await Glob.run({ pattern }, ctx)).text, target);
    }
    assert.ok(!reads.mock.calls.some(c => c.arguments[0] === path.join(dir, "unrelated")));
  }));

test("Read pages selects staged PDF text by inclusive one-based ranges", () =>
  withDir(async (dir, ctx) => {
    const file_path = path.join(dir, "notes.pdf");
    fs.writeFileSync(file_path, "%PDF-1.4\n");
    fs.writeFileSync(file_path + ".txt", Array.from({ length: 22 }, (_, i) => "text " + (i + 1)).join("\f") + "\f\n");
    const read = (pages: string) => Read.run({ file_path, pages }, ctx);
    for (const pages of ["", "0", "2-1", "1-21", "2,3", "1-", "2.5"]) assert.ok((await read(pages)).isError, pages);
    assert.equal(ctx.reads.size, 0);
    assert.equal((await read("3")).text, "[Page 3]\ntext 3");
    assert.equal((await read("2-3")).text, "[Page 2]\ntext 2\n\n[Page 3]\ntext 3");
    assert.equal((await read("2-21")).text.match(/\[Page /g)?.length, 20);
    assert.ok((await Read.run({ file_path: file_path + ".txt", pages: "1" }, ctx)).isError);
    ctx.canReadOpened = f => f !== file_path + ".txt";
    assert.doesNotMatch((await read("2")).text, /text 2/);
  }));

test("Read refused for lack of context does not authorize Write", () =>
  withDir(async (dir, ctx) => {
    const file_path = path.join(dir, "notes.md");
    fs.writeFileSync(file_path, "original");
    ctx.largeReadChars = 0;
    assert.equal((await Read.run({ file_path, allow_large: true }, ctx)).isError, true);
    assert.equal(ctx.reads.has(file_path), false);
    assert.ok(!ctx.readHashes?.has(file_path));
    assert.match((await Write.run({ file_path, content: "replacement" }, ctx)).text, /has not been read/);
  }));

test("Read allow_large lifts line, row and result limits within the context budget", () =>
  withDir(async (dir, ctx) => {
    const file_path = path.join(dir, "long");
    const long = "x".repeat(RESULT_CAP + 100);
    fs.writeFileSync(file_path, long + "\n" + "a\n".repeat(2100));
    assert.match((await Read.run({ file_path }, ctx)).text, /line cut.*[\s\S]*pass offset: 2001/);
    const read = (extra = {}) => Read.run({ file_path, allow_large: true, ...extra }, ctx);
    const whole = (await read()).text;
    assert.ok(whole.startsWith("1\t" + long + "\n"));
    assert.ok(whole.endsWith("2101\ta"));
    assert.match((await read({ offset: 2, limit: 2 })).text, /^2\ta\n3\ta\n\n\[lines 2–3/);
    ctx.largeReadChars = 500;
    assert.match((await read()).text, /characters cut/);
    assert.match((await read({ offset: 2 })).text, /pass offset/);
  }));

test("Grep context aliases -C and -o pages individual non-empty matches", () =>
  withDir(async (dir, ctx) => {
    const file = path.join(dir, "parts");
    fs.writeFileSync(file, "before\nx Ab ab y\nafter\n");
    const search = async (args: Record<string, unknown>) =>
      (await Grep.run({ pattern: "ab", "-i": true, output_mode: "content", ...args }, ctx)).text.replaceAll(file, "");
    assert.equal(await search({ context: 1 }), await search({ "-C": 1 }));
    assert.equal(await search({ "-o": true, context: 1 }), "-1-before\n:2:Ab\n:2:ab\n-3-after");
    assert.equal(await search({ "-o": true, "-n": false, offset: 1, head_limit: 1 }), ":ab");
    assert.equal(await search({ "-o": true, pattern: "^|ab" }), ":2:Ab\n:2:ab");
    assert.match(await search({ "-o": true, pattern: "^" }), /^No matches/);
    assert.equal(await search({ "-o": true, multiline: true, pattern: "y.af" }), ":2:y\n:3:af");
    assert.equal(await search({ "-o": true, output_mode: "count" }), ":1");
    assert.equal(await search({ "-o": true, output_mode: "files_with_matches" }), "");
  }));

test("Read and Grep declare SDK input types and required fields", () => {
  for (const [tool, required, types] of [
    [Read, "file_path", { file_path: "string", offset: "number", limit: "number", pages: "string", allow_large: "boolean" }],
    [Grep, "pattern", {
      pattern: "string", path: "string", glob: "string", output_mode: "string", "-B": "number", "-A": "number",
      "-C": "number", context: "number", "-n": "boolean", "-i": "boolean", "-o": "boolean", type: "string",
      head_limit: "number", offset: "number", multiline: "boolean",
    }],
  ] as const) {
    assert.deepEqual(tool.input_schema.required, [required]);
    const props = tool.input_schema.properties as Record<string, { type: string; description: string }>;
    assert.deepEqual(Object.fromEntries(Object.entries(props).map(([k, v]) => [k, v.type])), types);
    assert.ok(Object.values(props).every(v => v.description));
  }
});

test("Grep head_limit zero allows more than the default 250 matches", () =>
  withDir(async (dir, ctx) => {
    fs.writeFileSync(path.join(dir, "a"), "x".repeat(251));
    const result = await Grep.run({ pattern: "x", "-o": true, head_limit: 0, output_mode: "content" }, ctx);
    assert.equal(result.text.split("\n").length, 251);
  }));
