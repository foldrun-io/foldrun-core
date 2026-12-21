// A command's long output kept whole (output-spool.ts; koder-context-plan.md Part 2).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Spool, SPOOL_INLINE_CHARS, SPOOL_PIECE_BYTES, type KeepOutput } from "../src/output-spool.ts";
import { readOptions } from "../src/engine-common.ts";
import { ENGINE_TOOLS, RESULT_CAP, type ToolContext } from "../src/engine-tools.ts";

const made: string[] = [];
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-spool-")));
  made.push(d);
  return d;
}
function keepIn(dir: string): KeepOutput {
  return { dir: path.join(dir, ".cache/results"), name: (f) => path.relative(dir, f), root: dir };
}
const lines = (n: number, make = (i: number) => `line ${i}`) => Array.from({ length: n }, (_, i) => make(i + 1)).join("\n") + "\n";
const keptText = (dir: string, s: Spool) => s.files().map((f) => fs.readFileSync(path.join(dir, f.name), "utf8")).join("");

test("short output is untouched and never written to disk", () => {
  const dir = tmp();
  const s = new Spool(keepIn(dir), "bash");
  s.write("hello\nworld\n");
  s.close();
  assert.equal(s.summary("[exit code 0]"), null);
  assert.equal(s.kept, false);
  assert.equal(fs.existsSync(path.join(dir, ".cache/results")), false);
});

test("long output: every byte kept, error lines first with their numbers, head, tail and where it is", () => {
  const dir = tmp();
  const s = new Spool(keepIn(dir), "bash");
  const whole = lines(4000, (i) => (i === 2000 ? "FAIL tests/a.test.ts > adds" : `ok ${i} something passed here`));
  // In odd-sized chunks, so lines arrive split.
  for (let i = 0; i < whole.length; i += 777) s.write(whole.slice(i, i + 777));
  s.close();
  const out = s.summary("[exit code 1]")!;
  assert.ok(out.startsWith("[exit code 1]"));
  assert.match(out, /  2000: FAIL tests\/a\.test\.ts > adds/);
  assert.match(out, /First 60 lines:\nok 1 something/);
  assert.match(out, /\[lines 61–3920 not shown \(3860 lines\)\]/);
  assert.match(out, /Last 80 lines \(from line 3921\):/);
  assert.match(out, /ok 4000 something passed here/);
  assert.match(out, /4000 lines, \d+ characters — is in `\.cache\/results\/bash-[a-z0-9]+-[0-9a-f]{6}\.1\.txt` \(lines 1–4000\)/);
  assert.equal(keptText(dir, s), whole);
  const mode = fs.statSync(path.join(dir, s.files()[0].name)).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.ok(out.length < RESULT_CAP);
});

test("big output is kept in pieces Grep can read (under 2 MiB each), split at line starts", () => {
  const dir = tmp();
  const s = new Spool(keepIn(dir), "bash");
  const line = "x".repeat(199) + "\n";
  const count = Math.ceil((SPOOL_PIECE_BYTES * 2.5) / line.length);
  for (let i = 0; i < count; i++) s.write(line);
  s.close();
  const files = s.files();
  assert.equal(files.length, 3);
  for (const f of files) {
    const size = fs.statSync(path.join(dir, f.name)).size;
    assert.ok(size <= 2 * 1024 * 1024, `${f.name} is ${size} bytes`);
    assert.equal(size % line.length, 0, "a piece holds whole lines");
  }
  assert.equal(files[0].fromLine, 1);
  assert.equal(files[1].fromLine, files[0].toLine + 1);
  assert.equal(files[2].toLine, count);
  assert.equal(keptText(dir, s).length, count * line.length);
});

test("no folder, or a folder that cannot be written: nothing kept, the caller falls back", () => {
  const none = new Spool(null, "bash");
  none.write(lines(5000));
  none.close();
  assert.equal(none.summary(), null);
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "blocked"), "a file where the folder should be");
  const bad = new Spool({ dir: path.join(dir, "blocked", "results"), name: (f) => f }, "bash");
  bad.write(lines(5000));
  bad.close();
  assert.equal(bad.kept, false);
  assert.equal(bad.summary(), null);
});

test("a line longer than the summary shows is cut there, and kept whole in the file", () => {
  const dir = tmp();
  const s = new Spool(keepIn(dir), "bash");
  const long = lines(25, () => "y".repeat(1500)); // longer than the summary shows, short enough for Read
  s.write(`${long}end\n`);
  s.close();
  const out = s.summary("")!;
  assert.match(out, /y{400} \[… line cut\]/);
  assert.equal(keptText(dir, s), `${long}end\n`);
});

