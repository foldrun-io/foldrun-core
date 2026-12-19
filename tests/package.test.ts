// Export a workspace, flow or agent as a .zip, and import one.
//
//   node --test tests/package.test.ts

import { spawnSync } from "node:child_process";
import { recoverDeploy } from "../src/deploy-journal.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { saveWorkspace, workspaceDir, blankTemplateFiles, readWorkspaceFile, listWorkspaces } from "../src/store.ts";
import { readRevisionLocal } from "../src/history.ts";
import { zip, unzip, crc32, ZipError } from "../src/zip.ts";
import {
  packageOf,
  packageZip,
  packageFilename,
  readPackage,
  planImport,
  applyImport,
  PackageError,
  MANIFEST_FILE,
} from "../src/package.ts";

function withData(body: () => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-package-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    body();
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const agent = (name: string, extra = "") => `---\nname: ${name}\ndescription: ${name}.\n${extra}---\n\nDo the ${name} job.\n`;

function desk() {
  saveWorkspace("acme", "blog", [
    { path: "AGENTS.md", content: "---\nname: blog\n---\n\nThe blog desk.\n" },
    { path: "flows/publish.md", content: "---\ntrigger: manual\n---\n\n1. [[writer]] — Draft it.\n2. [[editor]] — Tighten it.\n   on-fail: [[rescuer]]\n3. [[flow:announce]] — Tell people.\n" },
    { path: "flows/announce.md", content: "---\ntrigger: manual\n---\n\n1. [[herald]] — Announce.\n" },
    { path: "flows/other.md", content: "---\ntrigger: manual\n---\n\n1. [[loner]] — Alone.\n" },
    { path: "agents/writer/agent.md", content: agent("writer", "tools: [read, cms]\nskills: [house-style]\nsubagents: [researcher]\nsecrets: [CMS_TOKEN]\n") },
    { path: "agents/writer/memory/lesson.md", content: "---\ntype: Fact\n---\n\nLearned here.\n" },
    { path: "agents/researcher/agent.md", content: agent("researcher") },
    { path: "agents/editor/agent.md", content: agent("editor", "tools: [apply]\n") },
    { path: "agents/rescuer/agent.md", content: agent("rescuer") },
    { path: "agents/herald/agent.md", content: agent("herald", "tools: [poster]\n") },
    { path: "agents/loner/agent.md", content: agent("loner") },
    { path: "tools/cms.md", content: "---\nname: cms\nbase: https://cms.example\nheaders:\n  Authorization: Bearer ${CMS_KEY}\n---\n\nThe CMS.\n" },
    { path: "tools/poster/tool.md", content: "---\nname: poster\nrun: run.mjs\nsecrets: [POSTER_TOKEN]\n---\n\nPosts.\n" },
    { path: "tools/poster/run.mjs", content: "console.log('posted')\n" },
    { path: "tools/apply.md", content: "---\nname: apply\nrun: workspace/tools/programs/apply.mjs\n---\n\nApplies.\n" },
    { path: "tools/programs/apply.mjs", content: "console.log('applied')\n" },
    { path: "tools/unused.md", content: "---\nname: unused\nbase: https://x.example\n---\n" },
    { path: "skills/house-style/SKILL.md", content: "---\nname: house-style\ndescription: How we write.\n---\n\nShort.\n" },
    { path: "skills/house-style/scripts/count.py", content: "print(1)\n" },
    { path: "knowledge/voice.md", content: "---\ntype: Concept\n---\n\nPlain.\n" },
    { path: "memory/desk.md", content: "---\ntype: Fact\n---\n\nRun-made.\n" },
    { path: "state/cursor.json", content: "{\"at\": 3}\n" },
  ]);
}

test("zip round-trips, and the reader refuses what it must", () => {
  const files = [
    { path: "a.md", data: Buffer.from("hello ".repeat(200)) },
    { path: "dir/b.txt", data: Buffer.from("x") },
    { path: "dir/ünï.md", data: Buffer.from("text") },
  ];
  const back = unzip(zip(files));
  assert.deepEqual(back.map((e) => [e.path, e.data.toString()]), files.map((e) => [e.path, e.data.toString()]));
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);

  assert.throws(() => unzip(Buffer.from("not a zip at all, just text bytes here")), ZipError);
  assert.throws(() => zip([{ path: "../escape.md", data: Buffer.from("x") }]), /unsafe path/);
  assert.throws(() => zip([{ path: "/abs.md", data: Buffer.from("x") }]), /unsafe path/);
  // A bomb: small on the wire, large inflated — refused by the header and by the inflate cap.
  const big = Buffer.alloc(3 * 1024 * 1024, 0x61);
  assert.throws(() => unzip(zip([{ path: "big.md", data: big }]), { maxFileBytes: 1024 * 1024 }), /too large/);
  // A header that lies about the size is caught by the inflate cap, not trusted.
  const lying = zip([{ path: "big.md", data: big }]);
  const cd = lying.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  lying.writeUInt32LE(10, cd + 24);
  assert.throws(() => unzip(lying, { maxFileBytes: 1024 }), ZipError);
  assert.ok(zlib.deflateRawSync(big).length < 10_000, "the bomb really is small on the wire");
});

