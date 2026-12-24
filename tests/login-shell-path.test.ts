// `run:`, `verify:` and an eval's `run:` go through a login shell, whose
// profile may set PATH anew (Debian's /etc/profile does, in every sandbox
// image). The step's own PATH must still come first: with it lost, `python3`
// was the system's, without the packages `runtime:` declares (24 Dec 2026).
//
//   node --test tests/login-shell-path.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkVerify, executeStep } from "../src/step-exec.ts";
import { checkAssertion } from "../src/evals.ts";
import { loginShellArgs } from "../src/host-env.ts";

const posix = { skip: process.platform === "win32" ? "bash on Windows keeps its own PATH" : false };

/** A home whose profile does what /etc/profile does in the image, and adds a folder of its own as nvm does. */
function stage() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-login-")));
  const program = (rel: string, says: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), `#!/bin/sh\necho ${says}\n`, { mode: 0o755 });
  };
  const venv = path.join(root, "it's a venv");
  program("it's a venv/bin/which-one", "runtime");
  program("system/which-one", "system");
  program("nvm/only-in-profile", "profile");
  fs.writeFileSync(
    path.join(root, ".bash_profile"),
    `export PATH="${root}/system:${root}/nvm:/usr/bin:/bin" VIRTUAL_ENV=/other NODE_PATH=/other\n`,
  );
  const agentDir = path.join(root, "agents", "a");
  fs.mkdirSync(agentDir, { recursive: true });
  const env = { HOME: root, PATH: `${venv}/bin:${root}/system:/usr/bin:/bin`, VIRTUAL_ENV: venv, NODE_PATH: `${root}/nm`, FOLDRUN_RUN_ID: "r'1 $HOME" };
  return { root, agentDir, env, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const SHOW = `which-one; only-in-profile; printf '%s\\n' "$VIRTUAL_ENV" "$NODE_PATH" "$FOLDRUN_RUN_ID"`;
const shown = (env: Record<string, string>) => ["runtime", "profile", env.VIRTUAL_ENV, env.NODE_PATH, env.FOLDRUN_RUN_ID].join("\n");

test("run: sees the step's PATH first, then what the profile adds", posix, async () => {
  const s = stage();
  try {
    const out = await executeStep(
      {
        agentDir: s.agentDir, workspaceRoot: s.root, libraryRoot: s.root, prompt: "p", model: "m", systemPrompt: "s",
        allowed: ["Bash"], mcpNames: [], mcpServers: {}, env: s.env, emit: () => {}, command: SHOW, commandInSandbox: true,
      } as unknown as Parameters<typeof executeStep>[0],
      () => { throw new Error("the model was called"); },
    );
    assert.equal(out.result, shown(s.env));
  } finally {
    s.done();
  }
});

test("verify: sees the same", posix, async () => {
  const s = stage();
  try {
    const v = await checkVerify(s.agentDir, `${SHOW}; exit 4`, { env: s.env, result: "x" });
    assert.equal(v.headline, "exit 4");
    assert.equal(v.detail.trim(), shown(s.env));
  } finally {
    s.done();
  }
});

test("an eval's run: check gets the tested agent's runtime", posix, async () => {
  const s = stage();
  const home = process.env.HOME;
  process.env.HOME = s.root;
  try {
    const { HOME: _h, FOLDRUN_RUN_ID: _r, ...env } = s.env;
    const a = { type: "run" as const, value: "which-one; exit 1" };
    const wired = await checkAssertion(a, "", s.agentDir, "m", null, undefined, () => ({ interpreters: {}, env, log: [], error: "pip failed" }));
    assert.equal(wired.detail, "exit 1 — runtime — runtime: pip failed");
    const passed = await checkAssertion({ ...a, value: "which-one" }, "", s.agentDir, "m", null, undefined, () => ({ interpreters: {}, env, log: [], error: null }));
    assert.deepEqual([passed.passed, passed.detail], [true, "exit 0 — runtime"]);
  } finally {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    s.done();
  }
});

test("the command itself is untouched: quotes, comments, heredocs, line numbers, exit codes", posix, () => {
  const s = stage();
  try {
    const run = (command: string) => {
      const r = spawnSync("bash", loginShellArgs(command, s.env), { env: s.env, encoding: "utf8" });
      return [r.status, r.stdout, r.stderr] as const;
    };
    assert.deepEqual(run(`echo 'a "b"' "c 'd'" \\$x $((1+1))`), [0, `a "b" c 'd' $x 2\n`, ""]);
    assert.deepEqual(run("# first\necho second"), [0, "second\n", ""]);
    assert.deepEqual(run("cat <<'X'\n$HOME\nX"), [0, "$HOME\n", ""]);
    assert.deepEqual(run("! true"), [1, "", ""]);
    assert.deepEqual(run("false || exit 7"), [7, "", ""]);
    const [code, , err] = run("nope_nope");
    assert.equal(code, 127);
    assert.equal(err, spawnSync("bash", ["-lc", "nope_nope"], { env: s.env, encoding: "utf8" }).stderr, "bash says it as it did");
    assert.equal(run('echo "open')[0], 2);
  } finally {
    s.done();
  }
});