test("odd bytes and carriage returns do not break it", () => {
  const dir = tmp();
  const s = new Spool(keepIn(dir), "bash");
  const whole = lines(3000, (i) => `\u0001ÿ progress ${i}\r`);
  s.write(whole);
  s.close();
  assert.ok(s.summary("")!.includes("progress 3000"));
  assert.equal(keptText(dir, s), whole);
});

test("output that ended before the limit was crossed by a later write is still kept at close", () => {
  const dir = tmp();
  const s = new Spool(keepIn(dir), "bash");
  s.write("z".repeat(SPOOL_INLINE_CHARS + 5)); // no newline yet: one partial line
  s.close();
  assert.equal(s.kept, true);
  assert.equal(keptText(dir, s), "z".repeat(SPOOL_INLINE_CHARS + 5));
});

function ctxFor(dir: string, keep = true): ToolContext {
  return { cwd: dir, env: { PATH: process.env.PATH }, signal: new AbortController().signal, reads: new Map(), groups: new Set(), ...(keep ? { keepOutput: keepIn(dir) } : {}) };
}

test("Bash: a long failing command keeps its whole output, and the failure in the middle is shown", async () => {
  const dir = tmp();
  const r = await ENGINE_TOOLS.Bash.run({ command: "seq 1 10000; echo 'error TS2304: Cannot find name x'; seq 10001 20000; exit 3" }, ctxFor(dir));
  assert.equal(r.isError, true);
  assert.ok(r.text.startsWith("[exit code 3]"), r.text.slice(0, 80));
  assert.match(r.text, /  10001: error TS2304: Cannot find name x/);
  const file = /`(\.cache\/results\/bash-[^`]+\.1\.txt)`/.exec(r.text)![1];
  const kept = fs.readFileSync(path.join(dir, file), "utf8");
  assert.equal(kept.split("\n").length - 1, 20001);
  // Read and Grep reach it.
  const g = await ENGINE_TOOLS.Grep.run({ pattern: "TS2304", path: file, output_mode: "content", "-n": true }, ctxFor(dir));
  assert.match(g.text, /10001/);
});

test("Bash: short output is as it was; with no folder a long one keeps the old head and tail", async () => {
  const dir = tmp();
  assert.equal((await ENGINE_TOOLS.Bash.run({ command: "echo hi" }, ctxFor(dir))).text, "hi");
  const r = await ENGINE_TOOLS.Bash.run({ command: "seq 1 20000" }, ctxFor(dir, false));
  assert.match(r.text, /characters cut/);
  assert.equal(fs.existsSync(path.join(dir, ".cache")), false);
});

test("Bash in the background: the dropped part points at the kept files", async () => {
  const dir = tmp();
  const ctx = ctxFor(dir);
  const start = await ENGINE_TOOLS.Bash.run({ command: "sleep 0.3; seq 1 60000", run_in_background: true }, ctx);
  const id = /job (b\d+)/.exec(start.text)![1];
  let r = await ENGINE_TOOLS.BashJob.run({ job: id, action: "wait", timeout: 10_000 }, ctx);
  for (let i = 0; i < 20 && !/has ended/.test(r.text); i++) r = await ENGINE_TOOLS.BashJob.run({ job: id, action: "wait", timeout: 1000 }, ctx);
  // The notice of what was not shown is the one that points at the files.
  assert.match(r.text, /\[\d+ characters it printed before this are not shown here — its whole output — \d+ lines, \d+ characters — is in `\.cache\/results\/bash-b\d+-/);
  assert.doesNotMatch(r.text, /were dropped — the job keeps only its latest output/);
});

test("Read stops at a whole line and names the next offset exactly", async () => {
  const dir = tmp();
  const row = "w".repeat(1500);
  fs.writeFileSync(path.join(dir, "wide.txt"), lines(100, () => row));
  const r = await ENGINE_TOOLS.Read.run({ file_path: "wide.txt" }, ctxFor(dir));
  const m = /\[lines 1–(\d+) of 100; pass offset: (\d+) for more\]/.exec(r.text)!;
  assert.equal(Number(m[2]), Number(m[1]) + 1);
  assert.doesNotMatch(r.text, /characters cut/);
  const shownRows = r.text.split("\n").filter((l) => /^\d+\t/.test(l));
  assert.equal(shownRows.length, Number(m[1]));
  assert.equal(shownRows.at(-1), `${m[1]}\t${row}`);
});