test("a workspace exports its authored tree — never memory, state or the engine's files", () => {
  withData(() => {
    desk();
    fs.mkdirSync(path.join(workspaceDir("acme", "blog"), "agents/writer/.claude"), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir("acme", "blog"), "agents/writer/.claude/settings.json"), "{}");
    const pkg = packageOf("acme", "blog", "workspace");
    const paths = pkg.files.map((f) => f.path);
    assert.ok(paths.includes("AGENTS.md") && paths.includes("tools/poster/run.mjs") && paths.includes("knowledge/voice.md"));
    for (const p of paths) assert.doesNotMatch(p, /(^|\/)(memory|state)\/|\.claude/, p);
    assert.equal(pkg.manifest.kind, "workspace");
    assert.equal(packageFilename(pkg.manifest), "blog.zip");
  });
});

test("a flow exports itself, its subflows, every agent they need and the tools those agents grant", () => {
  withData(() => {
    desk();
    const pkg = packageOf("acme", "blog", "flow", "publish");
    assert.deepEqual(pkg.files.map((f) => f.path), [
      "agents/editor/agent.md",
      "agents/herald/agent.md",
      "agents/rescuer/agent.md",
      "agents/researcher/agent.md",
      "agents/writer/agent.md",
      "flows/announce.md",
      "flows/publish.md",
      "skills/house-style/SKILL.md",
      "skills/house-style/scripts/count.py",
      "tools/apply.md",
      "tools/cms.md",
      "tools/poster/run.mjs",
      "tools/poster/tool.md",
      "tools/programs/apply.mjs",
    ]);
    assert.equal(packageFilename(pkg.manifest), "blog-flow-publish.zip");
    assert.throws(() => packageOf("acme", "blog", "flow", "nosuch"), (e: unknown) => e instanceof PackageError && e.status === 404);
  });
});

test("an agent exports its folder and what it grants, not its colleagues", () => {
  withData(() => {
    desk();
    const pkg = packageOf("acme", "blog", "agent", "writer");
    assert.deepEqual(pkg.files.map((f) => f.path), ["agents/writer/agent.md", "skills/house-style/SKILL.md", "skills/house-style/scripts/count.py", "tools/cms.md"]);
    assert.throws(() => packageOf("acme", "blog", "agent", "nosuch"), (e: unknown) => e instanceof PackageError && e.status === 404);
  });
});

test("importing a flow into another workspace: preview, needs, one revision", () => {
  withData(() => {
    desk();
    saveWorkspace("acme", "fresh", blankTemplateFiles("fresh"));
    const pkg = readPackage(packageZip(packageOf("acme", "blog", "flow", "publish")));
    assert.equal(pkg.manifest.kind, "flow");
    assert.equal(pkg.manifest.workspace, "blog");

    const plan = planImport("acme", "fresh", pkg);
    assert.equal(plan.creates, false);
    assert.equal(plan.added.length, 14);
    assert.deepEqual(plan.overwritten, []);
    // Secrets the files name and the account does not have — from the agent,
    // a tool's secrets: and a ${PLACEHOLDER}.
    assert.deepEqual(plan.needs.secrets, ["CMS_KEY", "CMS_TOKEN", "POSTER_TOKEN"]);
    assert.deepEqual(plan.needs.agents, []);
    assert.deepEqual(plan.needs.tools, []);

    const r = applyImport("acme", "fresh", pkg, { by: "test" });
    assert.equal(r.written.length, 14);
    assert.ok(r.revision, "the import is one revision");
    assert.equal(readWorkspaceFile("acme", "fresh", "flows/publish.md"), readWorkspaceFile("acme", "blog", "flows/publish.md"));
    assert.ok(fs.statSync(path.join(workspaceDir("acme", "fresh"), "tools/poster/run.mjs")).mode & 0o100, "tool code stays executable");

    // Again: nothing to do.
    const again = planImport("acme", "fresh", pkg);
    assert.equal(again.unchanged.length, 14);
    assert.equal(applyImport("acme", "fresh", pkg).written.length, 0);
  });
});

