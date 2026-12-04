// The install tool and its root helper: an agent installs what it finds it
// needs mid-step without anyone having declared it.
//
//   node --test tests/install-tool.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { refuse, serve } from "../src/install-helper.ts";
import { askHelper, buildInstallTool, INSTALL_TOOL } from "../src/install-tool.ts";
import { stepInstallEnv, systemInstallSh } from "../src/runtime.ts";
import { spawnSync } from "node:child_process";

// Folders made the way a run pod's root makes them (umask 022): a snapshot
// is refused under a folder others can write, and a group-writable umask
// (Debian's for a login user) would make every fixture folder one.
process.umask(0o022);

const textOf = (out: { content: { text: string }[] }) => out.content.map((c) => c.text).join("\n");

test("the helper takes Debian package names and nothing else", () => {
  assert.equal(refuse({ manager: "apt", packages: ["ffmpeg", "libcairo2-dev", "g++"] }), null);
  assert.match(refuse({ manager: "apt", packages: ["-oDebug::x"] })!, /not Debian package names/);
  assert.match(refuse({ manager: "apt", packages: ["ffmpeg; rm -rf /"] })!, /not Debian package names/);
  assert.match(refuse({ manager: "pip", packages: ["x"] })!, /apt\) only/);
  assert.match(refuse({ manager: "apt", packages: [] })!, /no packages/);
  assert.match(refuse({ manager: "apt", packages: Array.from({ length: 51 }, (_, i) => `p${i}x`) })!, /at most 50/);
  assert.match(refuse("nope")!, /not a request/);
});

test("over the socket: apt through the start-up's own installer; a snapshot only a start-up sealed restores", async () => {
  // A short path: a unix socket path must fit in ~100 bytes.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "fi-")));
  const dpkg = path.join(dir, "dpkg");
  fs.mkdirSync(path.join(dpkg, "info"), { recursive: true });
  fs.writeFileSync(path.join(dpkg, "status"), "Package: base\n");
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "apt-get"),
    `#!/bin/sh\necho "$@" >> ${dir}/calls\ncase "$*" in *" install "*) mkdir -p ${dir}/usr && echo x > ${dir}/usr/ffmpeg && echo ${dir}/usr/ffmpeg > ${dpkg}/info/ffmpeg.list ;; esac\n`,
    { mode: 0o755 },
  );
  const keyFile = path.join(fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "fk-"))), "key");
  fs.writeFileSync(keyFile, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
  const names = ["PATH", "FOLDRUN_DPKG_DIR", "FOLDRUN_SYS_SCAN", "FOLDRUN_SYS_ALLOW", "FOLDRUN_SNAP_KEY_FILE"] as const;
  const saved = names.map((n) => process.env[n]);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.FOLDRUN_DPKG_DIR = dpkg;
  process.env.FOLDRUN_SYS_SCAN = dir;
  process.env.FOLDRUN_SYS_ALLOW = dir.slice(1);
  process.env.FOLDRUN_SNAP_KEY_FILE = keyFile;
  const sock = path.join(dir, "s");
  const cache = path.join(dir, "cache");
  // As root (a Debian container with an `agent` user, as on a run pod) the
  // snippet works in the cache as the agent: hand it the cache, as the
  // start-up's chown does.
  const agent = process.getuid?.() === 0 ? Number(spawnSync("id", ["-u", "agent"], { encoding: "utf8" }).stdout.trim()) || null : null;
  if (agent !== null) {
    fs.chmodSync(dir, 0o755);
    fs.mkdirSync(cache);
    fs.chownSync(cache, agent, agent);
  }
  const server = serve(sock, cache);
  const fresh = () => {
    fs.rmSync(path.join(dir, "usr"), { recursive: true, force: true });
    fs.rmSync(path.join(dpkg, "info", "ffmpeg.list"), { force: true });
  };
  try {
    await new Promise((r) => setTimeout(r, 100));
    const first = await askHelper(sock, ["ffmpeg"]);
    assert.equal(first.ok, true, first.error);
    assert.equal(first.mode, "apt");
    assert.equal(fs.existsSync(path.join(cache, ".system-snapshots")), false, "the helper, beside the agent, seals nothing (FOL-129)");
    // A start-up that declares the set seals one, before any agent runs.
    fresh();
    const r = spawnSync("sh", ["-c", systemInstallSh(cache, dir)], { env: { ...process.env, FOLDRUN_SYSTEM_PACKAGES: "ffmpeg" }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "system-install.json"), "utf8")).mode, "apt");
    // the container is gone; a fresh one's helper restores from the snapshot
    fresh();
    const second = await askHelper(sock, ["ffmpeg"]);
    assert.equal(second.ok, true, second.error);
    assert.equal(second.mode, "snapshot");
    assert.equal(fs.readFileSync(path.join(dir, "usr", "ffmpeg"), "utf8"), "x\n");
    const refused = await askHelper(sock, ["-oAPT::x"]);
    assert.equal(refused.ok, false);
    assert.match(refused.error!, /not Debian package names/);
  } finally {
    server.close();
    names.forEach((n, i) => (saved[i] === undefined ? delete process.env[n] : (process.env[n] = saved[i])));
  }
});

