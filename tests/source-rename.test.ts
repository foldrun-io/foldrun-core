import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { planWorkspaceRename, planLibraryRename } from "../src/source-rename.ts";
import { recoverDeploy } from "../src/deploy-journal.ts";
import { sourceLinkGraph } from "../src/source-links.ts";
import { KINDS } from "../src/kinds.ts";

let data: string, desk: string;
beforeEach(() => {
  data = fs.mkdtempSync(path.join(os.tmpdir(), "source-rename-"));
  process.env.FOLDRUN_DATA = data;
  desk = path.join(data, "team/workspaces/desk");
});
afterEach(() => {
  delete process.env.FOLDRUN_DATA;
  fs.rmSync(data, { recursive: true, force: true });
});
function write(rel: string, content: string, dir = desk) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
}
const read = (rel: string) => fs.readFileSync(path.join(desk, rel), "utf8");
const plan = (from: string, to: string, refs = true) => planWorkspaceRename("team", "desk", from, to, refs);

for (const kind of Object.values(KINDS)) {
  test("rename " + kind.kind + " with callers in the same revision", () => {
    const old = kind.file("old"),
      next = kind.file("next");
    const isFolder = old.split("/").length === 3;
    const source = isFolder ? path.dirname(old) : old;
    const destination = isFolder ? path.dirname(next) : next;
    write(old, "---\nname: old\n---\n");
    const link = kind.kind === "flows" ? "flow:old" : "old";
    write("AGENTS.md", "See [[" + link + "]].\n");
    const graph = () => sourceLinkGraph([{ dir: desk, prefix: "" }]);
    assert.equal(graph().get("AGENTS.md")?.links[0]?.path, old);
    assert.equal(graph().get(old)?.backlinks[0]?.path, "AGENTS.md");
    const preview = plan(source, destination);
    assert.ok(preview.changed.includes("AGENTS.md"));
    assert.ok(fs.existsSync(path.join(desk, old)));
    preview.commit();
    assert.equal(graph().get("AGENTS.md")?.links[0]?.path, next);
    assert.equal(graph().get(next)?.backlinks[0]?.path, "AGENTS.md");
    assert.equal(fs.existsSync(path.join(desk, old)), false);
    assert.ok(fs.existsSync(path.join(desk, next)));
    assert.equal(read("AGENTS.md"), "See [[" + link.replace("old", "next") + "]].\n");
  });
}

test("agent rename updates list fields, eval and flow options, and preserves other field values", () => {
  write("agents/old/agent.md", "---\nname: old\n---\n");
  write("agents/caller/agent.md", "---\nagents: [old, older]\nsubagents:\n  - old\nowner: old\n---\n");
  write("evals/check.md", "---\nagent: old\n---\n");
  write("flows/test.md", "1. [[old]]\n   on-fail: [[old]]\n   delegate: old, older\n");
  plan("agents/old", "agents/new").commit();
  assert.match(read("agents/caller/agent.md"), /agents:.*new/s);
  assert.match(read("agents/caller/agent.md"), /owner: old/);
  assert.match(read("evals/check.md"), /agent: new/);
  assert.equal(read("flows/test.md"), "1. [[new]]\n   on-fail: [[new]]\n   delegate: new, older\n");
});

test("authored folders in flows and evals can be moved", () => {
  for (const shelf of ["flows", "evals"]) {
    write(shelf + "/drafts/example.md", "notes");
    plan(shelf + "/drafts", shelf + "/archive").commit();
    assert.equal(read(shelf + "/archive/example.md"), "notes");
  }
});

test("private knowledge links follow a folder move only inside their agent", () => {
  write("agents/one/knowledge/topics/old.md", "entry");
  write("agents/one/agent.md", "[[topics/old]]");
  write("agents/two/agent.md", "[[topics/old]]");
  plan("agents/one/knowledge/topics", "agents/one/knowledge/notes").commit();
  assert.equal(read("agents/one/agent.md"), "[[notes/old]]");
  assert.equal(read("agents/two/agent.md"), "[[topics/old]]");
});