test("an import never overwrites without being told, and never deletes", () => {
  withData(() => {
    desk();
    saveWorkspace("acme", "fresh", [...blankTemplateFiles("fresh"), { path: "agents/editor/agent.md", content: agent("editor", "model: max\n") }, { path: "agents/keep/agent.md", content: agent("keep") }]);
    const pkg = readPackage(packageZip(packageOf("acme", "blog", "flow", "publish")));
    const plan = planImport("acme", "fresh", pkg);
    assert.deepEqual(plan.overwritten, ["agents/editor/agent.md"]);
    assert.throws(() => applyImport("acme", "fresh", pkg), (e: unknown) => e instanceof PackageError && e.status === 409 && /editor/.test(e.message));
    assert.match(readWorkspaceFile("acme", "fresh", "agents/editor/agent.md"), /model: max/, "a refused import wrote nothing");
    applyImport("acme", "fresh", pkg, { overwrite: true });
    assert.doesNotMatch(readWorkspaceFile("acme", "fresh", "agents/editor/agent.md"), /model: max/);
    assert.ok(fs.existsSync(path.join(workspaceDir("acme", "fresh"), "agents/keep/agent.md")), "a file the package lacks stays");
  });
});

test("a workspace package makes a new workspace; an agent package names what it lacks", () => {
  withData(() => {
    desk();
    const ws = readPackage(packageZip(packageOf("acme", "blog", "workspace")));
    const plan = planImport("other", "blog-copy", ws);
    assert.equal(plan.creates, true);
    applyImport("other", "blog-copy", ws, { by: "test" });
    assert.ok(listWorkspaces("other").some((w) => w.name === "blog-copy"));
    assert.equal(readWorkspaceFile("other", "blog-copy", "flows/publish.md"), readWorkspaceFile("acme", "blog", "flows/publish.md"));
    assert.equal(fs.existsSync(path.join(workspaceDir("other", "blog-copy"), "memory/desk.md")), false);

    const one = readPackage(packageZip(packageOf("acme", "blog", "agent", "writer")));
    saveWorkspace("other", "empty", blankTemplateFiles("empty"));
    assert.deepEqual(planImport("other", "empty", one).needs.agents, ["researcher"], "a subagent it delegates to is named, not carried");
    // A flow or agent goes into a workspace that exists.
    assert.throws(() => planImport("other", "nowhere", one), (e: unknown) => e instanceof PackageError && e.status === 404);
  });
});

test("a single-file tool carries the script its run: names; without it, import names the script", () => {
  withData(() => {
    desk();
    const pkg = packageOf("acme", "blog", "agent", "editor");
    // editor has no skills: line, so it carries every workspace skill too.
    assert.deepEqual(pkg.files.map((f) => f.path), ["agents/editor/agent.md", "skills/house-style/SKILL.md", "skills/house-style/scripts/count.py", "tools/apply.md", "tools/programs/apply.mjs"]);
    saveWorkspace("acme", "bare", blankTemplateFiles("bare"));
    const without = { ...pkg, files: pkg.files.filter((f) => f.path !== "tools/programs/apply.mjs") };
    assert.deepEqual(planImport("acme", "bare", without).needs.scripts, ["tools/programs/apply.mjs"]);
    assert.deepEqual(planImport("acme", "bare", pkg).needs.scripts, []);
  });
});