test("the tool refuses bad names before running anything, and apt says plainly when there is no container", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "it-"));
  const events: string[] = [];
  const t = buildInstallTool({ dir, socket: null, cacheRoot: dir, python: "python3", env: process.env, emit: (_k, s) => events.push(s) });
  assert.equal(t.toolName, INSTALL_TOOL);
  const bad = await t.call({ manager: "pip", packages: ["--index-url=http://evil", "ok"] });
  assert.equal((bad as { isError?: boolean }).isError, true);
  assert.match(textOf(bad as never), /Not pip package names: --index-url=http:\/\/evil/);
  const apt = await t.call({ manager: "apt", packages: ["ffmpeg"] });
  assert.equal((apt as { isError?: boolean }).isError, true);
  assert.match(textOf(apt as never), /only be installed inside a run container/);
  assert.deepEqual(t.installed(), []);
});

test("an npm install lands in the step's directory, on NODE_PATH and PATH, and is logged with the runtime line", async (t) => {
  if (process.env.FOLDRUN_OFFLINE === "1") return t.skip("offline");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "it-npm-"));
  const events: string[] = [];
  const env = { ...process.env, ...stepInstallEnv(dir, process.env) };
  const tool = buildInstallTool({ dir, socket: null, cacheRoot: dir, python: "python3", env, emit: (_k, s) => events.push(s) });
  // `ms` is tiny and dependency-free.
  const out = await tool.call({ manager: "npm", packages: ["ms@2.1.3"] });
  if ((out as { isError?: boolean }).isError && /ENOTFOUND|EAI_AGAIN|network/i.test(textOf(out as never))) return t.skip("no network");
  assert.ok(!(out as { isError?: boolean }).isError, textOf(out as never));
  assert.ok(fs.existsSync(path.join(dir, "npm", "node_modules", "ms", "package.json")));
  assert.ok(env.NODE_PATH!.split(path.delimiter).includes(path.join(dir, "npm", "node_modules")));
  assert.ok(env.PATH!.split(path.delimiter).includes(path.join(dir, "npm", "node_modules", ".bin")));
  assert.match(events.join("\n"), /install: npm ms@2\.1\.3 — ready \(npm, \d+s\)\. To have it before the step starts: runtime: npm: \[ms@2\.1\.3\]/);
  assert.deepEqual(tool.installed(), ["npm:ms@2.1.3"]);
});

test("stepInstallEnv appends, so a declared environment keeps winning", () => {
  const env = stepInstallEnv("/s", { PATH: "/venv/bin:/usr/bin", PYTHONPATH: "/a", NODE_PATH: "/n" });
  assert.equal(env.PATH, `/venv/bin:/usr/bin:/s/py/bin:/s/npm/node_modules/.bin`);
  assert.equal(env.PYTHONPATH, "/a:/s/py");
  assert.equal(env.NODE_PATH, "/n:/s/npm/node_modules");
});

