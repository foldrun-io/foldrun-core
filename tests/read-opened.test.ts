// FOL-504: the caller's canReadOpened is asked about the file as it was
// opened — by its device and inode — so a path swapped between the caller's
// check and core's open (a hard link to a protected file) is refused.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { ENGINE_TOOLS, READ_IMAGE_BYTES, readChecked, type OpenedIdentity, type ToolContext } from "../src/engine-tools.ts";
import { readOptions } from "../src/engine-common.ts";
import { foldrunQuery } from "../src/engine-loop.ts";

const { Read, Grep } = ENGINE_TOOLS;

function withDir(body: (dir: string, ctx: ToolContext) => Promise<void>) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-read-opened-")));
  const ctx: ToolContext = { cwd: dir, env: { PATH: process.env.PATH }, signal: new AbortController().signal, reads: new Map(), groups: new Set() };
  return body(dir, ctx).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

/** A hook that refuses the file `file` is now, by its inode. */
function refusing(file: string) {
  const ino = fs.statSync(file, { bigint: true }).ino;
  return (_f: string, st: OpenedIdentity) => st.ino !== ino;
}

test("Read refuses a file the hook rejects by inode, through any name, and reads the others", () =>
  withDir(async (dir, ctx) => {
    const secret = path.join(dir, "secret.txt");
    fs.writeFileSync(secret, "the key\n");
    fs.writeFileSync(path.join(dir, "ok.txt"), "fine\n");
    // A hard link: another name, the same inode — what a swap would put at a checked path.
    fs.linkSync(secret, path.join(dir, "innocent.txt"));
    ctx.canReadOpened = refusing(secret);
    for (const name of ["secret.txt", "innocent.txt"]) {
      const r = await Read.run({ file_path: name }, ctx);
      assert.equal(r.isError, true);
      assert.match(r.text, /may not be read: it is refused by the caller/);
      assert.doesNotMatch(r.text, /the key/);
      assert.equal(ctx.reads.has(path.join(dir, name)), false);
    }
    assert.equal((await Read.run({ file_path: "ok.txt" }, ctx)).text, "1\tfine");
    // Bounded reads (Symbols) ask too.
    assert.match(String(await readChecked(ctx, secret, 100)), /refused by the caller/);
  }));

test("the hook sees the inode of the file actually opened, with its link count", () =>
  withDir(async (dir, ctx) => {
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "hello\n");
    fs.linkSync(file, path.join(dir, "b.txt"));
    const asked: { file: string; st: OpenedIdentity }[] = [];
    ctx.canReadOpened = (f, st) => (asked.push({ file: f, st }), true);
    const got = await readChecked(ctx, file);
    assert.equal(Buffer.isBuffer(got) && got.toString(), "hello\n");
    const real = fs.statSync(file, { bigint: true });
    assert.equal(asked.length, 1);
    assert.equal(asked[0].file, file);
    assert.equal(asked[0].st.ino, real.ino);
    assert.equal(asked[0].st.ino, BigInt(fs.statSync(file).ino));
    assert.equal(asked[0].st.dev, real.dev);
    assert.equal(asked[0].st.nlink, 2n);
  }));