test("references follow a declared name that differs from the source filename", () => {
  write("flows/draft.md", "---\nname: published\n---\n");
  write("evals/case.md", "---\nflow: published\n---\n");
  write("AGENTS.md", "[[flow:published]]");
  plan("flows/draft.md", "flows/live.md").commit();
  assert.match(read("flows/live.md"), /name: live/);
  assert.match(read("evals/case.md"), /flow: live/);
  assert.equal(read("AGENTS.md"), "[[flow:live]]");
});

test("organization move rewrites consumers and leaves a project override alone", () => {
  const lib = path.join(data, "team/library");
  write("skills/old/SKILL.md", "---\nname: old\n---\n", lib);
  for (const project of ["desk", "other"])
    write("agents/a/agent.md", "---\nskills: [old]\n---\n", path.join(data, "team/workspaces", project));
  write("skills/old.md", "local", path.join(data, "team/workspaces/other"));
  const p = planLibraryRename("team", "skills/old", "skills/new", true, ["desk", "other"]);
  assert.deepEqual([...p.projectFiles.keys()], ["desk"]);
  p.commit();
  assert.match(read("agents/a/agent.md"), /new/);
  assert.match(fs.readFileSync(path.join(data, "team/workspaces/other/agents/a/agent.md"), "utf8"), /old/);
});

test("folder cycles, unsafe names and clashes fail before publication", () => {
  write("agents/a/agent.md", "a");
  write("agents/b/agent.md", "b");
  for (const target of [
    "agents/b",
    "agents/a/child",
    "agents/Bad",
    "../elsewhere",
    "runs/a",
    ".repo.json",
    "state/a",
    "storage/a",
  ]) {
    assert.throws(() => plan("agents/a", target), target);
  }
  write("AGENTS.md", "[[a]]");
  plan("agents/a", "agents/c", false).commit();
  assert.equal(read("AGENTS.md"), "[[a]]");
});

test("retained trigger and once cursors move, including a watch and a pending occurrence", () => {
  write("flows/old.md", "1. [[worker]]");
  const cursor = { lastFired: { "team/desk/old@at": "2026-12-19T01:00:00Z" }, watches: { "team/desk/old": { hash: "abc" } } };
  write("schedule.json", JSON.stringify(cursor), data);
  write("triggers.json", JSON.stringify({ pending: { "team/desk/old": { id: "burst", body: "payload" } } }), data);
  plan("flows/old.md", "flows/next.md").commit();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, "schedule.json"), "utf8")), {
    lastFired: { "team/desk/next@at": cursor.lastFired["team/desk/old@at"] },
    watches: { "team/desk/next": { hash: "abc" } },
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, "triggers.json"), "utf8")), {
    pending: { "team/desk/next": { id: "burst", body: "payload" } },
  });
});

test("rotated and header-only URLs follow two renames, even when the old name is reused", async () => {
  const { rotateWebhook, webhookPath, webhookHeaderPath, webhookToken } = await import("../src/webhook.ts");
  const { inboundId, openInboundId } = await import("../src/inbound.ts");
  write("flows/start.md", "---\ntrigger: webhook\na2a: {publish: true, name: start}\n---\n");
  const urls = (name: string) => [
    webhookPath("team", "desk", name),
    webhookHeaderPath("team", "desk", name, "webhook"),
    webhookPath("team", "desk", name, "email"),
    "/v1/inbound/" + inboundId("a2a", "team", "desk", name),
  ];
  rotateWebhook("team", "desk", "start");
  const original = urls("start");
  const token = webhookToken("team", "desk", "start");
  plan("flows/start.md", "flows/middle.md").commit();
  plan("flows/middle.md", "flows/end.md").commit();
  assert.match(read("flows/end.md"), /name: end/);
  assert.deepEqual(urls("end"), original);
  assert.equal(webhookToken("team", "desk", "end"), token);
  write("flows/start.md", "---\ntrigger: webhook\n---\n");
  assert.notEqual(webhookToken("team", "desk", "start"), token);
  for (const url of original) assert.equal(openInboundId(url.split("/").pop()!)?.name, "end");
  assert.deepEqual(Object.keys(JSON.parse(read("hooks.json"))), ["end"]);
});