test("a link where the folder goes is refused: nothing is written through it", () => {
  const dir = tmp();
  const outside = tmp();
  fs.mkdirSync(path.join(dir, ".cache"));
  fs.symlinkSync(outside, path.join(dir, ".cache/results"));
  const s = new Spool({ ...keepIn(dir), root: dir }, "bash");
  s.write(lines(5000));
  s.close();
  assert.equal(s.kept, false);
  assert.deepEqual(fs.readdirSync(outside), []);
  // A link higher up, too: no folder is made through it.
  const dir2 = tmp();
  fs.symlinkSync(outside, path.join(dir2, ".cache"));
  const s2 = new Spool({ ...keepIn(dir2), root: dir2 }, "bash");
  s2.write(lines(5000));
  s2.close();
  assert.equal(s2.kept, false);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("a line that never ends: memory bounded, line numbers stay the output's own, pieces stay under 2 MiB", () => {
  const dir = tmp();
  const s = new Spool(keepIn(dir), "bash");
  s.write("first\n");
  const chunk = "é".repeat(100_000); // 200 kB a chunk, two bytes a character
  for (let i = 0; i < 25; i++) s.write(chunk);
  s.write("\nlast\n");
  s.close();
  const files = s.files();
  assert.ok(files.length >= 2);
  for (const f of files) assert.ok(fs.statSync(path.join(dir, f.name)).size <= SPOOL_PIECE_BYTES);
  assert.equal(keptText(dir, s), `first\n${chunk.repeat(25)}\nlast\n`);
  // Read cannot page a 2.5 MB line: no summary (the caller shows its own view and names these files).
  assert.equal(s.pageable, false);
  assert.equal(s.summary(""), null);
  assert.match(s.where(), /3 lines/);
});

test("sync writes ended lines only: the open line waits for its end, and nothing is doubled", () => {
  const dir = tmp();
  const s = new Spool(keepIn(dir), "bash");
  s.write(lines(5000));
  s.write("half a li");
  s.sync();
  assert.equal(keptText(dir, s), lines(5000));
  s.write("ne\nmore\n");
  s.close();
  assert.equal(keptText(dir, s), lines(5000) + "half a line\nmore\n");
});

test("files the host's read policy refuses: the old view, no pointer", async () => {
  const dir = tmp();
  const ctx = { ...ctxFor(dir), canReadOpened: () => false };
  const r = await ENGINE_TOOLS.Bash.run({ command: "seq 1 20000" }, ctx);
  assert.match(r.text, /characters cut/);
  assert.doesNotMatch(r.text, /\.cache\/results/);
});

test("the summary holds clipped lines only, however long the error lines are", () => {
  const dir = tmp();
  const s = new Spool(keepIn(dir), "bash");
  for (let i = 0; i < 200; i++) s.write(`error ${"q".repeat(1900)}\n`);
  s.close();
  const out = s.summary("")!;
  assert.ok(out.length < RESULT_CAP * 4, `${out.length}`);
  assert.doesNotMatch(out, /q{401}/);
});

test("Bash: a character split across chunks stays whole", async () => {
  const dir = tmp();
  const r = await ENGINE_TOOLS.Bash.run({ command: "printf '\\xc3'; sleep 0.1; printf '\\xa9\\n'" }, ctxFor(dir));
  assert.equal(r.text, "é");
});

test("a root that is not there is not made through a link: nothing kept", () => {
  const dir = tmp();
  const out = path.join(dir, "not-yet", "results");
  const s = new Spool({ dir: out, name: (f) => f, root: out }, "bash");
  s.write(lines(5000));
  s.close();
  assert.equal(s.kept, false);
  assert.equal(fs.existsSync(out), false);
});

test("a `.cache` linked elsewhere inside the root is refused too (the files would land where they are copied back)", () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "outputs"));
  fs.symlinkSync(path.join(dir, "outputs"), path.join(dir, ".cache"));
  const s = new Spool({ ...keepIn(dir), root: dir }, "bash");
  s.write(lines(5000));
  s.close();
  assert.equal(s.kept, false);
  assert.deepEqual(fs.readdirSync(path.join(dir, "outputs")), []);
});

test("bytes that are not UTF-8 are said to be kept as �", async () => {
  const dir = tmp();
  const r = await ENGINE_TOOLS.Bash.run({ command: "seq 1 10000; printf '\\xff\\n'" }, ctxFor(dir));
  assert.match(r.text, /may stand for bytes that were not UTF-8/);
});

