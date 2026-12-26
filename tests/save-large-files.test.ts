// A run's large files are saved to the store, checked for secrets and brought
// back a piece at a time: the memory taken does not grow with the file
// (24 Dec 2026: five files of 240 MB took 820 MB).
//
//   node --test tests/save-large-files.test.ts

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { secretInBytes, secretInFile } from "../src/capture.ts";
import { blobPath, getFile, harvestFiles, storageBaseline } from "../src/storage.ts";
import { workspaceDir } from "../src/store.ts";

const T = "default", W = "demo", MB = 1024 * 1024;
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-save-large-"));
  process.env.FOLDRUN_DATA = path.join(root, "data");
  delete process.env.FOLDRUN_STORAGE_DRIVER;
  fs.mkdirSync(path.join(workspaceDir(T, W), "storage"), { recursive: true });
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.FOLDRUN_DATA;
});
const at = (rel: string) => path.join(workspaceDir(T, W), "storage", rel);

const KEY = "tok-" + "Q8z1Lm4Pw7Rt2Kx9";
const list: [string, string][] = [[KEY, "CRM_TOKEN"], ["4821", "PIN"], ["7310", "DOOR"]];

test("the secret check of a file answers as the one of its bytes, wherever the secret falls across the pieces", async () => {
  const file = path.join(root, "f");
  const both = async (b: Buffer, want: RegExp | null, what: string) => {
    fs.writeFileSync(file, b);
    const got = await secretInFile(file, list);
    assert.equal(got, await secretInBytes(b, list), what);
    if (want) assert.match(got ?? "none", want, what); else assert.equal(got, null, what);
  };
  // Around the end of the first piece (1 MB), one byte at a time.
  for (let shift = -24; shift <= 4; shift += 2) {
    const text = "é" + "x".repeat(MB - 3 + shift) + " ";
    await both(Buffer.from(`${text}${KEY} end`), /CRM_TOKEN/, `long value at ${shift}`);
    await both(Buffer.from(`${text}4821 end`), /PIN/, `short value at ${shift}`);
    await both(Buffer.from(`${text}948213 end`), null, `a longer number at ${shift}`);
    await both(Buffer.from(`${text}10:4821 end`), null, `a time at ${shift}`);
    await both(Buffer.from(`${text}${"-----BEGIN RSA PRIV"}ATE KEY-----\nMII`), /private key/, `a key's first line at ${shift}`);
  }
  for (const be of [false, true]) {
    const wide = (s: string) => { const b = Buffer.from("\ufeff" + s, "utf16le"); return be ? b.swap16() : b; };
    for (const shift of [-24, -5, -1, 0, 1]) {
      await both(wide("x".repeat(MB / 2 + shift) + ` ${KEY} `), /CRM_TOKEN/, `UTF-16 long at ${shift}`);
      await both(wide("x".repeat(MB / 2 + shift) + " 4821 "), /PIN/, `UTF-16 short at ${shift}`);
    }
  }
  // The first of the list is named, though the other one comes megabytes earlier.
  await both(Buffer.from("7310 " + "x".repeat(3 * MB) + " 4821"), /PIN/, "order");
  await both(Buffer.concat([Buffer.from(" 4821 "), Buffer.alloc(2 * MB)]), null, "a short value in a binary file");
  await both(Buffer.alloc(0), null, "empty");
});