test("identical text is identical: no final newline and CRLF are not 'would replace'", () => {
  withData(() => {
    saveWorkspace("acme", "data", [
      { path: "AGENTS.md", content: "---\nname: data\n---\n" },
      { path: "tools/apply/roles.json", content: "{\n  \"a\": 1\n}" },
      { path: "tools/apply/rows.csv", content: "a,b\r\n1,2\r\n" },
    ]);
    const pkg = readPackage(packageZip(packageOf("acme", "data", "workspace")));
    const plan = planImport("acme", "data", pkg);
    assert.deepEqual(plan.overwritten, []);
    assert.equal(plan.unchanged.length, 3);
  });
});

test("a workspace package with no AGENTS.md still makes a workspace", () => {
  withData(() => {
    const z = zip([{ path: "agents/a/agent.md", data: Buffer.from("---\nname: a\ndescription: A.\n---\n\nx\n") }, { path: MANIFEST_FILE, data: Buffer.from(JSON.stringify({ format: "foldrun-package", version: 1, kind: "workspace", name: "lab", workspace: "lab" })) }]);
    const pkg = readPackage(z);
    const plan = planImport("acme", "lab", pkg);
    assert.ok(plan.creates && plan.added.includes("AGENTS.md"));
    const r = applyImport("acme", "lab", pkg);
    assert.ok(r.written.includes("AGENTS.md"));
    assert.ok(fs.existsSync(path.join(workspaceDir("acme", "lab"), "AGENTS.md")));
  });
});

test("readPackage skips what an import never writes, and lists it; refuses escapes and non-text", () => {
  const z = (files: Record<string, string>) => zip(Object.entries(files).map(([p, c]) => ({ path: p, data: Buffer.from(c) })));
  const skippy = readPackage(z({
    "AGENTS.md": "---\nname: x\n---\n",
    "memory/x.md": "y",
    "agents/a/agent.md": agent("a"),
    "agents/a/state/s.json": "{}",
    "secrets.json": "{}",
    ".gitignore": "x",
    "CLAUDE.md": "x",
    "runs/scripts/x.json": "{}",
    "storage/scripts/run.sh": "echo",
    "foo/scripts/x.js": "1",
    "tools/cms/.env": "KEY=secret",
  }));
  assert.deepEqual(skippy.files.map((f) => f.path), ["AGENTS.md", "agents/a/agent.md"]);
  assert.deepEqual(skippy.skipped, [".gitignore", "CLAUDE.md", "agents/a/state/s.json", "foo/scripts/x.js", "memory/x.md", "runs/scripts/x.json", "secrets.json", "storage/scripts/run.sh", "tools/cms/.env"]);
  assert.throws(() => readPackage(z({ "memory/x.md": "y" })), /no files to import/);
  assert.throws(() => readPackage(Buffer.from("garbage")), (e: unknown) => e instanceof PackageError && e.status === 400);
  assert.throws(
    () => readPackage(zip([{ path: "agents/a/agent.md", data: Buffer.from([0xff, 0xfe, 0x00]) }])),
    /not UTF-8/,
  );
  assert.throws(() => readPackage(z({ [MANIFEST_FILE]: JSON.stringify({ format: "foldrun-package", version: 9 }), "AGENTS.md": "x" })), /newer/);
  // A Mac's "Compress" of the folder: one top directory, plus __MACOSX noise.
  const hand = readPackage(z({ "blog/AGENTS.md": "---\nname: blog\n---\n", "blog/flows/f.md": "1. [[a]] — x\n", "blog/.gitignore": "x", "__MACOSX/blog/._AGENTS.md": "junk" }));
  assert.equal(hand.manifest.kind, "workspace");
  assert.deepEqual(hand.files.map((f) => f.path), ["AGENTS.md", "flows/f.md"]);
});

test("audit: an import that cannot be written is refused before anything is written", () => {
  withData(() => {
    saveWorkspace("acme", "w", [{ path: "AGENTS.md", content: "---\nname: w\n---\n" }, { path: "knowledge/x.md", content: "---\ntype: Fact\n---\n\nx\n" }]);
    const pkg = readPackage(zip([
      { path: "knowledge/a.md", data: Buffer.from("---\ntype: Fact\n---\n\na\n") },
      { path: "knowledge/x.md/y.md", data: Buffer.from("---\ntype: Fact\n---\n\ny\n") },
    ]));
    assert.throws(() => applyImport("acme", "w", pkg), (e: unknown) => e instanceof PackageError && e.status === 409 && /is a file/.test(e.message));
    assert.equal(fs.existsSync(path.join(workspaceDir("acme", "w"), "knowledge/a.md")), false, "nothing written");
    // A symlink on the way is refused too.
    fs.mkdirSync(path.join(workspaceDir("acme", "w"), "tools"), { recursive: true });
    fs.symlinkSync("/tmp", path.join(workspaceDir("acme", "w"), "tools/job"));
    const viaLink = readPackage(zip([{ path: "tools/job/x.sh", data: Buffer.from("echo\n") }]));
    assert.throws(() => applyImport("acme", "w", viaLink), /is a link/);
  });
});