test("every interrupted journal rename recovers to the complete old or new tree", (t) => {
  for (let stop = 1; stop < 180; stop++) {
    const project = "crash-" + stop;
    const dir = path.join(data, "team/workspaces", project);
    write("agents/a/agent.md", "---\nname: a\n---\n", dir);
    write("AGENTS.md", "[[a]]", dir);
    const change = planWorkspaceRename("team", project, "agents/a", "agents/b");
    let calls = 0;
    for (const method of ["mkdirSync", "writeFileSync", "fchmodSync", "fsyncSync", "renameSync", "rmSync"] as const) {
      const original = fs[method];
      t.mock.method(fs, method, (...args: unknown[]) => {
        const result = Reflect.apply(original, fs, args);
        if (++calls === stop) throw new Error("power loss");
        return result;
      });
    }
    try {
      change.commit();
    } catch (err) {
      assert.match(String(err), /power loss/);
    } finally {
      t.mock.restoreAll();
    }
    recoverDeploy(dir);
    const newTree = fs.existsSync(path.join(dir, "agents/b/agent.md"));
    assert.notEqual(fs.existsSync(path.join(dir, "agents/a/agent.md")), newTree);
    assert.equal(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8"), newTree ? "[[b]]" : "[[a]]");
    assert.match(
      fs.readFileSync(path.join(dir, newTree ? "agents/b/agent.md" : "agents/a/agent.md"), "utf8"),
      newTree ? /name: b/ : /name: a/,
    );
    if (calls < stop) return;
  }
  assert.fail("fault injection did not exhaust journal renames");
});

test("a flow rename recovers source, references, rotation, pending and schedule at every journal boundary", async (t) => {
  const { withFlowRenameLocks } = await import("../src/flow-rename-state.ts");
  const { rotateWebhook, webhookPath } = await import("../src/webhook.ts");
  for (let stop = 1; stop < 200; stop++) {
    const project = "flow-crash-" + stop;
    const dir = path.join(data, "team/workspaces", project);
    write("flows/start.md", "---\nname: start\ntrigger: webhook\n---\n", dir);
    write("AGENTS.md", "[[flow:start]]", dir);
    const key = "team/" + project + "/";
    write("schedule.json", JSON.stringify({ lastFired: { [key + "start@at"]: "then" } }), data);
    write("triggers.json", JSON.stringify({ pending: { [key + "start"]: { id: "event" } } }), data);
    const address = rotateWebhook("team", project, "start");
    const change = planWorkspaceRename("team", project, "flows/start.md", "flows/end.md");
    let calls = 0;
    await withFlowRenameLocks("team", project, async () => {
      for (const method of ["mkdirSync", "writeFileSync", "fchmodSync", "fsyncSync", "renameSync", "rmSync"] as const) {
        const original = fs[method];
        t.mock.method(fs, method, (...args: unknown[]) => {
          const value = Reflect.apply(original, fs, args);
          if (++calls === stop) throw new Error("power loss");
          return value;
        });
      }
      try {
        change.commit();
      } catch (err) {
        assert.match(String(err), /power loss/);
      } finally {
        t.mock.restoreAll();
      }
    });
    recoverDeploy(dir);
    recoverDeploy(dir);
    const current = fs.existsSync(path.join(dir, "flows/end.md")) ? "end" : "start";
    assert.deepEqual(fs.readdirSync(path.join(dir, "flows")), [current + ".md"]);
    assert.equal(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8"), "[[flow:" + current + "]]");
    assert.equal(webhookPath("team", project, current), address);
    if (current === "end") {
      const retry = planWorkspaceRename("team", project, "flows/start.md", "flows/end.md");
      assert.ok(retry.replayed);
      retry.commit();
    }
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, "hooks.json"), "utf8"))), [current]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, "schedule.json"), "utf8")), {
      lastFired: { [key + current + "@at"]: "then" },
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, "triggers.json"), "utf8")), {
      pending: { [key + current]: { id: "event" } },
    });
    if (calls < stop) return;
  }
  assert.fail("fault injection did not exhaust flow rename steps");
});

