import test from "node:test";
import assert from "node:assert/strict";
import { readLimits, limitKeysFor, CallCounter } from "../src/limits.ts";
import { GENERATE_TOOL, generateName } from "../src/generate-tool.ts";
import { withFormat } from "../src/generate-input.ts";
for (const tool of ["generate", "file_generate", GENERATE_TOOL]) {
  test(tool + " counts toward the shared Generate and PDF caps", () => {
    assert.deepEqual(limitKeysFor(tool, { format: "pdf" }), ["calls", "generate", "generate.pdf"]);
  });
}

test("generate caps apply per format and across the grant", () => {
  const { limits, problems } = readLimits({ "generate.pdf": 1, generate: 2 });
  assert.deepEqual(problems, []);
  assert.equal(readLimits({ "generate.exe": 1 }).problems.length, 1);
  const counter = new CallCounter(limits);
  const take = (format: string) => counter.take(limitKeysFor(GENERATE_TOOL, { format }));
  assert.ok(!take("pdf"));
  assert.ok(take("pdf"));
  assert.ok(!take("md"));
  assert.ok(take("txt"));
  assert.ok(!generateName("../a.pdf", "pdf"));
  assert.ok(generateName("گزارش.pdf", "pdf"));
});

test("a name without its ending gets it; the ending of another kind of file is still refused", () => {
  for (const [name, want] of [["Hello", "Hello.pdf"], ["گزارش", "گزارش.pdf"], ["v1.2", "v1.2.pdf"], ["A.PDF", "A.pdf"], ["a.pdf", "a.pdf"]]) {
    assert.equal(withFormat(name, "pdf"), want);
    assert.ok(generateName(want, "pdf"));
  }
  for (const name of ["deck.pptx", "../a", ""]) assert.ok(!generateName(withFormat(name, "pdf"), "pdf"), name);
  assert.equal(withFormat(undefined, "pdf"), undefined);
  for (const [name, want] of [["data.csv", "data.csv.gz"], ["backup.tar", "backup.tar.gz"], ["a.gz", "a.gz"], ["a", "a.gz"]]) assert.equal(withFormat(name, "gz"), want);
  assert.equal(withFormat("list", "yaml"), "list.yaml");
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildGenerateTools } from "../src/generate-tool.ts";
import { generateSource } from "../src/generate-source.ts";
test("cloud lease writes once under workspace storage, local agent refuses", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "generate-"));
  const token = "t".repeat(24);
  let requests = 0;
  const send: typeof fetch = async (url, init) => {
    requests++;
    assert.equal(String(url), "http://proxy/generate/" + token);
    assert.equal(init?.method, "POST");
    return new Response("hello");
  };
  const args = { format: "txt" as const, name: "note.txt", markdown: "hello" };
  const call = (url: string | null) => buildGenerateTools(url, root, send).generate.handler(args, {});
  assert.ok((await call(null)).isError);
  assert.ok(!(await call("http://proxy/e/" + token)).isError);
  assert.equal(fs.readFileSync(path.join(root, "storage", "note.txt"), "utf8"), "hello");
  assert.ok((await call("http://proxy/e/" + token)).isError);
  assert.equal(requests, 1);
});

test("Generate sends the remaining model budget and records the charge before another call", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "generate-"));
  const spend = { usd: 0, left: (): number => 0.01 - spend.usd };
  const requests: unknown[] = [];
  const send: typeof fetch = async (_, init) => {
    requests.push(JSON.parse(String(init?.body)).max_usd);
    return new Response("hello", { headers: { "x-foldrun-cost-usd": "0.01" } });
  };
  const tool = buildGenerateTools("http://proxy/e/" + "t".repeat(24), root, send, spend).generate;
  const call = (name: string) => tool.handler({format:"txt", name, markdown:"hello"}, {});
  assert.ok(!(await call("first.txt")).isError);
  assert.deepEqual(requests, [0.01]);
  assert.equal(spend.usd, 0.01);
  assert.ok((await call("second.txt")).isError);
  assert.equal(requests.length, 1);
});

test("a local Generate refusal is not a paid second opinion", async () => {
  const { paidSecondRan } = await import("../src/runner.ts");
  const events = [{type:"tool", text:GENERATE_TOOL}];
  assert.equal(paidSecondRan(events), false);
  assert.equal(paidSecondRan(events, true), true);
});

import { buildSecondTools } from "../src/second-tool.ts";