test("audit: a flow named differently from its file, single-file skills, no skills: line, comma lists", () => {
  withData(() => {
    saveWorkspace("acme", "w", [
      { path: "AGENTS.md", content: "---\nname: w\n---\n" },
      { path: "flows/publish-v2.md", content: "---\nname: publish\ntrigger: manual\n---\n\n1. [[writer]] — Draft.\n2. [[flow:announce-it]] — Tell.\n" },
      { path: "flows/announce.md", content: "---\nname: announce-it\ntrigger: manual\n---\n\n1. [[writer]] — Say.\n" },
      { path: "agents/writer/agent.md", content: agent("writer", "tools: read, cms\nsubagents: helper, aide\nsecrets: CMS_TOKEN, OTHER\nskills: [house-style]\n") },
      { path: "agents/helper/agent.md", content: agent("helper", "skills: []\n") },
      { path: "agents/aide/agent.md", content: agent("aide", "skills: []\n") },
      { path: "agents/plain/agent.md", content: "---\nname: plain\ndescription: p.\n---\n\nUse ${PATH} in the shell.\n" },
      { path: "tools/cms.md", content: "---\nname: cms\nbase: https://cms.example\n---\n" },
      { path: "skills/house-style.md", content: "---\nname: house-style\ndescription: How we write.\n---\n\nShort.\n" },
      { path: "skills/tone/SKILL.md", content: "---\nname: tone\ndescription: Tone.\n---\n\nWarm.\n" },
    ]);
    const flow = packageOf("acme", "w", "flow", "publish").files.map((f) => f.path);
    for (const p of ["flows/publish-v2.md", "flows/announce.md", "tools/cms.md", "agents/helper/agent.md", "agents/aide/agent.md", "skills/house-style.md"]) assert.ok(flow.includes(p), p);
    assert.ok(!flow.includes("skills/tone/SKILL.md"), "writer names its skills");
    // plain has no skills: line — the runtime gives it every skill, so the package carries them.
    const plain = packageOf("acme", "w", "agent", "plain").files.map((f) => f.path);
    assert.ok(plain.includes("skills/house-style.md") && plain.includes("skills/tone/SKILL.md"), plain.join(","));

    saveWorkspace("acme", "bare", blankTemplateFiles("bare"));
    const plan = planImport("acme", "bare", readPackage(packageZip(packageOf("acme", "w", "flow", "publish"))));
    assert.deepEqual(plan.needs.flows, []);
    assert.deepEqual(plan.needs.skills, []);
    assert.deepEqual(plan.needs.tools, []);
    assert.deepEqual(plan.needs.agents, []);
    assert.deepEqual(plan.needs.secrets, ["CMS_TOKEN", "OTHER"]);
    // ${PATH} in prose is a shell variable, not a secret to set.
    assert.deepEqual(planImport("acme", "bare", readPackage(packageZip(packageOf("acme", "w", "agent", "plain")))).needs.secrets, []);
  });
});

test("audit: a deployed file over 512 KB round-trips; code is executable on both import paths", () => {
  withData(() => {
    const big = "a,b\n" + "1,2\n".repeat(200_000);
    saveWorkspace("acme", "w", [
      { path: "AGENTS.md", content: "---\nname: w\n---\n" },
      { path: "knowledge/big.csv", content: big },
      { path: "tools/p/tool.md", content: "---\nname: p\nrun: run.mjs\n---\n" },
      { path: "tools/p/run.mjs", content: "console.log(1)\n" },
    ]);
    const pkg = readPackage(packageZip(packageOf("acme", "w", "workspace")));
    assert.ok(pkg.files.some((f) => f.path === "knowledge/big.csv"));
    applyImport("acme", "made", pkg);
    assert.ok(fs.statSync(path.join(workspaceDir("acme", "made"), "tools/p/run.mjs")).mode & 0o100, "executable when created");
    saveWorkspace("acme", "merge", blankTemplateFiles("merge"));
    applyImport("acme", "merge", pkg, { overwrite: true });
    assert.ok(fs.statSync(path.join(workspaceDir("acme", "merge"), "tools/p/run.mjs")).mode & 0o100, "executable when merged");
  });
});

