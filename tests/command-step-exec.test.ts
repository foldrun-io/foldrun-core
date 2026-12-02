// FOL-667: executeStep with `command` — the command in place of the model.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeStep, strictJson, maskCut, apiWrapperHeaderValues, type QueryFn } from "../src/step-exec.ts";

function dirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-cmdstep-"));
  const agentDir = path.join(root, "agents", "builder");
  fs.mkdirSync(agentDir, { recursive: true });
  return { root, agentDir };
}

/** A model that must never be asked: a command step starts no model process. */
const noModel: QueryFn = () => {
  throw new Error("the model was called");
};

async function run(command: string, extra: Record<string, unknown> = {}) {
  const { root, agentDir } = dirs();
  const lines: { type: string; text: string; extra?: Record<string, unknown> }[] = [];
  const out = await executeStep(
    {
      agentDir, workspaceRoot: root, libraryRoot: root, prompt: "p", model: "m", systemPrompt: "s",
      allowed: ["Bash"], mcpNames: [], mcpServers: {}, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      emit: (type: string, text: string, e?: Record<string, unknown>) => lines.push({ type, text, extra: e }),
      command,
      commandInSandbox: true,
      ...extra,
    } as Parameters<typeof executeStep>[0],
    noModel,
  );
  return { out, lines, agentDir };
}

test("exit 0 completes with stdout as the result, at no cost and no tokens", async () => {
  const { out, lines } = await run("echo built; echo 'warn: slow' >&2");
  assert.equal(out.status, "completed");
  assert.equal(out.result, "built");
  assert.equal(out.costUsd, 0);
  assert.equal(out.usage, null);
  assert.ok(lines.some((l) => l.text === "run: echo built; echo 'warn: slow' >&2" && l.extra?.commandStarted === true));
  assert.ok(lines.some((l) => l.text.includes("stderr: warn: slow") && l.extra?.exitCode === 0));
});

test("a non-zero exit fails with its code and the end of stderr", async () => {
  const { out, lines } = await run("echo partial; echo 'boom' >&2; exit 3");
  assert.equal(out.status, "failed");
  const err = lines.find((l) => l.type === "error" && l.text.startsWith("run: the command exited 3"));
  assert.ok(err, JSON.stringify(lines));
  assert.match(err!.text, /boom/);
  assert.equal(err!.extra?.exitCode, 3);
});

test("the command runs in the agent's directory and reads the data on stdin", async () => {
  const { out, agentDir } = await run("pwd; cat", { commandStdin: '{"n":1}' });
  assert.equal(out.status, "completed");
  assert.equal(out.result, `${fs.realpathSync(agentDir)}\n{"n":1}`);
});

test("timeout: ends the command's whole process group", async () => {
  const t0 = Date.now();
  const { out } = await run("sleep 30 & sleep 30; wait", { timeoutSec: 1 });
  assert.equal(out.status, "failed");
  assert.ok(Date.now() - t0 < 15_000, "ended well before the sleeps");
});

test("an agent without Bash may not run a command step", async () => {
  const { out, lines } = await run("echo hi", { allowed: ["Read"] });
  assert.equal(out.status, "failed");
  assert.ok(lines.some((l) => l.type === "error" && /may not use Bash/.test(l.text)));
  assert.ok(!lines.some((l) => l.extra?.commandStarted), "nothing started");
});

test("output: json reads the whole stdout as one value, any value", async () => {
  assert.deepEqual(strictJson("false\n"), { ok: true, value: false });
  assert.deepEqual(strictJson("42"), { ok: true, value: 42 });
  assert.equal(strictJson("here: {\"a\":1}").ok, false, "prose around a value is not one JSON value");
  assert.equal(strictJson("").ok, false);
  assert.equal(strictJson('"complete"', true).ok, false, "stdout the cap cut is cut-off JSON, however it parses");
  assert.equal(strictJson('"' + "x".repeat(65_534) + '"').ok, true, "exactly at the cap and not cut is whole");
  const { out } = await run(`printf '[1,2,3]'`, { output: "json" });
  assert.equal(out.status, "completed");
  assert.deepEqual(out.data, [1, 2, 3]);
  const bad = await run(`echo 'Result: {"a":1}'`, { output: "json" });
  assert.equal(bad.out.status, "failed");
});

test("verify: still checks a command step's work", async () => {
  const pass = await run("echo ok > outputs/x.txt", { verify: "test -s outputs/x.txt" });
  assert.equal(pass.out.status, "completed");
  const fail = await run("true", { verify: "test -s outputs/missing.txt" });
  assert.equal(fail.out.status, "failed");
});

test("the previous result and the item reach the command as files, never in its text, and go after", async () => {
  const { out } = await run(`cat "$FOLDRUN_PREVIOUS_FILE"; echo; cat "$FOLDRUN_ITEM_FILE"; echo; echo "$FOLDRUN_PREVIOUS_FILE" > outputs/where`, {
    commandFiles: { previous: "earlier; rm -rf /", item: '{"id":"$(whoami)"}' },
  });
  assert.equal(out.status, "completed");
  assert.equal(out.result, 'earlier; rm -rf /\n{"id":"$(whoami)"}');
});