test("a Generate-only step blocks retries after a cloud call but allows local refusals", async t => {
  const { agentContext, dropRetrySafe } = await import("../src/runner.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "generate-agent-"));
  const dir = path.join(root, "desk", "agents", "maker");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "agent.md"), "---\nname: maker\ntools: [generate]\n---\nMake a file.");
  const old = process.env.FOLDRUN_RUN_ISOLATION;
  t.after(() => {
    if (old === undefined) delete process.env.FOLDRUN_RUN_ISOLATION;
    else process.env.FOLDRUN_RUN_ISOLATION = old;
    fs.rmSync(root, { recursive: true });
  });
  const safe = () => {
    const ctx = agentContext(dir, "acme", [], {}, null, true);
    assert.ok(ctx.generateTool);
    return dropRetrySafe(ctx.outward, [{ type: "tool", text: GENERATE_TOOL }]);
  };
  delete process.env.FOLDRUN_RUN_ISOLATION;
  assert.equal(safe(), true);
  process.env.FOLDRUN_RUN_ISOLATION = "container";
  assert.equal(safe(), false);
});

function paidTools(t: import("node:test").TestContext, answer: () => Response) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "generate-paid-"));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const egress = "http://proxy/e/" + "t".repeat(24);
  const spend = { usd: 0, left: (): number => 0.01 - spend.usd };
  const requests: number[] = [];
  const send: typeof fetch = async (_, init) => {
    requests.push(JSON.parse(String(init?.body)).max_usd);
    await new Promise(resolve => setImmediate(resolve));
    return answer();
  };
  const generate = buildGenerateTools(egress, root, send, spend).generate;
  const second = buildSecondTools({
    egress, tools: ["debate"], model: "openai/gpt-x", agentDir: root,
    workspaceRoot: root, libraryRoot: root, spend, fetchImpl: send,
  });
  return {
    spend, requests,
    file: (name: string) => generate.handler({ format: "txt", name, markdown: "hello" }, {}),
    debate: () => second.call.debate({ topic: "cache?", position: "yes" }),
  };
}

for (const other of ["generate", "debate"]) {
  test("Generate shares one remaining charge with concurrent " + other, async t => {
    const { file, debate, requests, spend } = paidTools(t, () =>
      new Response("hello", { headers: { "x-foldrun-cost-usd": "0.01" } }));
    const [first, next] = await Promise.all([file("first.txt"), other === "generate" ? file("next.txt") : debate()]);
    assert.deepEqual(requests, [0.01]);
    assert.equal(spend.usd, 0.01);
    assert.ok(!first.isError && next.isError);
  });
}

test("Generate accounts for an error response's reported charge", async t => {
  const { file, spend } = paidTools(t, () => Response.json({ error: "failed" }, {
    status: 503, headers: { "x-foldrun-cost-usd": "0.004" },
  }));
  assert.ok((await file("first.txt")).isError);
  assert.equal(spend.usd, 0.004);
});

for (const failure of ["drop", "missing", "invalid"]) {
  test("unknown Generate charge blocks Generate and debate after " + failure, async t => {
    const { file, debate, requests } = paidTools(t, () => {
      if (failure === "drop") throw Error("connection lost");
      if (failure === "missing") return Response.json({ error: "failed" }, { status: 503 });
      return new Response("hello", { headers: { "x-foldrun-cost-usd": "invalid" } });
    });
    await file("first.txt");
    await file("next.txt");
    await debate();
    assert.deepEqual(requests, [0.01]);
  });
}

test("a partial Generate write leaves storage empty and the filename reusable", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "generate-write-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const send = async () => new Response("hello", { headers: { "x-foldrun-cost-usd": "0" } });
  const tool = buildGenerateTools("http://proxy/e/" + "t".repeat(24), root, send).generate;
  const call = () => tool.handler({ format: "txt", name: "note.txt", markdown: "hello" }, {});
  const write = fs.writeFileSync;
  const mock = t.mock.method(fs, "writeFileSync", (file, bytes, options) => {
    write(file, bytes.subarray(0, 2), options);
    throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  });
  assert.ok((await call()).isError);
  assert.equal(mock.mock.callCount(), 1);
  mock.mock.restore();
  assert.deepEqual(fs.readdirSync(path.join(root, "storage")), []);
  assert.ok(!(await call()).isError);
  assert.equal(fs.readFileSync(path.join(root, "storage/note.txt"), "utf8"), "hello");
});

test("Generate never replaces a file created during rendering", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "generate-race-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "storage/note.txt");
  const send = async () => {
    fs.writeFileSync(file, "original");
    return new Response("generated", { headers: { "x-foldrun-cost-usd": "0" } });
  };
  const tool = buildGenerateTools("http://proxy/e/" + "t".repeat(24), root, send).generate;
  assert.ok((await tool.handler({ format: "txt", name: "note.txt", markdown: "hello" }, {})).isError);
  assert.equal(fs.readFileSync(file, "utf8"), "original");
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["note.txt"]);
});

