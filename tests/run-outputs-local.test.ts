// The run-outputs contract (tests/run-outputs-contract.ts) against the pairings
// foldrun-core ships: fs blobs + local records, s3 blobs (an in-process fake
// endpoint) + local records, and — when FOLDRUN_TEST_MINIO_ENDPOINT is set — a
// real MinIO. The database pairing runs in foldrun-platform.
//
//   node --test tests/run-outputs-local.test.ts
//   FOLDRUN_TEST_MINIO_ENDPOINT=http://127.0.0.1:9000 FOLDRUN_TEST_MINIO_BUCKET=foldrun-test \
//   FOLDRUN_TEST_MINIO_KEY=… FOLDRUN_TEST_MINIO_SECRET=… node --test tests/run-outputs-local.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { fsBlobStore, s3BlobStore, bounded } from "../src/blob-store.ts";
import { localRunOutputStore, runOutputRecordFile } from "../src/run-outputs.ts";
import { s3Config } from "../src/storage.ts";
import { runOutputsContract, type Harness } from "./run-outputs-contract.ts";
import { fakeS3 } from "./fake-s3.ts";

const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-roc-"));

runOutputsContract("fs + local", async (): Promise<Harness> => {
  const root = mk();
  return {
    blobs: bounded(fsBlobStore(path.join(root, "objects")), { backoffMs: 1 }),
    store: localRunOutputStore(path.join(root, "records")),
    cleanup: async () => fs.rmSync(root, { recursive: true, force: true }),
  };
});

const S3_ENV = ["FOLDRUN_S3_ENDPOINT", "FOLDRUN_S3_BUCKET", "FOLDRUN_S3_ACCESS_KEY_ID", "FOLDRUN_S3_SECRET_ACCESS_KEY", "FOLDRUN_S3_PATH_STYLE"] as const;