test("every agent is granted install; disallowedTools: [install] and plan mode take it away", async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "it-grant-"));
  process.env.FOLDRUN_DATA = data;
  const { agentContext } = await import("../src/runner.ts");
  const ws = path.join(data, "acme", "workspaces", "desk");
  const mk = (name: string, front: string) => {
    const d = path.join(ws, "agents", name);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "agent.md"), `---\nname: ${name}\n${front}---\n\nWork.\n`);
    return d;
  };
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  const allowedOf = (d: string) => (agentContext(d, "acme", [], {}, null, true) as { allowed: string[] }).allowed;
  assert.ok(allowedOf(mk("plain", "tools: [read]\n")).includes(INSTALL_TOOL), "granted with no mention");
  assert.ok(allowedOf(mk("named", "tools: [read, install]\n")).includes(INSTALL_TOOL), "naming it is harmless");
  assert.ok(!allowedOf(mk("denied", "tools: [read]\ndisallowedTools: [install]\n")).includes(INSTALL_TOOL), "disallowedTools removes it");
  assert.ok(!allowedOf(mk("planner", "tools: [read, Bash]\npermissionMode: plan\n")).includes(INSTALL_TOOL), "plan mode is read-only");
});

test("no package runs its own code on the way in: npm with --ignore-scripts, pip and uv wheels only (FOL-98)", async () => {
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), "it-fake-"));
  const log = path.join(fake, "calls.log");
  for (const bin of ["npm", "python3", "uv"]) {
    fs.writeFileSync(path.join(fake, bin), `#!/bin/sh\necho "${bin} $*" >> "${log}"\nexit 0\n`, { mode: 0o755 });
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "it-noscripts-"));
  const prevPath = process.env.PATH;
  try {
    for (const withUv of [false, true]) {
      // findUv reads the process's PATH; the spawned managers resolve from the env's.
      process.env.PATH = withUv ? `${fake}${path.delimiter}${prevPath}` : (prevPath ?? "").split(path.delimiter).filter((d) => !fs.existsSync(path.join(d, "uv"))).join(path.delimiter);
      const env = { ...process.env, PATH: `${fake}${path.delimiter}${process.env.PATH}` };
      const tool = buildInstallTool({ dir, socket: null, cacheRoot: dir, python: path.join(fake, "python3"), env, emit: () => {} });
      await tool.call({ manager: "npm", packages: ["left-pad@1.3.0"] });
      await tool.call({ manager: "pip", packages: ["requests==2.32.3"] });
    }
    const calls = fs.readFileSync(log, "utf8").trim().split("\n");
    const npm = calls.filter((c) => c.startsWith("npm "));
    const pip = calls.filter((c) => c.startsWith("python3 ") || c.startsWith("uv "));
    assert.equal(npm.length, 2);
    for (const c of npm) assert.match(c, / --ignore-scripts /, c);
    assert.ok(pip.some((c) => c.startsWith("uv ")) && pip.some((c) => c.startsWith("python3 ")), calls.join("\n"));
    for (const c of pip) assert.match(c, / --only-binary :all: /, c);
  } finally {
    process.env.PATH = prevPath;
  }
});

test("disallowedTools: names a platform group and takes all of it away", async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "it-deny-"));
  process.env.FOLDRUN_DATA = data;
  const { agentContext } = await import("../src/runner.ts");
  const ws = path.join(data, "acme", "workspaces", "desk");
  const mk = (name: string, front: string) => {
    const d = path.join(ws, "agents", name);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "agent.md"), `---\nname: ${name}\n${front}---\n\nWork.\n`);
    return d;
  };
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  const allowedOf = (d: string) => (agentContext(d, "acme", [], {}, null, true) as { allowed: string[] }).allowed;
  const all = allowedOf(mk("all", "tools: [read, search, history, desks]\n"));
  for (const group of ["search", "history", "desks"]) {
    const left = allowedOf(mk(`no-${group}`, `tools: [read, search, history, desks]\ndisallowedTools: [${group}]\n`));
    const gone = all.filter((t) => !left.includes(t));
    assert.ok(gone.length > 0, `denying ${group} removes its tools`);
    assert.ok(left.length < all.length);
  }
  // [[search]] in disallowedTools is the project's own tool: ours stays.
  assert.deepEqual(allowedOf(mk("own-search-denied", "tools: [read, search, history, desks]\ndisallowedTools: [\"[[search]]\"]\n")).sort(), [...all].sort());
});
