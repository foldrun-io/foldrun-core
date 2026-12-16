// refreshCatalogSoon: the editor's completions and the flows page refresh a
// gateway's catalogue behind the request, at most once per five minutes per
// gateway whether the fetch worked or not — a failing gateway was fetched
// again on every keystroke. 30 Oct 2026.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-catalog-soon-"));
const { refreshCatalogSoon, CATALOG_RETRY_MS } = await import("../src/catalog.ts");

test("one attempt per gateway per retry window, failed or not; another gateway is its own", async () => {
  let calls = 0;
  const failing = async () => {
    calls++;
    throw new Error("unreachable");
  };
  const t0 = 1_000_000;
  assert.equal(refreshCatalogSoon("https://gw.example.com", failing, t0), true);
  assert.equal(refreshCatalogSoon("https://gw.example.com", failing, t0 + 1), false, "in flight or just failed: not again");
  assert.equal(refreshCatalogSoon("https://gw.example.com", failing, t0 + CATALOG_RETRY_MS - 1), false);
  assert.equal(refreshCatalogSoon("https://other.example.com", failing, t0 + 1), true, "keyed by gateway");
  assert.equal(refreshCatalogSoon("https://gw.example.com", failing, t0 + CATALOG_RETRY_MS), true, "tried again once the window passes");
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 3);
});

test("a fresh catalogue on disk is never fetched for", () => {
  const base = "https://fresh.example.com";
  // The cache file loadCatalog writes: catalog/<hostname>.json under the data root.
  const file = path.join(process.env.FOLDRUN_DATA!, "catalog", "fresh.example.com.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ baseUrl: base, fetchedAt: new Date().toISOString(), models: [] }));
  let calls = 0;
  const load = async () => {
    calls++;
  };
  assert.equal(refreshCatalogSoon(base, load), false);
  assert.equal(calls, 0);
});

test("two cold editors share one in-flight listing; a declared model is offered immediately", async () => {
  const { gatewayCompletions } = await import("../src/catalog.ts");
  const base = "https://cold.example.com";
  const { promise, resolve } = Promise.withResolvers<void>();
  assert.equal(refreshCatalogSoon(base, async () => {
    await promise;
    const file = path.join(process.env.FOLDRUN_DATA!, "catalog", "cold.example.com.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ baseUrl: base, fetchedAt: new Date().toISOString(), models: [
      { id: "discovered", contextLength: null, promptPrice: null, completionPrice: null },
    ] }));
  }), true);
  const cold = [gatewayCompletions(base, []), gatewayCompletions(base, [])];
  const declared = [{ id: "mapped", hint: "custom" }];
  assert.deepEqual(await gatewayCompletions(base, declared), declared);
  resolve();
  for (const models of await Promise.all(cold)) assert.deepEqual(models.map((m) => m.id), ["discovered"]);
});

test("a fresh legacy path catalogue cannot supply or suppress a root refresh", async () => {
  const base = "https://legacy.example.com";
  const file = path.join(process.env.FOLDRUN_DATA!, "catalog", "legacy.example.com.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ baseUrl: base + "/other", fetchedAt: new Date().toISOString(), models: [] }));
  const { readCatalog } = await import("../src/catalog.ts");
  assert.equal(readCatalog(base), null);
  assert.ok(readCatalog(base + "/other/"));
  assert.equal(refreshCatalogSoon(base, async () => {}), true);
});

test("provider model listings use the provider's wire format", async (t) => {
  const { gatewayCompletions } = await import("../src/catalog.ts");
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(url);
    return Response.json({ data: [{ id: "listed" }] });
  });
  const base = "https://formats.example/gateway/v1/";
  for (const format of ["openai", "responses", "anthropic"]) {
    assert.equal((await gatewayCompletions(base, [], format))[0].id, "listed");
  }
  assert.deepEqual(urls, ["https://formats.example/gateway/v1/models", "https://formats.example/gateway/v1/v1/models"]);
});

test("a stalled gateway leaves the vocabulary request free to finish", async (t) => {
  const { gatewayCompletions } = await import("../src/catalog.ts");
  const gate = Promise.withResolvers<Response>();
  t.mock.method(globalThis, "fetch", () => gate.promise);
  const base = "https://stalled.example";
  try {
    const result = await Promise.race([gatewayCompletions(base, []), new Promise((resolve) => {
      const timer = setTimeout(() => resolve("still waiting"), 1500);
      t.after(() => clearTimeout(timer));
    })]);
    assert.deepEqual(result, []);
  } finally {
    gate.resolve(Response.json({ data: [{ id: "eventually" }] }));
  }
  await new Promise((r) => setImmediate(r));
  assert.equal((await gatewayCompletions(base, []))[0].id, "eventually");
});

test("an incomplete gateway URL has no catalogue and keeps its declared names", async () => {
  const { gatewayCompletions, readCatalog } = await import("../src/catalog.ts");
  const declared = [{ id: "configured", hint: "" }];
  assert.equal(readCatalog("gateway.local"), null);
  assert.deepEqual(await gatewayCompletions("gateway.local", declared), declared);
  assert.deepEqual(await gatewayCompletions("gateway.local", []), []);
});