test("audit: apply refuses when the workspace came or went since the caller checked", () => {
  withData(() => {
    desk();
    const ws = readPackage(packageZip(packageOf("acme", "blog", "workspace")));
    assert.throws(() => applyImport("acme", "blog", ws, { expect: "create" }), (e: unknown) => e instanceof PackageError && e.status === 409);
    assert.throws(() => applyImport("acme", "nope", ws, { expect: "merge" }), (e: unknown) => e instanceof PackageError && e.status === 409);
  });
});

test("a package carries a skill's attachments through both a new and an existing project", () =>
  withData(() => {
    desk();
    const rel = "skills/house-style/logo.png";
    const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    fs.writeFileSync(path.join(workspaceDir("acme", "blog"), rel), bytes);
    const pkg = readPackage(packageZip(packageOf("acme", "blog", "workspace")));
    applyImport("acme", "copy", pkg, {});
    const file = path.join(workspaceDir("acme", "copy"), rel);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.ok(planImport("acme", "copy", pkg).unchanged.includes(rel));
    fs.writeFileSync(file, "old");
    applyImport("acme", "copy", pkg, { overwrite: true });
    assert.deepEqual(fs.readFileSync(file), bytes);
  }));

test("merging a skill named memory never generates a bundle log or index", () =>
  withData(() => {
    desk();
    const dir = path.join(workspaceDir("acme", "blog"), "skills/memory");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "SKILL.md"), "---\ndescription: Recall.\n---\n");
    fs.writeFileSync(path.join(dir, "index.md"), "My index\n");
    const pkg = readPackage(packageZip(packageOf("acme", "blog", "workspace")));
    saveWorkspace("acme", "merge", blankTemplateFiles("merge"));
    applyImport("acme", "merge", pkg, { overwrite: true });
    const copied = path.join(workspaceDir("acme", "merge"), "skills/memory");
    assert.equal(fs.readFileSync(path.join(copied, "index.md"), "utf8"), "My index\n");
    assert.ok(!fs.existsSync(path.join(copied, "log.md")));
  }));

test("merging a skill journals exactly the normalized bytes on disk", () =>
  withData(() => {
    desk();
    const rel = "skills/house-style/notes.md";
    fs.writeFileSync(path.join(workspaceDir("acme", "blog"), rel), "house rules  \n\n");
    const pkg = readPackage(packageZip(packageOf("acme", "blog", "workspace")));
    saveWorkspace("acme", "merge", blankTemplateFiles("merge"));
    const result = applyImport("acme", "merge", pkg, { overwrite: true });
    const written = fs.readFileSync(path.join(workspaceDir("acme", "merge"), rel), "utf8");
    assert.equal(written, "house rules\n");
    assert.equal(readRevisionLocal("acme", "merge", result.revision!, rel)!.files[0].after, written);
  }));

test("an interrupted multi-file package merge finishes from its existing journal", () =>
  withData(() => {
    desk();
    saveWorkspace("acme", "merge", blankTemplateFiles("merge"));
    const dir = workspaceDir("acme", "merge");
    const crash = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs";
      import { applyImport, packageOf, packageZip, readPackage } from ${JSON.stringify(new URL("../src/package.ts", import.meta.url).href)};
      const pkg = readPackage(packageZip(packageOf("acme", "blog", "workspace")));
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        rename(from, to);
        if (String(to).startsWith(${JSON.stringify(dir + "/agents/")})) process.exit(77);
      };
      applyImport("acme", "merge", pkg, { overwrite: true });
    `], { encoding: "utf8" });
    assert.equal(crash.status, 77, crash.stderr);
    recoverDeploy(dir);
    for (const rel of ["agents/writer/agent.md", "skills/house-style/SKILL.md", "tools/cms.md"]) {
      assert.equal(readWorkspaceFile("acme", "merge", rel), readWorkspaceFile("acme", "blog", rel));
    }
  }));