test("a large file is saved whole, with its mark; a changed one keeps its rules", async (t) => {
  // A temporary folder of this test's own, to see that nothing is left in it.
  const tmp = path.join(root, "tmp"), prev = process.env.TMPDIR;
  fs.mkdirSync(tmp);
  process.env.TMPDIR = tmp;
  t.after(() => { if (prev === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prev; });
  const clean = crypto.randomBytes(9 * MB);
  const holds = Buffer.concat([crypto.randomBytes(9 * MB), Buffer.from(KEY)]);
  fs.writeFileSync(at("clean.bin"), clean);
  fs.writeFileSync(at("holds.bin"), holds);
  const opts = { check: async () => assert.fail("a large file is never handed over whole"), checkFile: (f: string) => secretInFile(f, list) };
  const r = await harvestFiles(T, W, "run:r1", { ...opts, changedFrom: {} });
  assert.deepEqual([r.saved.sort(), r.errors, r.marked], [["clean.bin", "holds.bin"], [], [{ path: "holds.bin", why: "it holds the secret CRM_TOKEN" }]]);
  assert.equal(getFile(T, W, "clean.bin")?.sha, sha(clean));
  assert.equal(sha(fs.readFileSync(blobPath(T, W, sha(holds)))), sha(holds));
  // Nothing changed: nothing saved. A caller with only `check` still has it asked.
  assert.deepEqual((await harvestFiles(T, W, "run:r2", { ...opts, changedFrom: storageBaseline(T, W) })).saved, []);
  fs.appendFileSync(at("clean.bin"), "more");
  let asked = 0;
  const r3 = await harvestFiles(T, W, "run:r3", { check: async (b) => { asked = b.length; return null; }, changedFrom: storageBaseline(T, W) });
  assert.deepEqual(r3.saved, ["clean.bin"]);
  assert.equal(asked, clean.length + 4);
  assert.deepEqual(fs.readdirSync(tmp), [], "its own copies are gone");
});

test("a large file written again while it is being saved: what is stored is what was checked", async () => {
  const first = crypto.randomBytes(9 * MB), second = crypto.randomBytes(9 * MB);
  fs.writeFileSync(at("v.bin"), first);
  const r = await harvestFiles(T, W, "run:r1", { changedFrom: {}, checkFile: async (f) => { fs.writeFileSync(at("v.bin"), second); assert.equal(sha(fs.readFileSync(f)), sha(first)); return null; } });
  assert.deepEqual(r.errors, []);
  assert.equal(getFile(T, W, "v.bin")?.sha, sha(first));
  assert.equal(sha(fs.readFileSync(blobPath(T, W, sha(first)))), sha(first));
  // The later version is work still: the next save takes it.
  assert.deepEqual((await harvestFiles(T, W, "run:r1", { changedFrom: { "v.bin": sha(first) } })).saved, ["v.bin"]);
  assert.equal(getFile(T, W, "v.bin")?.sha, sha(second));
});

test("two runs saving the same large file at once: both succeed, the mark stays, the blob is whole and ours", async () => {
  for (let i = 0; i < 4; i++) {
    const bytes = Buffer.concat([crypto.randomBytes(9 * MB), Buffer.from(KEY)]), name = `both-${i}.bin`;
    fs.writeFileSync(at(name), bytes);
    fs.chmodSync(at(name), 0o400);
    const changedFrom = storageBaseline(T, W);
    // Only one of them knows the secret.
    const [a, b] = await Promise.all([
      harvestFiles(T, W, "run:a", { changedFrom, checkFile: async () => null }),
      harvestFiles(T, W, "run:b", { changedFrom, checkFile: (f) => secretInFile(f, list) }),
    ]);
    assert.deepEqual([a.errors, b.errors], [[], []], `round ${i}`);
    assert.match(getFile(T, W, name)?.secret ?? "none", /CRM_TOKEN/, `round ${i}: the mark stays`);
    const blob = blobPath(T, W, sha(bytes));
    assert.equal(sha(fs.readFileSync(blob)), sha(bytes));
    assert.equal(fs.statSync(blob).mode & 0o777, 0o644);
    assert.deepEqual(fs.readdirSync(path.dirname(blob)).filter((n) => n.endsWith(".tmp")), []);
  }
});

test("on S3: large files go up and come back intact, and the memory taken stays under a limit", async (t) => {
  // Keeps objects on disk and checks the signed hash, as S3 does.
  const store = path.join(root, "bucket");
  fs.mkdirSync(store);
  let refuse = "";
  const server = http.createServer(async (req, res) => {
    const file = path.join(store, encodeURIComponent(req.url!.split("?")[0]));
    if (req.method === "PUT") {
      const hash = crypto.createHash("sha256");
      const out = fs.createWriteStream(file + ".up");
      for await (const c of req) { hash.update(c); if (!out.write(c)) await new Promise((ok) => out.once("drain", ok)); }
      await new Promise((ok) => out.end(ok));
      if (hash.digest("hex") !== req.headers["x-amz-content-sha256"]) { refuse = "hash"; res.statusCode = 400; return res.end("XAmzContentSHA256Mismatch"); }
      fs.renameSync(file + ".up", file);
      return res.end();
    }
    if (!fs.existsSync(file)) { res.statusCode = 404; return res.end(); }
    res.setHeader("content-length", fs.statSync(file).size);
    if (req.method === "HEAD") { res.setHeader("etag", '"x"'); return res.end(); }
    fs.createReadStream(file).pipe(res);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const src = (f: string) => JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../src", f)).href);
  const script = path.join(root, "child.mjs");
  fs.writeFileSync(script, `
    import fs from "node:fs";
    import { harvestFiles, materializeFiles } from ${src("storage.ts")};
    import { secretInFile } from ${src("capture.ts")};
    const peak = () => process.resourceUsage().maxRSS / 1024;
    const before = peak();
    const saved = await harvestFiles("default", "demo", "run:r1", { changedFrom: JSON.parse(process.env.CHANGED_FROM), maxFirst: true, checkFile: (f) => secretInFile(f, [["${KEY}", "K"]]) });
    const up = peak();
    for (let i = 0; i < 3; i++) fs.rmSync(${JSON.stringify(at(""))} + "/" + i + ".bin");
    const brought = await materializeFiles("default", "demo");
    console.log(JSON.stringify({ saved, brought, up: Math.round(up - before), down: Math.round(peak() - before) }));
  `);
  // The least of up to three tries: a busy machine adds to the peak (193 MB once, 119 to 133 alone), and code that
  // holds whole files is over in every one.
  let least = Infinity;
  for (let round = 0; round < 3 && least >= 180; round++) {
    const changedFrom = storageBaseline(T, W);
    for (let i = 0; i < 3; i++) { fs.writeFileSync(at(`${i}.bin`), crypto.randomBytes(MB)); fs.truncateSync(at(`${i}.bin`), 70 * MB + i); }
    const want = [0, 1, 2].map((i) => sha(fs.readFileSync(at(`${i}.bin`))));
    const child = spawn(process.execPath, ["--no-warnings", script], { env: { ...process.env, NODE_OPTIONS: "", CHANGED_FROM: JSON.stringify(changedFrom), FOLDRUN_STORAGE_DRIVER: "s3", FOLDRUN_S3_ENDPOINT: `http://127.0.0.1:${port}`, FOLDRUN_S3_BUCKET: "b", FOLDRUN_S3_ACCESS_KEY_ID: "a", FOLDRUN_S3_SECRET_ACCESS_KEY: "s", FOLDRUN_S3_PATH_STYLE: "true" } });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    assert.equal(await new Promise((ok) => child.on("close", ok)), 0, err);
    const got = JSON.parse(out.trim().split("\n").at(-1)!);
    t.diagnostic(`peak memory over the start: ${got.up} MB saving, ${got.down} MB with bringing back`);
    assert.deepEqual([got.saved.errors, got.saved.saved.length, got.brought.length, refuse], [[], 3, 3, ""]);
    assert.deepEqual([0, 1, 2].map((i) => sha(fs.readFileSync(at(`${i}.bin`)))), want);
    least = Math.min(least, got.down);
  }
  assert.ok(least < 180, `3 files of 70 MB took ${least} MB more memory, over 180`);
});
