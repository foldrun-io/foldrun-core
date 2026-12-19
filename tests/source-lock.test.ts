import assert from "node:assert/strict";
import test from "node:test";

test("source locks enforce guards registered by another module copy", async () => {
  const moduleUrl = new URL("../src/source-lock.ts", import.meta.url);
  const boot = await import(moduleUrl.href + "?boot");
  const route = await import(moduleUrl.href + "?route");
  const refusal = new Error("project is moving");
  try {
    boot.setSourceWriteGuard(async () => { throw refusal; });
    await assert.rejects(route.withSourceLock("source", "desk", async () => assert.fail("write was admitted")), refusal);
  } finally {
    boot.setSourceWriteGuard(async () => {});
  }
});