test("output Read cannot page (a NUL, a very long line) keeps the old view and says where the files are", async () => {
  const dir = tmp();
  const r = await ENGINE_TOOLS.Bash.run({ command: "seq 1 20000 | tr '\\n' '\\0'" }, ctxFor(dir));
  assert.match(r.text, /characters cut/);
  assert.match(r.text, /too long, or it holds NUL bytes/);
  assert.match(r.text, /`\.cache\/results\/bash-/);
  const s = new Spool(keepIn(dir), "bash");
  s.write("x".repeat(40_000) + "\n");
  s.close();
  assert.equal(s.kept, true);
  assert.equal(s.pageable, false);
  assert.equal(s.summary(""), null);
});

test("the engine keeps output only for a step that can read it back", () => {
  const base = { model: "m", engineHostShell: true, keepOutputDir: "/tmp/k" };
  assert.equal(readOptions({ ...base, tools: ["Bash"] }).keepOutputDir, undefined);
  assert.equal(readOptions({ ...base, tools: ["Bash", "Grep"] }).keepOutputDir, undefined);
  assert.equal(readOptions({ ...base, tools: ["Bash", "Read"] }).keepOutputDir, "/tmp/k");
});

test("a root moved since the host took its real path is refused", () => {
  const dir = tmp();
  const other = tmp();
  const s = new Spool({ ...keepIn(dir), rootReal: other }, "bash");
  s.write(lines(5000));
  s.close();
  assert.equal(s.kept, false);
});

test("the step's budget is shared: a spool past it keeps nothing more", () => {
  const dir = tmp();
  const used = { bytes: 200 * 1024 * 1024 - 10 };
  const s = new Spool({ ...keepIn(dir), used }, "bash");
  s.write(lines(5000));
  s.close();
  assert.equal(s.truncated, true);
  assert.match(s.where(), /for the agent's whole run\)/);
});

test("the step's room spent before a spill: no empty file, the caller's own view", () => {
  const dir = tmp();
  const s = new Spool({ ...keepIn(dir), used: { bytes: 200 * 1024 * 1024 } }, "bash");
  s.write(lines(5000));
  s.close();
  assert.equal(s.kept, false);
  assert.equal(s.summary(""), null);
});

test("a short line synced while a job runs stays pageable; a marker past the shown part still counts", () => {
  const dir = tmp();
  const s = new Spool(keepIn(dir), "bash");
  s.write(lines(5000));
  s.write("short");
  s.sync();
  s.write(" line\n");
  assert.ok(keptText(dir, s).length > 0);
  s.write(`${"t".repeat(1000)} FAILED\n`);
  s.close();
  assert.equal(s.pageable, true);
  assert.match(s.summary("")!, /  5002: t{400} \[… line cut\]/);
});

test("a kept file a command removed: the old view, not a pointer to nothing", async () => {
  const dir = tmp();
  const r = await ENGINE_TOOLS.Bash.run({ command: "seq 1 20000; sleep 0.1; rm -rf .cache" }, ctxFor(dir));
  assert.match(r.text, /characters cut/);
  assert.doesNotMatch(r.text, /\.cache\/results/);
});

test("a job's long open line is on disk when polled", () => {
  const dir = tmp();
  const s = new Spool(keepIn(dir), "bash");
  s.write("v".repeat(100_000));
  s.sync();
  assert.equal(keptText(dir, s), "v".repeat(100_000));
  s.close();
  assert.equal(keptText(dir, s), "v".repeat(100_000));
});

test("a kept file cut in place is not pointed at", () => {
  const dir = tmp();
  const s = new Spool(keepIn(dir), "bash");
  s.write(lines(5000));
  s.close();
  assert.equal(s.intact(), true);
  fs.truncateSync(path.join(dir, s.files()[0].name), 0);
  assert.equal(s.intact(), false);
});

test("a word split across chunks is judged whole", () => {
  const dir = tmp();
  const s = new Spool(keepIn(dir), "bash");
  s.write(lines(5000));
  s.write("errors");
  s.write("Count=0\n");
  s.write("error");
  s.write("less\n");
  s.write("build ");
  s.write("failed\n");
  s.close();
  const out = s.summary("")!;
  assert.doesNotMatch(out, /5001: errorsCount/);
  assert.doesNotMatch(out, /5002: errorless/);
  assert.match(out, /5003: build failed/);
});

test("a summary of wide lines stays under the cap by whole rows, the ranges and the pointer whole", () => {
  const dir = tmp();
  const s = new Spool(keepIn(dir), "bash");
  s.write(lines(300, (i) => `${i} ${"w".repeat(1500)}`));
  s.close();
  const out = s.summary("[exit code 0]")!;
  assert.ok(out.length <= 28_000, `${out.length}`);
  assert.match(out, /^\[exit code 0\]\n\[The whole output — 300 lines/);
  const m = /First (\d+) lines:[\s\S]*\[lines (\d+)–(\d+) not shown \((\d+) lines\)\][\s\S]*Last (\d+) lines \(from line (\d+)\):/.exec(out)!;
  assert.equal(Number(m[2]), Number(m[1]) + 1);
  assert.equal(Number(m[6]), Number(m[3]) + 1);
  assert.equal(Number(m[6]) + Number(m[5]) - 1, 300);
  assert.match(out, /\n300 w{396} \[… line cut\]$/);
});