test("Grep without a sandbox drops a rejected file's lines and count and keeps the others", () =>
  withDir(async (dir, ctx) => {
    fs.writeFileSync(path.join(dir, "a.txt"), "alpha one\nalpha two\n");
    fs.writeFileSync(path.join(dir, "b.txt"), "alpha three\n");
    fs.writeFileSync(path.join(dir, "secret.txt"), "alpha key\nalpha key2\nalpha key3\n");
    const a = path.join(dir, "a.txt");
    const b = path.join(dir, "b.txt");
    const before = {
      files: (await Grep.run({ pattern: "alpha" }, ctx)).text,
      content: (await Grep.run({ pattern: "alpha", output_mode: "content", head_limit: 1 }, ctx)).text,
      count: (await Grep.run({ pattern: "alpha", output_mode: "count" }, ctx)).text,
    };
    ctx.canReadOpened = refusing(path.join(dir, "secret.txt"));
    assert.equal((await Grep.run({ pattern: "alpha" }, ctx)).text, `${a}\n${b}`);
    const content = (await Grep.run({ pattern: "alpha", output_mode: "content" }, ctx)).text;
    assert.equal(content, `${a}:1:alpha one\n${a}:2:alpha two\n${b}:1:alpha three`);
    // The "more not shown" count is over accepted files only: 3, not 6.
    const cut = (await Grep.run({ pattern: "alpha", output_mode: "content", head_limit: 1 }, ctx)).text;
    assert.match(cut, /\[2 more not shown/);
    assert.equal((await Grep.run({ pattern: "alpha", output_mode: "count" }, ctx)).text, `${a}:2\n${b}:1`);
    assert.match((await Grep.run({ pattern: "key" }, ctx)).text, /^No matches/);
    // No hook: the results are as they were.
    delete ctx.canReadOpened;
    assert.equal((await Grep.run({ pattern: "alpha" }, ctx)).text, before.files);
    assert.match(before.files, /secret\.txt/);
    assert.match(before.content, /\[5 more not shown/);
    assert.equal((await Grep.run({ pattern: "alpha", output_mode: "count" }, ctx)).text, before.count);
  }));

test("no hook: Read and readChecked are unchanged", () =>
  withDir(async (dir, ctx) => {
    fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\n");
    assert.equal((await Read.run({ file_path: "a.txt" }, ctx)).text, "1\tone\n2\ttwo");
    const got = await readChecked(ctx, path.join(dir, "a.txt"));
    assert.equal(Buffer.isBuffer(got) && got.toString(), "one\ntwo\n");
    const head = await readChecked(ctx, path.join(dir, "a.txt"), 3);
    assert.equal(Buffer.isBuffer(head) && head.toString(), "one");
  }));

// Codex, round 2 (P1): the hook given to the engine's public entry reaches the tools.
test("readOptions keeps canReadOpened, and the loop asks it for Read and Grep", async () => {
  const hook = () => true;
  assert.equal(readOptions({ model: "m", tools: ["Read"], canReadOpened: hook }).canReadOpened, hook);
  assert.equal(readOptions({ model: "m", tools: ["Read"], canReadOpened: "no" }).canReadOpened, undefined);

  await withDir(async (dir) => {
    const secret = path.join(dir, "secret.txt");
    fs.writeFileSync(secret, "alpha key\n");
    fs.writeFileSync(path.join(dir, "ok.txt"), "alpha fine\n");
    const ino = fs.statSync(secret, { bigint: true }).ino;
    const asked: string[] = [];
    const canReadOpened = (f: string, st: OpenedIdentity) => (asked.push(f), st.ino !== ino);
    // A model that asks for Read of the refused file and a Grep, then ends.
    const bodies: any[] = [];
    let n = 0;
    // The loop's own fetch, answered here: no port to listen on, so the test runs in any sandbox.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      bodies.push(JSON.parse(String(init?.body)));
      const turn = n++;
      let sse = "";
      const send = (ev: Record<string, unknown>) => (sse += `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      send({ type: "message_start", message: { id: `msg_${turn}`, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } });
      const uses = turn === 0 ? [{ id: "r", name: "Read", input: { file_path: "secret.txt" } }, { id: "g", name: "Grep", input: { pattern: "alpha" } }] : [];
      uses.forEach((u, index) => {
        send({ type: "content_block_start", index, content_block: { type: "tool_use", id: u.id, name: u.name, input: {} } });
        send({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(u.input) } });
        send({ type: "content_block_stop", index });
      });
      if (!uses.length) {
        send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } });
        send({ type: "content_block_stop", index: 0 });
      }
      send({ type: "message_delta", delta: { stop_reason: uses.length ? "tool_use" : "end_turn" }, usage: { output_tokens: 1 } });
      send({ type: "message_stop" });
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    try {
      for await (const _ of foldrunQuery({ prompt: "go", options: { cwd: dir, model: "m", tools: ["Read", "Grep"], canReadOpened, env: { ANTHROPIC_BASE_URL: "http://model.invalid", ANTHROPIC_API_KEY: "k" } } })) void _;
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.ok(asked.includes(secret), "Read asked the hook");
    assert.ok(asked.includes(path.join(dir, "ok.txt")), "Grep asked the hook");
    assert.equal(bodies.length, 2);
    const results: { tool_use_id: string; content: unknown }[] = bodies[1].messages.at(-1).content;
    const said = (id: string) => JSON.stringify(results.find((b) => b.tool_use_id === id)?.content);
    assert.match(said("r"), /may not be read: it is refused by the caller/);
    assert.doesNotMatch(said("r"), /alpha key/);
    assert.match(said("g"), /ok\.txt/);
    assert.doesNotMatch(said("g"), /secret/);
  });
});

// Codex, round 2 (P2): refused rows do not take head_limit's places.
test("Grep's head_limit counts accepted rows only, the refused file first in order", () =>
  withDir(async (dir, ctx) => {
    const first = path.join(dir, "a-secret.txt");
    const ok = path.join(dir, "b-ok.txt");
    fs.writeFileSync(first, "alpha 1\nalpha 2\n");
    fs.writeFileSync(ok, "alpha 3\nalpha 4\n");
    ctx.canReadOpened = refusing(first);
    assert.equal((await Grep.run({ pattern: "alpha", head_limit: 1 }, ctx)).text, ok);
    const content = (await Grep.run({ pattern: "alpha", output_mode: "content", head_limit: 1 }, ctx)).text;
    assert.equal(content.split("\n\n")[0], `${ok}:1:alpha 3`, "compared as text: a Windows path is no pattern (Codex)");
    assert.ok(content.includes("[1 more not shown"), content);
    assert.equal((await Grep.run({ pattern: "alpha", output_mode: "count", head_limit: 1 }, ctx)).text, `${ok}:2`);
    assert.equal((await Grep.run({ pattern: "alpha", head_limit: 100 }, ctx)).text, ok);
  }));

// Codex, round 3 (P2): a complete answer is not searched for again.
test("Grep does not search twice when the kept rows already fill what the accepted files hold", () =>
  withDir(async (dir, ctx) => {
    const ok = path.join(dir, "a-ok.txt");
    const refused = path.join(dir, "b-refused.txt");
    fs.writeFileSync(ok, "alpha\n");
    fs.writeFileSync(refused, "nothing here\n");
    let asked = 0;
    const refuse = refusing(refused);
    ctx.canReadOpened = (file, st) => (asked++, refuse(file, st));
    assert.equal((await Grep.run({ pattern: "alpha", head_limit: 1 }, ctx)).text, ok);
    assert.equal(asked, 2, "each file asked once: one search, no second pass");
  }));

// Codex, round 2 (P2): a row's file is the path kept with it, not a prefix.
test("Grep refusing `a` keeps the rows of its sibling `a:b`", { skip: process.platform === "win32" }, () =>
  withDir(async (dir, ctx) => {
    const a = path.join(dir, "a");
    const ab = path.join(dir, "a:b");
    fs.writeFileSync(a, "alpha 1\n");
    fs.writeFileSync(ab, "alpha 2\n");
    ctx.canReadOpened = refusing(a);
    assert.equal((await Grep.run({ pattern: "alpha" }, ctx)).text, ab);
    assert.equal((await Grep.run({ pattern: "alpha", output_mode: "content" }, ctx)).text, `${ab}:1:alpha 2`);
    assert.equal((await Grep.run({ pattern: "alpha", output_mode: "count" }, ctx)).text, `${ab}:1`);
  }));

// Codex, round 2 (P2): with nothing to ask and no bound, a FIFO is read blocking, as before.
test("an unbounded read with no hook waits for a FIFO's writer", { skip: process.platform === "win32" }, () =>
  withDir(async (dir, ctx) => {
    const fifo = path.join(dir, "pipe");
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
    // The writer is another process: the blocking read holds this one until it comes.
    const writer = spawn("sh", ["-c", `sleep 0.3; printf 'from the writer' > '${fifo}'`], { stdio: "ignore" });
    const got = await readChecked(ctx, fifo);
    assert.equal(Buffer.isBuffer(got) && got.toString(), "from the writer");
    await new Promise((r) => writer.once("close", r));
  }));

// Codex, round 2 (P2): inside the walls, the header read for a large image asks the hook too.
test("walled Read: a large image the hook refuses is refused, not classified from its header", { skip: process.platform === "win32" }, () =>
  withDir(async (dir, ctx) => {
    const big = path.join(dir, "big.png");
    fs.writeFileSync(big, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]));
    fs.truncateSync(big, READ_IMAGE_BYTES + 1024);
    ctx.sandbox = { launch: async (line: string, env: Record<string, string>) => ({ line, env }), canRead: () => true, canWrite: () => true } as unknown as ToolContext["sandbox"];
    // Accepted: the header says it is too large an image, as before.
    const asked: string[] = [];
    ctx.canReadOpened = (f) => (asked.push(f), true);
    assert.match((await Read.run({ file_path: "big.png" }, ctx)).text, /KB image — larger than a model is shown/);
    assert.deepEqual(asked, [big]);
    // Refused: the refusal, and nothing told of its bytes.
    ctx.canReadOpened = refusing(big);
    const r = await Read.run({ file_path: "big.png" }, ctx);
    assert.equal(r.isError, true);
    assert.match(r.text, /may not be read: it is refused by the caller/);
    assert.doesNotMatch(r.text, /image/);
  }));

// Codex (CLI review): inside the walls the rule is asked of the descriptor the bytes came from, not the path after.
test("walled readChecked: the hook is shown the identity of the file read inside the walls, and its bytes come with it", { skip: process.platform === "win32" }, () =>
  withDir(async (dir, ctx) => {
    const a = path.join(dir, "a.txt");
    const twin = path.join(dir, "twin.txt");
    fs.writeFileSync(a, "alpha\nbeta\n");
    fs.linkSync(a, twin);
    ctx.sandbox = { launch: async (line: string, env: Record<string, string>) => ({ line, env }), canRead: () => true, canWrite: () => true } as unknown as ToolContext["sandbox"];
    const seen: OpenedIdentity[] = [];
    ctx.canReadOpened = (_f, st) => (seen.push(st), true);
    const got = await readChecked(ctx, a);
    assert.equal(Buffer.isBuffer(got) ? got.toString("utf8") : got, "alpha\nbeta\n", "the bytes, without the identity line");
    const st = fs.statSync(a, { bigint: true });
    assert.deepEqual(seen, [{ dev: st.dev, ino: st.ino, nlink: 2n }]);
    const bounded = await readChecked(ctx, a, 5);
    assert.equal(Buffer.isBuffer(bounded) ? bounded.toString("utf8") : bounded, "alpha");
    // Refused by identity: either name of the same file.
    ctx.canReadOpened = refusing(a);
    assert.match(String(await readChecked(ctx, twin)), /may not be read: it is refused by the caller/);
  }));

// Codex: the old code asked the hook about the path AFTER the read; a swap then went unseen. Here the path is
// replaced right after the helper inside the walls exits, before readChecked goes on: the hook must still be
// shown the file that was read.
test("walled readChecked: a path swapped after the read inside the walls — the hook sees the file read, not the new one", { skip: process.platform === "win32" }, () =>
  withDir(async (dir, ctx) => {
    const a = path.join(dir, "a.txt");
    const other = path.join(dir, "other.txt");
    fs.writeFileSync(a, "original\n");
    fs.writeFileSync(other, "swapped in\n");
    const before = fs.statSync(a, { bigint: true }).ino;
    const q = (x: string) => `'${x.replace(/'/g, "'\\''")}'`;
    ctx.sandbox = { launch: async (line: string, env: Record<string, string>) => ({ line: `( ${line} ); /bin/mv -f ${q(other)} ${q(a)}`, env }), canRead: () => true, canWrite: () => true } as unknown as ToolContext["sandbox"];
    const seen: bigint[] = [];
    ctx.canReadOpened = (_f, st) => (seen.push(st.ino), true);
    const got = await readChecked(ctx, a);
    assert.equal(Buffer.isBuffer(got) ? got.toString("utf8") : got, "original\n");
    assert.notEqual(fs.statSync(a, { bigint: true }).ino, before, "the path was swapped");
    assert.deepEqual(seen, [before], "the hook was shown the file that was read");
  }));

test("walled readChecked: a bound that is no number is refused, never read whole; a missing file says why", { skip: process.platform === "win32" }, () =>
  withDir(async (dir, ctx) => {
    const a = path.join(dir, "a.txt");
    fs.writeFileSync(a, "x".repeat(100));
    ctx.sandbox = { launch: async (line: string, env: Record<string, string>) => ({ line, env }), canRead: () => true, canWrite: () => true } as unknown as ToolContext["sandbox"];
    ctx.canReadOpened = () => true;
    assert.match(String(await readChecked(ctx, a, Number.NaN)), /must be a number/);
    assert.match(String(await readChecked(ctx, path.join(dir, "missing.txt"))), /could not be read: ENOENT/);
  }));

// The pass (FOL-504): one object for all the files a Grep asks about together, a new one for each Read.
test("canReadOpened's pass: shared by one Grep's files, new for each Read", () =>
  withDir(async (dir, ctx) => {
    fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n");
    fs.writeFileSync(path.join(dir, "b.txt"), "alpha\n");
    const passes: object[] = [];
    ctx.canReadOpened = (_f, _st, pass) => (passes.push(pass), true);
    await Grep.run({ pattern: "alpha" }, ctx);
    assert.equal(passes.length, 2);
    assert.equal(passes[0], passes[1], "one Grep, one pass");
    passes.length = 0;
    await readChecked(ctx, path.join(dir, "a.txt"));
    await readChecked(ctx, path.join(dir, "a.txt"));
    assert.equal(passes.length, 2);
    assert.notEqual(passes[0], passes[1], "each Read its own pass");
  }));