test("outside a sandbox the executor refuses the command and starts nothing", async () => {
  const { out, lines } = await run("echo hi", { commandInSandbox: undefined });
  assert.equal(out.status, "failed");
  assert.ok(lines.some((l) => l.type === "error" && /only inside its sandbox/.test(l.text)));
  assert.ok(!lines.some((l) => l.extra?.commandStarted));
  assert.ok(!lines.some((l) => /step\.start/.test(l.text)), "refused before any hook");
});

test("a stop already asked for is read before the shell starts", async () => {
  const { out, lines } = await run("echo hi > outputs/ran", { stopRequested: () => true });
  assert.equal(out.status, "failed");
  assert.ok(!lines.some((l) => l.extra?.commandStarted), "never started");
});

test("secrets are masked in stdout and stderr, a value the cap cut through included", async () => {
  const secret = "sk-live-abcdefghijklmnop";
  assert.equal(maskCut(`key=${secret} done`, [secret], null), "key=[redacted] done");
  assert.equal(maskCut(`tail ${secret.slice(0, 10)}`, [secret], "end"), "tail [redacted]");
  assert.equal(maskCut(`${secret.slice(-9)} rest`, [secret], "start"), "[redacted] rest");
  assert.equal(maskCut("abc", [secret], "end"), "abc");
  const { out, lines } = await run(`printf t=; printenv TOKEN; printf e= >&2; printenv TOKEN >&2; exit 1`, {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TOKEN: secret }, commandSecretNames: ["TOKEN"],
  });
  assert.equal(out.result, "t=[redacted]");
  assert.ok(lines.some((l) => l.type === "error" && l.text.includes("e=[redacted]") && !l.text.includes(secret)));
});

test("a file-backed secret is masked by its text, not only its path", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sec-"));
  const file = path.join(dir, "key");
  const secret = "-----BEGIN KEY-----abcdefghijklmnopqrstuvwxyz";
  fs.writeFileSync(file, secret);
  const { out, lines } = await run(`printenv KEY_FILE | xargs cat`, { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", KEY_FILE: file }, commandSecretNames: ["KEY_FILE"] });
  assert.equal(out.status, "completed", JSON.stringify(lines));
  assert.equal(out.result, "[redacted]");
});

test("a secret's derived names are masked too (NAME_PASSPHRASE)", async () => {
  const pass = "correct-horse-battery-staple";
  const { out } = await run(`printenv CERT_PASSPHRASE`, { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", CERT: "x", CERT_PASSPHRASE: pass }, commandSecretNames: ["CERT"] });
  assert.equal(out.result, "[redacted]");
});

test("a short ssh password named by NAME_PASSWORD_FILE is masked whatever its length", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-"));
  const pw = path.join(dir, "box.pw");
  fs.writeFileSync(pw, "s3cr3t7");
  const { out } = await run(`printenv BOX_PASSWORD_FILE | xargs cat`, { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", BOX: "/opt/wrap/box", BOX_PASSWORD_FILE: pw }, commandSecretNames: ["BOX"] });
  assert.equal(out.result, "[redacted]");
});

test("a short declared secret is masked too", async () => {
  const { out } = await run(`printenv PIN`, { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", PIN: "4821" }, commandSecretNames: ["PIN"] });
  assert.equal(out.result, "[redacted]");
});

test("an @api secret's short header value is masked when a verbose request prints it alone", async () => {
  assert.deepEqual(apiWrapperHeaderValues(`exec curl -sS -H 'X-Access-Code: 4821' -H 'Authorization: Bearer tok'\\''en9' "$@"`), ["4821", "Bearer tok'en9", "tok'en9"]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "api-"));
  const wrap = path.join(dir, "CRM");
  fs.writeFileSync(wrap, `#!/bin/sh\nexec curl -sS -H 'X-Access-Code: 4821' "$@"\n`);
  const { out } = await run(`echo '> X-Access-Code: 4821'`, { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", CRM: wrap }, commandSecretNames: ["CRM"] });
  assert.equal(out.result, "> X-Access-Code: [redacted]");
  assert.deepEqual(apiWrapperHeaderValues(`exec curl -sS -H 'X-API-Version: 1' -H 'Accept: application/json' "$@"`), [], "a header that carries no credential is not masked here");
});

test("output: json survives a non-credential @api header", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "api-"));
  const wrap = path.join(dir, "CRM");
  fs.writeFileSync(wrap, `#!/bin/sh\nexec curl -sS -H 'X-API-Version: 1' -H 'X-Api-Key: k9' "$@"\n`);
  const { out } = await run(`printf '{"count":12}'`, { output: "json", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", CRM: wrap }, commandSecretNames: ["CRM"] });
  assert.equal(out.status, "completed");
  assert.deepEqual(out.data, { count: 12 });
});