async function withS3Env(env: Record<(typeof S3_ENV)[number], string>, close: () => Promise<void>): Promise<Harness> {
  const saved = Object.fromEntries(S3_ENV.map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const root = mk();
  return {
    blobs: bounded(s3BlobStore(s3Config()!), { backoffMs: 1 }),
    store: localRunOutputStore(path.join(root, "records")),
    cleanup: async () => {
      await close();
      for (const k of S3_ENV) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

runOutputsContract("s3(fake) + local", async () => {
  const server = await fakeS3("test-bucket");
  return withS3Env(
    { FOLDRUN_S3_ENDPOINT: server.endpoint, FOLDRUN_S3_BUCKET: "test-bucket", FOLDRUN_S3_ACCESS_KEY_ID: "AKIATEST", FOLDRUN_S3_SECRET_ACCESS_KEY: "secret-test", FOLDRUN_S3_PATH_STYLE: "true" },
    () => server.close(),
  );
});

if (process.env.FOLDRUN_TEST_MINIO_ENDPOINT) {
  // A real S3 API: conditional puts, ranges, listing and delete as a provider does them.
  runOutputsContract("MinIO + local", async () =>
    withS3Env(
      {
        FOLDRUN_S3_ENDPOINT: process.env.FOLDRUN_TEST_MINIO_ENDPOINT!,
        FOLDRUN_S3_BUCKET: process.env.FOLDRUN_TEST_MINIO_BUCKET ?? "foldrun-test",
        FOLDRUN_S3_ACCESS_KEY_ID: process.env.FOLDRUN_TEST_MINIO_KEY ?? "minioadmin",
        FOLDRUN_S3_SECRET_ACCESS_KEY: process.env.FOLDRUN_TEST_MINIO_SECRET ?? "minioadmin",
        FOLDRUN_S3_PATH_STYLE: "true",
      },
      async () => {},
    ),
  );
} else {
  test("run outputs [MinIO + local]: not run (FOLDRUN_TEST_MINIO_ENDPOINT is not set)", { skip: true }, () => assert.ok(true));
}

test("FOL-552: the local store's file for an agent is a fixed-length hash of its name, whatever the name", () => {
  for (const a of ["writer", "Writer", "_reviewer", ".hidden", "my agent", "a:b", "x".repeat(255), "résumé", "re\u0301sume\u0301"]) {
    assert.match(runOutputRecordFile(a), /^~[0-9a-f]{64}\.json$/, a);
  }
  assert.notEqual(runOutputRecordFile("résumé"), runOutputRecordFile("re\u0301sume\u0301"), "two names, two files");
  assert.notEqual(runOutputRecordFile("writer"), runOutputRecordFile("Writer"));
  for (const bad of ["", ".", "..", "a/b", "a\\b", "a\0", "lone\ud800", "\udc00x"]) assert.throws(() => runOutputRecordFile(bad), /illegal agent/, JSON.stringify(bad));
  assert.doesNotThrow(() => runOutputRecordFile("\ufffd"), "U+FFFD itself is a name");
});

const rec = (agent: string, extra: Partial<Record<string, unknown>> = {}) => ({ tenant: "acme", workspace: "desk", runId: "run-1", agent, manifest: "m".repeat(64), files: 1, bytes: 1, at: new Date().toISOString(), ...extra }) as never;

test("FOL-552: a record is found by what it says, never by its file's name: a legacy <agent>.json of another spelling is not dropped or replaced", async () => {
  const root = mk();
  try {
    const store = localRunOutputStore(root);
    const d = path.join(root, "acme", "desk", "run-1");
    fs.mkdirSync(d, { recursive: true });
    // written before FOL-552, under the agent's own name
    fs.writeFileSync(path.join(d, "Writer.json"), JSON.stringify({ tenant: "acme", workspace: "desk", runId: "run-1", agent: "Writer", manifest: "a".repeat(64), files: 1, bytes: 1, at: "x" }));
    assert.deepEqual(await store.drop({ tenant: "acme", workspace: "desk", runId: "run-1", agent: "writer" }), [], "writer is not Writer, even where the disk folds case");
    assert.deepEqual((await store.list("acme", "desk", "run-1")).map((r) => r.agent), ["Writer"]);
    await store.put(rec("writer"));
    assert.deepEqual((await store.list("acme", "desk", "run-1")).map((r) => r.agent).sort(), ["Writer", "writer"]);
    // the legacy record of the same agent is replaced, and answered as the one before
    const prev = await store.put(rec("Writer", { manifest: "b".repeat(64) }));
    assert.equal((prev as { manifest: string } | null)?.manifest, "a".repeat(64));
    assert.equal(fs.existsSync(path.join(d, "Writer.json")) && fs.readdirSync(d).includes("Writer.json"), false, "the legacy file is gone");
    assert.deepEqual((await store.list("acme", "desk", "run-1")).map((r) => `${r.agent}:${r.manifest[0]}`).sort(), ["Writer:b", "writer:m"]);
    const gone = await store.drop({ tenant: "acme", workspace: "desk", runId: "run-1", agent: "Writer" });
    assert.deepEqual(gone.map((r) => r.agent), ["Writer"]);
    assert.deepEqual((await store.list("acme", "desk", "run-1")).map((r) => r.agent), ["writer"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const notRoot = { skip: process.getuid?.() === 0 ? "root reads and writes anywhere" : false };

test("FOL-552: a workspace move that cannot rewrite a record says so, leaves every record where it was, and a retry moves them", notRoot, async () => {
  const root = mk();
  try {
    const store = localRunOutputStore(root);
    await store.put(rec("_reviewer"));
    await store.put(rec("writer"));
    const runDir = path.join(root, "acme", "desk", "run-1");
    fs.chmodSync(runDir, 0o555);
    try {
      await assert.rejects(store.move("acme", "desk", "desk2"));
    } finally {
      fs.chmodSync(runDir, 0o755);
    }
    assert.deepEqual((await store.list("acme", "desk", "run-1")).map((r) => r.agent).sort(), ["_reviewer", "writer"], "still under the old name");
    assert.equal(fs.readdirSync(runDir).filter((f) => f.endsWith(".tmp")).length, 0, "no temporary file left");
    await store.move("acme", "desk", "desk2");
    const moved = await store.list("acme", "desk2", "run-1");
    assert.deepEqual(moved.map((r) => `${r.agent}@${r.workspace}`).sort(), ["_reviewer@desk2", "writer@desk2"]);
    assert.deepEqual(await store.list("acme", "desk", "run-1"), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("FOL-552: a write that stopped between the new record and the legacy one's removal reads as the new record, once", async () => {
  const root = mk();
  try {
    const store = localRunOutputStore(root);
    const d = path.join(root, "acme", "desk", "run-1");
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "writer.json"), JSON.stringify({ ...(rec("writer") as object), manifest: "o".repeat(64) }));
    fs.writeFileSync(path.join(d, runOutputRecordFile("writer")), JSON.stringify({ ...(rec("writer") as object), manifest: "n".repeat(64) }));
    const listed = await store.list("acme", "desk", "run-1");
    assert.deepEqual(listed.map((r) => `${r.agent}:${r.manifest[0]}`), ["writer:n"]);
    assert.equal(store.bytes!("acme", "desk"), 1, "counted once");
    // a publish over it replaces the new record and keeps the twin for the drop that lets its pin go
    const prev = await store.put(rec("writer", { manifest: "p".repeat(64) }));
    assert.equal((prev as { manifest: string } | null)?.manifest[0], "n");
    assert.deepEqual((await store.list("acme", "desk", "run-1")).map((r) => r.manifest[0]), ["p"]);
    assert.ok(fs.readdirSync(d).includes("writer.json"), "the twin stays until dropped");
    fs.writeFileSync(path.join(d, runOutputRecordFile("writer")), JSON.stringify({ ...(rec("writer") as object), manifest: "n".repeat(64) }));
    // every drop answers both, so each one's pin is let go: one agent's, the run's, the workspace's
    assert.deepEqual((await store.drop({ tenant: "acme", workspace: "desk", runId: "run-1" })).map((r) => r.manifest[0]).sort(), ["n", "o"]);
    assert.deepEqual(fs.existsSync(d) ? fs.readdirSync(d) : [], []);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "writer.json"), JSON.stringify({ ...(rec("writer") as object), manifest: "o".repeat(64) }));
    fs.writeFileSync(path.join(d, runOutputRecordFile("writer")), JSON.stringify({ ...(rec("writer") as object), manifest: "n".repeat(64) }));
    assert.equal((await store.drop({ tenant: "acme", workspace: "desk" })).length, 2);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "writer.json"), JSON.stringify({ ...(rec("writer") as object), manifest: "o".repeat(64) }));
    fs.writeFileSync(path.join(d, runOutputRecordFile("writer")), JSON.stringify({ ...(rec("writer") as object), manifest: "n".repeat(64) }));
    assert.equal((await store.drop({ tenant: "acme", workspace: "desk", runId: "run-1", agent: "writer" })).length, 2);
    assert.deepEqual(fs.readdirSync(d), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("FOL-552: a record that cannot be read fails the drop, never passes it as nothing to drop", notRoot, async () => {
  const root = mk();
  try {
    const store = localRunOutputStore(root);
    await store.put(rec("_reviewer"));
    const f = path.join(root, "acme", "desk", "run-1", runOutputRecordFile("_reviewer"));
    fs.chmodSync(f, 0o000);
    try {
      await assert.rejects(store.drop({ tenant: "acme", workspace: "desk", runId: "run-1", agent: "_reviewer" }), /EACCES|permission/i);
    } finally {
      fs.chmodSync(f, 0o644);
    }
    assert.deepEqual((await store.list("acme", "desk", "run-1")).map((r) => r.agent), ["_reviewer"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("FOL-552: a volume archive the disk cannot answer for fails the fresh attempt's clear; one that is not there is nothing to clear", notRoot, async () => {
  const { dropRunAgentOutputs, runOutputsVolumeDir } = await import("../src/run-outputs.ts");
  const ws = mk();
  try {
    await dropRunAgentOutputs("acme", "desk", ws, "run-1", "_reviewer"); // nothing there: fine
    const dir = runOutputsVolumeDir(ws, "run-1", "_reviewer");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "snapshot.patch"), "old");
    const outputs = path.dirname(dir);
    fs.chmodSync(outputs, 0o000);
    try {
      await assert.rejects(dropRunAgentOutputs("acme", "desk", ws, "run-1", "_reviewer"), /EACCES|permission/i);
    } finally {
      fs.chmodSync(outputs, 0o755);
    }
    await dropRunAgentOutputs("acme", "desk", ws, "run-1", "_reviewer");
    assert.equal(fs.existsSync(dir), false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