test("a rename waits for the active tick and deliveries before switching names", async () => {
  const {withDeliveryFence, withFlowRenameLocks, withSchedulerFence} = await import("../src/flow-rename-state.ts");
  write("flows/start.md", "---\ntrigger: webhook\n---\n");
  const tickEntered = Promise.withResolvers<void>();
  const releaseTick = Promise.withResolvers<void>();
  const deliveryEntered = Promise.withResolvers<void>();
  const releaseDelivery = Promise.withResolvers<void>();
  const tick = withSchedulerFence(async () => {
    tickEntered.resolve();
    await releaseTick.promise;
  });
  const delivery = withDeliveryFence("team", "desk", async () => {
    deliveryEntered.resolve();
    await releaseDelivery.promise;
  });
  await Promise.all([tickEntered.promise, deliveryEntered.promise]);
  const rename = () => plan("flows/start.md", "flows/end.md").commit();
  assert.throws(rename, /busy/);
  const queued = withFlowRenameLocks("team", "desk", async () => rename());
  releaseTick.resolve();
  await tick;
  assert.ok(fs.existsSync(path.join(desk, "flows/start.md")));
  releaseDelivery.resolve();
  await Promise.all([delivery, queued]);
  assert.deepEqual(fs.readdirSync(path.join(desk, "flows")), ["end.md"]);
});

test("an agent that has run renames: its run outputs move with its folder, never checked as source", () => {
  write("agents/writer/agent.md", "---\nname: writer\n---\n");
  write("agents/writer/outputs/draft.md", "a run's draft\n");
  write("flows/publish.md", "1. [[writer]] — draft it\n");
  const preview = plan("agents/writer", "agents/author");
  assert.deepEqual(preview.moves.map((m: { from: string }) => m.from), ["agents/writer/agent.md"]);
  preview.commit();
  assert.ok(fs.existsSync(path.join(desk, "agents/author/agent.md")));
  assert.equal(read("flows/publish.md"), "1. [[author]] — draft it\n");
  assert.equal(read("agents/author/outputs/draft.md"), "a run's draft\n");
  assert.equal(fs.existsSync(path.join(desk, "agents/writer")), false);
});

test("typed fields, step options and scoped library references retain their locations", () => {
  const library = path.join(data, "team/library");
  write("skills/guide/SKILL.md", "", library);
  write("agents/writer/skills/guide/SKILL.md", "");
  write("agents/writer/agent.md", "---\nskills: [guide]\ntools: [read, absent]\n---\n[[flow:daily]]");
  write("agents/editor/agent.md", "---\nskills: [guide]\n---\n");
  write("flows/daily.md", "1. [[writer]]\n   on-fail: [[missing]]\n   delegate: editor, writer");
  write("evals/check.md", "---\nagent: writer\n---\n");
  const graph = sourceLinkGraph([{ dir: desk, prefix: "" }, { dir: library, prefix: "library/", library: true }]);
  const writer = graph.get("agents/writer/agent.md")!;
  assert.deepEqual(writer.links.map(e => [e.field, e.path, e.line]), [
    ["tools", null, 3], ["skills", "agents/writer/skills/guide/SKILL.md", 2], ["wikilink", "flows/daily.md", 5]
  ]);
  assert.equal(writer.links[0].name, "absent");
  assert.deepEqual(writer.backlinks.map(e => [e.field, e.line]), [["agent", 2], ["step", 1], ["delegate", 3]]);
  assert.deepEqual(graph.get("flows/daily.md")?.links[1], {kind: "agent", name: "missing", field: "on-fail", line: 2, path: null});
  assert.equal(graph.get("library/skills/guide/SKILL.md")?.backlinks[0]?.path, "agents/editor/agent.md");
});

test("wikilinks in metadata and block-list entries retain their original lines through a rename", () => {
  write("agents/writer/agent.md", "");
  write("agents/editor/agent.md", "---\nsubagents:\n  - [[writer]]\n  - absent\ndescription: 'Ask [[writer]]'\n---\n");
  const roots = [{ dir: desk, prefix: "" }];
  const get = () => sourceLinkGraph(roots).get("agents/editor/agent.md")!.links;
  assert.deepEqual(get().map(e => [e.field, e.line]), [["subagents", 3], ["subagents", 4], ["wikilink", 5]]);
  plan("agents/writer", "agents/author").commit();
  assert.deepEqual(get().map(e => e.path), ["agents/author/agent.md", null, "agents/author/agent.md"]);
});