test("a source file carries its own pictures, and nothing from outside its folder", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "generate-src-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "generate-out-"));
  const put = (name: string, body: string) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), body);
    return path.join(root, name);
  };
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  put("img/لوگو.png", "LOGO");
  put("css/a.css", ".x{background:url(../img/bg.jpg)} .y{background:url('https://x.example/y.png')}");
  put("img/bg.jpg", "BG");
  fs.writeFileSync(path.join(outside, "secret.png"), "SECRET");
  fs.symlinkSync(path.join(outside, "secret.png"), path.join(root, "link.png"));

  assert.deepEqual(generateSource(put("deck.json", JSON.stringify({ slides: [{ image: "img/لوگو.png" }, { image: { path: "img/bg.jpg", alt: "sea" } }, { title: "a" }] })), root),
    { spec: { slides: [{ image: { base64: b64("LOGO") } }, { image: { base64: b64("BG"), alt: "sea" } }, { title: "a" }] } });

  const page = generateSource(put("p.html", `<link rel="stylesheet" href="css/a.css"><link rel="stylesheet" href="https://f.example/f.css"><a href="img/bg.jpg">x</a><img alt="a" src='img/%D9%84%D9%88%DA%AF%D9%88.png'><p style="background:url(img/bg.jpg)">`), root) as { spec: { html: string } };
  const jpg = `data:image/jpeg;base64,${b64("BG")}`;
  assert.equal(page.spec.html, `<style>.x{background:url(${jpg})} .y{background:url('https://x.example/y.png')}</style><link rel="stylesheet" href="https://f.example/f.css"><a href="img/bg.jpg">x</a><img alt="a" src="data:image/png;base64,${b64("LOGO")}"><p style="background:url(${jpg})">`);

  assert.deepEqual(generateSource(put("a.md", "# سلام"), root), { markdown: "# سلام" });
  assert.deepEqual(generateSource(put("a.svg", "<svg/>"), root), { spec: { svg: "<svg/>" } });
  assert.deepEqual(generateSource(put("two.html", "<p>") + "#a", root), { spec: { html: "<p>", artboard: "a" } });
  for (const [name, body, why] of [
    ["b.json", "{", /not valid JSON/],
    ["b.json", JSON.stringify({ slides: [{ image: path.join(outside, "secret.png") }] }), /outside this folder/],
    ["b.json", JSON.stringify({ slides: [{ image: "link.png" }] }), /outside this folder/],
    ["b.json", JSON.stringify({ slides: [{ image: "no.png" }] }), /no\.png is not there/],
    ["b.json", JSON.stringify({ slides: [{ image: "deck.json" }] }), /takes a \.png or \.jpg/],
    ["b.html", `<img src="../${path.basename(outside)}/secret.png">`, /outside this folder/],
  ] as const) assert.throws(() => generateSource(put(name, body), root), why, body);
  // Never a key beside the page: not as a stylesheet, not through a link, not as the source.
  put(".env", "K=SECRET");
  fs.symlinkSync(path.join(root, ".env"), path.join(root, "logo.png"));
  for (const [name, body, why] of [
    ["c.html", '<link rel="stylesheet" href=".env">', /not a \.css file/],
    ["c.html", '<img src="logo.png">', /logo\.png is not a/],
    ["c.json", '{"slides":[{"image":"logo.png"}]}', /logo\.png is not a/],
    [".env", "K=SECRET", /not a \.json/],
  ] as const) assert.throws(() => generateSource(put(name, body), root), why, body);
  // An account number keeps its digits.
  assert.match(JSON.stringify(generateSource(put("n.json", '{"rows":[[6037991234567890123, 1.5, 7]]}'), root)), /\[6037991234567890123,1\.5,7\]/);
  put("img/huge.jpg", "x".repeat(4 * 1024 * 1024));
  assert.throws(() => generateSource(put("b.html", `<img src="img/huge.jpg">`), root), /make them smaller/);
});

test("the tool makes a deck from its source, and again over the same name", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "generate-"));
  fs.mkdirSync(path.join(root, "storage"));
  fs.writeFileSync(path.join(root, "storage/deck.json"), `{"slides":[{"title":"One"}]}`);
  const sent: Record<string, unknown>[] = [];
  const tool = buildGenerateTools("http://proxy/e/" + "t".repeat(24), root, async (_, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response("v" + sent.length, { headers: { "x-foldrun-cost-usd": "0.02" } });
  }).generate;
  const call = (more: object) => tool.handler({ format: "pptx", name: "deck.pptx", template: "dark", source: "project/storage/deck.json", ...more }, {});
  assert.ok(!(await call({})).isError);
  assert.deepEqual(sent, [{ format: "pptx", name: "deck.pptx", template: "dark", spec: { slides: [{ title: "One" }] } }]);
  assert.ok((await call({})).isError);
  assert.ok((await call({ replace: true, markdown: "x" })).isError);
  assert.equal(sent.length, 1);
  assert.ok(!(await call({ replace: true })).isError);
  assert.equal(fs.readFileSync(path.join(root, "storage/deck.pptx"), "utf8"), "v2");
  assert.ok((await call({ replace: true, source: "../../etc/hosts" })).isError);
});
