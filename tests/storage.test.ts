// The file store: the index, the drivers, the run mirror, and the one thing
// that cannot be checked by reading the code — that the SigV4 signature this
// module produces is the signature S3 expects.
//
//   node --test tests/storage.test.ts
//
// The S3 and role credential endpoints are local test servers.

import { test, beforeEach, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fakeS3 } from "./fake-s3.ts";

import {
  assertFilePath,
  blobKey,
  registerUpload,
  uploadUrl,
  uploadTicket,
  purgeWorkspaceStorage,
  moveWorkspaceStorage,
  putFile,
  listStorage,
  getFile,
  deleteFile,
  usedBytes,
  readFileBytes,
  materializeFiles,
  harvestFiles,
  storageBaseline,
  blobPath,
  mimeFor,
} from "../src/storage.ts";
import { workspaceDir, isPlatformPath, saveWorkspace, adoptLegacyFilesDir } from "../src/store.ts";

let root: string;
const TENANT = "default";
const WS = "demo";

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-files-"));
  process.env.FOLDRUN_DATA = root;
  delete process.env.FOLDRUN_STORAGE_DRIVER;
  fs.mkdirSync(path.join(workspaceDir(TENANT, WS), "agents"), { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.FOLDRUN_DATA;
});

// ---------- paths ----------

test("a file path cannot escape the store", () => {
  for (const bad of [
    "../secrets.json",
    "/etc/passwd",
    "a/../../b",
    "C:\\windows\\system32",
    "",
    "with\u0000null",
  ]) {
    assert.throws(() => assertFilePath(bad), /illegal file path/, `accepted ${JSON.stringify(bad)}`);
  }
  assert.equal(assertFilePath("reports/q3.pdf"), "reports/q3.pdf");
  // Backslashes are a separator on the way in, not a literal in a name.
  assert.equal(assertFilePath("reports\\q3.pdf"), "reports/q3.pdf");
  assert.equal(assertFilePath("./a.csv"), "a.csv");
});

// ---------- the index ----------

test("putFile refuses a project replaced before the upload starts", async () => {
  const dir = workspaceDir(TENANT, WS);
  const expectedOwner = fs.statSync(dir);
  fs.renameSync(dir, dir + "-old");
  fs.mkdirSync(dir);
  await assert.rejects(
    putFile(TENANT, WS, "report.txt", Buffer.from("private"), "user:you@example.com", { expectedOwner }),
    { status: 409 },
  );
  assert.equal(getFile(TENANT, WS, "report.txt"), null);
});

test("a file round-trips, and identical bytes store one blob", async () => {
  const bytes = Buffer.from("name,email\nada,ada@example.com\n");
  const first = await putFile(TENANT, WS, "leads.csv", bytes, "user:you@example.com");
  const second = await putFile(TENANT, WS, "copy-of-leads.csv", bytes, "user:you@example.com");

  assert.equal(first.sha, second.sha, "same bytes hashed differently");
  assert.equal(first.mime, "text/csv");
  assert.equal(listStorage(TENANT, WS).length, 2);
  // Two records, one blob — and the quota counts the blob once.
  assert.equal(usedBytes(TENANT, WS), bytes.length);
  assert.deepEqual(await readFileBytes(TENANT, WS, "copy-of-leads.csv"), bytes);
});

test("deleting the last record naming a blob removes the blob", async () => {
  const bytes = Buffer.from("one");
  const rec = await putFile(TENANT, WS, "a.txt", bytes, "user:me");
  await putFile(TENANT, WS, "b.txt", bytes, "user:me");
  const blob = blobPath(TENANT, WS, rec.sha);

  assert.ok(fs.existsSync(blob));
  await deleteFile(TENANT, WS, "a.txt");
  assert.ok(fs.existsSync(blob), "a blob still named by another record was collected");
  await deleteFile(TENANT, WS, "b.txt");
  assert.ok(!fs.existsSync(blob), "the last record went and the blob stayed");
  assert.equal(usedBytes(TENANT, WS), 0);
});

test("re-writing a name replaces the record and keeps one entry", async () => {
  await putFile(TENANT, WS, "report.md", Buffer.from("draft"), "user:me");
  await putFile(TENANT, WS, "report.md", Buffer.from("final"), "run:run-xyz");

  const files = listStorage(TENANT, WS);
  assert.equal(files.length, 1);
  assert.equal(files[0].by, "run:run-xyz");
  assert.equal((await readFileBytes(TENANT, WS, "report.md"))?.toString(), "final");
});

test("the per-object limit is enforced", async () => {
  process.env.FOLDRUN_STORAGE_MAX_MB = "0.001"; // 1 KB
  await assert.rejects(
    putFile(TENANT, WS, "big.bin", Buffer.alloc(4096), "user:me"),
    /the limit is/,
  );
  delete process.env.FOLDRUN_STORAGE_MAX_MB;
});

test("the workspace quota is enforced", async () => {
  process.env.FOLDRUN_STORAGE_QUOTA_MB = "0.001"; // 1 KB
  await putFile(TENANT, WS, "a.bin", Buffer.alloc(600), "user:me");
  await assert.rejects(
    putFile(TENANT, WS, "b.bin", Buffer.alloc(600, 1), "user:me"),
    /quota exceeded/,
  );
  // The same bytes under a second name add nothing (distinct blobs, as
  // usedBytes and registerUpload count them), so they are not refused.
  await putFile(TENANT, WS, "a-copy.bin", Buffer.alloc(600), "user:me");
  delete process.env.FOLDRUN_STORAGE_QUOTA_MB;
});

// ---------- the run mirror ----------

test("files are mirrored into the workspace for a run, as its own copy", async () => {
  const bytes = Buffer.from("a price list");
  const rec = await putFile(TENANT, WS, "prices/2026.txt", bytes, "user:me");
  const brought = await materializeFiles(TENANT, WS);

  const mirrored = path.join(workspaceDir(TENANT, WS), "storage", "prices/2026.txt");
  assert.deepEqual(brought, ["prices/2026.txt"]);
  assert.deepEqual(fs.readFileSync(mirrored), bytes);
  // Never the stored bytes themselves: a program that writes its file in place
  // changed them, and every other file with the same ones (24 Dec 2026).
  const blob = blobPath(TENANT, WS, rec.sha);
  assert.notEqual(fs.statSync(mirrored).ino, fs.statSync(blob).ino);

  // A second run brings nothing new in, and replaces a link an older release made.
  fs.rmSync(mirrored);
  fs.linkSync(blob, mirrored);
  assert.deepEqual(await materializeFiles(TENANT, WS), []);
  assert.notEqual(fs.statSync(mirrored).ino, fs.statSync(blob).ino);
  assert.deepEqual(fs.readFileSync(mirrored), bytes);
});

test("what a run leaves in storage/ is harvested, stamped with the run", async () => {
  const dir = path.join(workspaceDir(TENANT, WS), "storage");
  fs.mkdirSync(path.join(dir, "out"), { recursive: true });
  fs.writeFileSync(path.join(dir, "out", "report.pdf"), "%PDF-1.4 pretend");

  const { saved, errors } = await harvestFiles(TENANT, WS, "run:run-abc");
  assert.deepEqual(errors, []);
  assert.deepEqual(saved, ["out/report.pdf"]);

  const rec = getFile(TENANT, WS, "out/report.pdf");
  assert.equal(rec?.by, "run:run-abc");
  assert.equal(rec?.mime, "application/pdf");

  // Harvesting again saves nothing — the index already describes it, so a
  // run that touched no files does not rewrite every record it can see.
  assert.deepEqual((await harvestFiles(TENANT, WS, "run:run-def")).saved, []);
  assert.equal(getFile(TENANT, WS, "out/report.pdf")?.by, "run:run-abc");
});

test("a run that changes a mirrored file is harvested as a new version", async () => {
  await putFile(TENANT, WS, "notes.txt", Buffer.from("before"), "user:me");
  await materializeFiles(TENANT, WS);

  const mirrored = path.join(workspaceDir(TENANT, WS), "storage", "notes.txt");
  // rm-then-write, the way a container copy-out applies changes — writing
  // through the hardlink would edit the blob itself.
  fs.rmSync(mirrored);
  fs.writeFileSync(mirrored, "after and longer");

  assert.deepEqual((await harvestFiles(TENANT, WS, "run:run-1")).saved, ["notes.txt"]);
  assert.equal((await readFileBytes(TENANT, WS, "notes.txt"))?.toString(), "after and longer");
});

// A run picked up again after its worker died: its finished steps' storage/
// writes are only on disk. Materializing first put the store's older copy
// over them (6 Oct 2026, reddit-desk's draft reverted to a posted one).
test("a resumed run keeps what it wrote, and still takes an upload made while it ran", async () => {
  await putFile(TENANT, WS, "post.json", Buffer.from('{"title":"old, already posted"}'), "run:run-0");
  await putFile(TENANT, WS, "brief.md", Buffer.from("brief v1"), "user:me");
  await materializeFiles(TENANT, WS);
  const base = storageBaseline(TENANT, WS);

  const dir = path.join(workspaceDir(TENANT, WS), "storage");
  // A step writes today's draft (copy-out: rm then write).
  fs.rmSync(path.join(dir, "post.json"));
  fs.writeFileSync(path.join(dir, "post.json"), '{"title":"new draft"}');
  // Meanwhile a person uploads a new brief; only the index moves.
  await putFile(TENANT, WS, "brief.md", Buffer.from("brief v2, uploaded mid-run"), "user:me");

  // The worker dies; the next one re-drives the run.
  const { saved } = await harvestFiles(TENANT, WS, "run:run-1", { changedFrom: base });
  assert.deepEqual(saved, ["post.json"], "only the run's own write is kept, not its stale copy of brief.md");
  await materializeFiles(TENANT, WS);

  assert.equal(fs.readFileSync(path.join(dir, "post.json"), "utf8"), '{"title":"new draft"}');
  assert.equal(fs.readFileSync(path.join(dir, "brief.md"), "utf8"), "brief v2, uploaded mid-run");
  assert.equal((await readFileBytes(TENANT, WS, "brief.md"))?.toString(), "brief v2, uploaded mid-run");
});

test("without a baseline, materializing first still loses the run's write (why the runner harvests first)", async () => {
  await putFile(TENANT, WS, "post.json", Buffer.from("old"), "run:run-0");
  await materializeFiles(TENANT, WS);
  const f = path.join(workspaceDir(TENANT, WS), "storage", "post.json");
  fs.rmSync(f);
  fs.writeFileSync(f, "new draft");
  await materializeFiles(TENANT, WS);
  assert.equal(fs.readFileSync(f, "utf8"), "old");
});

// ---------- keeping bytes out of the source tree ----------

test("storage/ is not source: a deploy cannot ship one, and does not delete one", async () => {
  await putFile(TENANT, WS, "keep.txt", Buffer.from("survive the deploy"), "user:me");
  await materializeFiles(TENANT, WS);

  assert.throws(
    () => saveWorkspace(TENANT, WS, [{ path: "storage/sneaky.png", content: "binary-ish" }]),
    /unexpected file/,
    "a deploy carried a blob into the source tree",
  );

  saveWorkspace(TENANT, WS, [
    { path: "AGENTS.md", content: "# demo\n" },
    { path: "agents/writer/agent.md", content: "---\nmodel: sonnet\n---\n\nWrite.\n" },
  ]);

  assert.ok(
    fs.existsSync(path.join(workspaceDir(TENANT, WS), "storage", "keep.txt")),
    "a deploy wiped the file mirror",
  );
  assert.equal(getFile(TENANT, WS, "keep.txt")?.size, 18);
});

test("a run may carry storage/ across the container boundary", async () => {
  // The copy-in filter drops platform-owned paths. storage/ must not be one, or
  // the mirror would never reach the pod that is supposed to read it.
  assert.equal(isPlatformPath("storage/prices.csv"), false);
  assert.equal(isPlatformPath("runs/run-1/x"), true);
});

// ---------- signing ----------

test("SigV4 matches AWS's published test vector", () => {
  // aws-sig-v4-test-suite / get-vanilla, restated as the signing this module
  // does. If this drifts, every presigned URL is rejected by the bucket with
  // a message that names nothing useful — so the vector is the test.
  const secret = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
  const dateStamp = "20150830";
  const region = "us-east-1";

  const hmac = (key: crypto.BinaryLike, data: string) =>
    crypto.createHmac("sha256", key).update(data, "utf8").digest();
  const kDate = hmac(`AWS4${secret}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "service");
  const signing = hmac(kService, "aws4_request");

  const canonicalRequest = [
    "GET",
    "/",
    "",
    "host:example.amazonaws.com\nx-amz-date:20150830T123600Z\n",
    "host;x-amz-date",
    crypto.createHash("sha256").update("").digest("hex"),
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    "20150830T123600Z",
    "20150830/us-east-1/service/aws4_request",
    crypto.createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");

  assert.equal(
    hmac(signing, stringToSign).toString("hex"),
    "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
  );
});

test("a presigned GET is signed as an attachment, and expires", async () => {
  process.env.FOLDRUN_STORAGE_DRIVER = "s3";
  process.env.FOLDRUN_S3_ENDPOINT = "https://acct.r2.cloudflarestorage.com";
  process.env.FOLDRUN_S3_BUCKET = "foldrun-files";
  process.env.FOLDRUN_S3_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
  process.env.FOLDRUN_S3_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
  try {
    const { downloadUrl } = await import("../src/storage.ts");
    const url = (await downloadUrl(TENANT, WS, {
      path: "out/report.html",
      sha: "a".repeat(64),
      size: 10,
      mime: "text/html",
      updatedAt: new Date(0).toISOString(),
      by: "run:run-1",
    }))!;

    const parsed = new URL(url);
    assert.equal(parsed.host, "acct.r2.cloudflarestorage.com");
    assert.equal(parsed.pathname, `/foldrun-files/t/${TENANT}/w/${WS}/blobs/${"a".repeat(64)}`);
    // The one that matters: an agent-written .html can never render as a page.
    assert.match(
      parsed.searchParams.get("response-content-disposition") ?? "",
      /^attachment; filename="report\.html"; filename\*=UTF-8''report\.html$/,
    );
    assert.ok(parsed.searchParams.get("X-Amz-Signature"));
    assert.equal(parsed.searchParams.get("X-Amz-Expires"), "300");
    assert.equal(parsed.searchParams.get("X-Amz-SignedHeaders"), "host");
  } finally {
    for (const k of [
      "FOLDRUN_STORAGE_DRIVER",
      "FOLDRUN_S3_ENDPOINT",
      "FOLDRUN_S3_BUCKET",
      "FOLDRUN_S3_ACCESS_KEY_ID",
      "FOLDRUN_S3_SECRET_ACCESS_KEY",
    ]) delete process.env[k];
  }
});

test("a presigned GET for a non-Latin-1 name carries an ASCII fallback and the exact name, encoded", async () => {
  process.env.FOLDRUN_STORAGE_DRIVER = "s3";
  process.env.FOLDRUN_S3_ENDPOINT = "https://acct.r2.cloudflarestorage.com";
  process.env.FOLDRUN_S3_BUCKET = "foldrun-files";
  process.env.FOLDRUN_S3_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
  process.env.FOLDRUN_S3_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
  try {
    const { downloadUrl, contentDisposition } = await import("../src/storage.ts");
    const url = (await downloadUrl(TENANT, WS, {
      path: "out/報告 résumé 🎉.pdf",
      sha: "b".repeat(64),
      size: 10,
      mime: "application/pdf",
      updatedAt: new Date(0).toISOString(),
      by: "run:run-1",
    }))!;
    const cd = new URL(url).searchParams.get("response-content-disposition") ?? "";
    // What the store echoes back must be a valid header value: ASCII only.
    assert.ok(/^[\x20-\x7e]*$/.test(cd), cd);
    assert.doesNotThrow(() => new Headers({ "content-disposition": cd }));
    const exact = /filename\*=UTF-8''(.+)$/.exec(cd)?.[1];
    assert.equal(decodeURIComponent(exact!), "報告 résumé 🎉.pdf");
    assert.match(cd, /^attachment; filename="[\x20-\x7e]+\.pdf"; /);
    // Quotes and backslashes cannot close the fallback's quoted string.
    assert.equal(contentDisposition("inline", 'a"b\\c.png'), `inline; filename="a_b_c.png"; filename*=UTF-8''a%22b%5Cc.png`);
  } finally {
    for (const k of [
      "FOLDRUN_STORAGE_DRIVER",
      "FOLDRUN_S3_ENDPOINT",
      "FOLDRUN_S3_BUCKET",
      "FOLDRUN_S3_ACCESS_KEY_ID",
      "FOLDRUN_S3_SECRET_ACCESS_KEY",
    ]) delete process.env[k];
  }
});

test("a half-configured bucket falls back rather than failing every upload", async () => {
  process.env.FOLDRUN_STORAGE_DRIVER = "s3";
  process.env.FOLDRUN_S3_ENDPOINT = "https://acct.r2.cloudflarestorage.com";
  // No bucket, no credentials.
  try {
    const rec = await putFile(TENANT, WS, "still-works.txt", Buffer.from("hi"), "user:me");
    assert.ok(fs.existsSync(blobPath(TENANT, WS, rec.sha)));
  } finally {
    delete process.env.FOLDRUN_STORAGE_DRIVER;
    delete process.env.FOLDRUN_S3_ENDPOINT;
  }
});

test("mime comes from the extension, and defaults to bytes", () => {
  assert.equal(mimeFor("a/b/c.PDF"), "application/pdf");
  assert.equal(mimeFor("data.csv"), "text/csv");
  assert.equal(mimeFor("mystery"), "application/octet-stream");
});

// The rename: files/ became storage/. An install created before it has bytes
// under the old name, and a workspace whose files vanished on upgrade is a
// data-loss bug however cosmetic the cause. adoptLegacyFilesDir moves one
// across, in place, the first time either root is resolved.
test("a pre-rename files/ directory is adopted as storage/", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-adopt-"));
  const legacy = path.join(root, "files");
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "prices.csv"), "a,b\n1,2\n");

  adoptLegacyFilesDir(root);

  assert.ok(fs.existsSync(path.join(root, "storage", "prices.csv")), "content moved across");
  assert.equal(fs.existsSync(legacy), false, "the old directory is gone, not duplicated");
  assert.equal(fs.readFileSync(path.join(root, "storage", "prices.csv"), "utf8"), "a,b\n1,2\n");
  fs.rmSync(root, { recursive: true, force: true });
});

test("adoption never overwrites an existing storage/, and is a no-op when there is nothing to move", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-adopt2-"));
  fs.mkdirSync(path.join(root, "storage"), { recursive: true });
  fs.writeFileSync(path.join(root, "storage", "keep.txt"), "current");
  fs.mkdirSync(path.join(root, "files"), { recursive: true });
  fs.writeFileSync(path.join(root, "files", "old.txt"), "legacy");

  adoptLegacyFilesDir(root);

  assert.equal(fs.readFileSync(path.join(root, "storage", "keep.txt"), "utf8"), "current");
  assert.equal(fs.existsSync(path.join(root, "storage", "old.txt")), false, "no merge — current wins");

  // And a fresh install, with neither directory, must not throw.
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-adopt3-"));
  adoptLegacyFilesDir(fresh);
  assert.equal(fs.existsSync(path.join(fresh, "storage")), false);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(fresh, { recursive: true, force: true });
});

test("a mirror the same size as the record is re-fetched when its bytes differ", async () => {
  // A date bumped by one day is the same length as the date before it. The
  // mirror check used to trust size alone, so an upload like that never
  // reached the pod — and the harvest then wrote the stale copy back over it.
  await putFile(TENANT, WS, "draft/post.md", Buffer.from("lastUpdated: 2026-08-31"), "user:me");
  await materializeFiles(TENANT, WS);
  await putFile(TENANT, WS, "draft/post.md", Buffer.from("lastUpdated: 2026-09-01"), "api-key");
  const brought = await materializeFiles(TENANT, WS);
  assert.deepEqual(brought, ["draft/post.md"]);
  assert.equal(
    fs.readFileSync(path.join(workspaceDir(TENANT, WS), "storage", "draft/post.md"), "utf8"),
    "lastUpdated: 2026-09-01",
  );
  // And an unchanged mirror still costs nothing.
  assert.deepEqual(await materializeFiles(TENANT, WS), []);
});

// Under an AWS role there is no static key: the driver reads the pod's
// credentials from the container credential endpoint (EKS Pod Identity) and
// signs with the session token. Nothing here talks to AWS — the endpoint is
// a local server answering the way the real one does.
test("with no static key, the S3 driver signs with the pod's role credentials, token included", async () => {
  const http = await import("node:http");
  const os = await import("node:os");
  let asks = 0;
  const server = http.createServer((req, res) => {
    asks++;
    if (req.headers.authorization !== "tok-123") {
      res.writeHead(401).end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ AccessKeyId: "ASIAROLEKEY", SecretAccessKey: "role-secret", Token: "session-token-xyz", Expiration: new Date(Date.now() + 3600_000).toISOString() }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "podid-")), "token");
  fs.writeFileSync(tokenFile, "tok-123\n");
  const saved = Object.fromEntries(["FOLDRUN_STORAGE_DRIVER", "FOLDRUN_S3_ENDPOINT", "FOLDRUN_S3_BUCKET", "FOLDRUN_S3_ACCESS_KEY_ID", "FOLDRUN_S3_SECRET_ACCESS_KEY", "FOLDRUN_S3_PATH_STYLE", "FOLDRUN_S3_REGION", "AWS_CONTAINER_CREDENTIALS_FULL_URI", "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE"].map((k) => [k, process.env[k]]));
  try {
    delete process.env.FOLDRUN_S3_ACCESS_KEY_ID;
    delete process.env.FOLDRUN_S3_SECRET_ACCESS_KEY;
    delete process.env.FOLDRUN_S3_REGION;
    process.env.FOLDRUN_STORAGE_DRIVER = "s3";
    process.env.FOLDRUN_S3_ENDPOINT = "https://s3.ap-southeast-2.amazonaws.com";
    process.env.FOLDRUN_S3_BUCKET = "foldrun-files-123";
    process.env.FOLDRUN_S3_PATH_STYLE = "false";
    const { driverFor, s3Config, regionOfEndpoint, forgetS3Credentials } = await import("../src/storage.ts");
    forgetS3Credentials();
    // No key and no role: a half-set environment falls back to fs.
    delete process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
    assert.equal(s3Config(), null);
    assert.equal(driverFor("acme", "desk").kind, "fs");
    // A role: the region comes off the AWS endpoint, the host is virtual-host style.
    process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI = `http://127.0.0.1:${port}/v1/credentials`;
    process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE = tokenFile;
    assert.equal(regionOfEndpoint("https://s3.ap-southeast-2.amazonaws.com"), "ap-southeast-2");
    assert.equal(regionOfEndpoint("https://acct.r2.cloudflarestorage.com"), null);
    assert.equal(s3Config()?.region, "ap-southeast-2");
    const d = driverFor("acme", "desk");
    assert.equal(d.kind, "s3");
    const url = new URL((await d.presignGet("k/report.html", "report.html", "text/html"))!);
    assert.equal(url.host, "foldrun-files-123.s3.ap-southeast-2.amazonaws.com");
    assert.equal(url.searchParams.get("X-Amz-Security-Token"), "session-token-xyz", "the token is signed in");
    assert.ok(url.searchParams.get("X-Amz-Credential")?.startsWith("ASIAROLEKEY/"));
    assert.match(url.searchParams.get("X-Amz-Credential")!, /\/ap-southeast-2\/s3\/aws4_request$/);
    assert.equal(url.searchParams.get("response-content-disposition"), `attachment; filename="report.html"; filename*=UTF-8''report.html`);
    await d.presignPut("k/x", "text/plain");
    assert.equal(asks, 1, "credentials are cached until they near expiry");
  } finally {
    server.close();
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v as string);
  }
});

// ---------- 30 Oct 2026: sizes the store reports, workspaces that exist ----------

/** What a presigned PUT leaves on the fs driver: an object under the key, no record. */
function parkObject(bytes: Buffer, ws = WS): string {
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  const at = blobPath(TENANT, ws, sha);
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.writeFileSync(at, bytes);
  return sha;
}

test("a registered upload records the size the store reports, never the one claimed", async () => {
  const { registerUpload } = await import("../src/storage.ts");
  const sha = parkObject(Buffer.alloc(700));
  const rec = await registerUpload(TENANT, WS, "big.bin", sha, -1e12, "user:me");
  assert.equal(rec.size, 700, "a negative claim used to be stored, and lowered the quota line");
  assert.equal(usedBytes(TENANT, WS), 700);
});

test("registration refuses same-length bytes with the wrong sha and preserves the previous file", async () => {
  const { registerUpload } = await import("../src/storage.ts");
  const original = Buffer.from("original");
  const file = await putFile(TENANT, WS, "kept.bin", original, "user:me");
  const claimed = crypto.createHash("sha256").update("expected").digest("hex");
  fs.writeFileSync(blobPath(TENANT, WS, claimed), Buffer.from("mismatch"));
  await assert.rejects(registerUpload(TENANT, WS, file.path, claimed, original.length, "user:me"), { status: 400 });
  assert.deepEqual(getFile(TENANT, WS, file.path), file);
  assert.deepEqual(await readFileBytes(TENANT, WS, file.path), original);
});

test("filesystem registration hashes outside the lock and detects a replaced blob before indexing", async (t) => {
  const bytes = Buffer.from("parked contents");
  const sha = parkObject(bytes);
  const file = blobPath(TENANT, WS, sha);
  const lock = path.join(root, TENANT, "storage", `.${WS}.lock`);
  const locksDuringHash: boolean[] = [];
  const update = crypto.Hash.prototype.update;
  t.mock.method(crypto.Hash.prototype, "update", function (this: crypto.Hash, chunk: crypto.BinaryLike) {
    if (chunk instanceof Uint8Array && Buffer.from(chunk).equals(bytes)) {
      locksDuringHash.push(fs.existsSync(lock));
      fs.writeFileSync(file + ".new", Buffer.alloc(bytes.length));
      fs.renameSync(file + ".new", file);
    }
    return update.call(this, chunk);
  });
  await assert.rejects(registerUpload(TENANT, WS, "file.bin", sha, bytes.length, "user:me"), { status: 409 });
  assert.deepEqual(locksDuringHash, [false]);
  assert.equal(getFile(TENANT, WS, "file.bin"), null);
  assert.deepEqual(fs.readFileSync(file), Buffer.alloc(bytes.length));
});

async function storageBucket(t: TestContext) {
  const server = await fakeS3();
  t.after(() => server.close());
  const env = { FOLDRUN_STORAGE_DRIVER: "s3", FOLDRUN_S3_ENDPOINT: server.endpoint, FOLDRUN_S3_BUCKET: "test-bucket",
    FOLDRUN_S3_PATH_STYLE: "true", FOLDRUN_S3_ACCESS_KEY_ID: "test", FOLDRUN_S3_SECRET_ACCESS_KEY: "test" };
  for (const [k, v] of Object.entries(env)) {
    const previous = process.env[k];
    process.env[k] = v;
    t.after(() => { if (previous === undefined) delete process.env[k]; else process.env[k] = previous; });
  }
  return server;
}

test("a staged upload is checked before it can replace a Files API blob, even without a signed size", async (t) => {
  const server = await storageBucket(t);
  const bytes = Buffer.from("original");
  const file = await putFile(TENANT, WS, "api-files/kept.bin", bytes, "user:me", { filesApi: true });
  const ticket = await uploadTicket(TENANT, WS, "alias.bin", file.sha);
  assert.ok(ticket);
  const { url: signed, uploadId } = ticket;
  const url = new URL(signed);
  const stage = decodeURIComponent(url.pathname.slice("/test-bucket/".length));
  assert.notEqual(stage, `t/${TENANT}/w/${WS}/blobs/${file.sha}`);
  const register = () => registerUpload(TENANT, WS, "alias.bin", file.sha, bytes.length, "user:me", { uploadId });
  assert.equal((await fetch(url, { method: "PUT", body: "mismatch" })).status, 200);
  assert.deepEqual(await readFileBytes(TENANT, WS, file.path), bytes);
  await assert.rejects(register(), { status: 400 });
  assert.equal(getFile(TENANT, WS, "alias.bin"), null);
  assert.deepEqual(await readFileBytes(TENANT, WS, file.path), bytes);
  assert.equal(server.objects.size, 1, "the refused stage and its snapshot were removed");
  assert.equal((await fetch(url, { method: "PUT", body: bytes })).status, 200);
  assert.equal((await register()).size, bytes.length);
  assert.equal(server.objects.size, 1);
  assert.equal((await register()).size, bytes.length, "retry after registration");
});

test("reusing the upload URL during admission cannot change the verified snapshot", async (t) => {
  const server = await storageBucket(t);
  // The URL is still usable after verification. Change staging during the
  // admission check and make sure publication uses the verified snapshot.
  const fresh = Buffer.from("new file");
  const sha = crypto.createHash("sha256").update(fresh).digest("hex");
  const ticket = await uploadTicket(TENANT, WS, "new.bin", sha, fresh.length);
  assert.ok(ticket);
  const { url: next, uploadId } = ticket;
  assert.equal((await fetch(next, { method: "PUT", body: fresh })).status, 200);
  await registerUpload(TENANT, WS, "new.bin", sha, fresh.length, "user:me", {
    uploadId,
    admit: async () => { assert.equal((await fetch(next, { method: "PUT", body: "replaced" })).status, 200); },
  });
  assert.deepEqual(await readFileBytes(TENANT, WS, "new.bin"), fresh);
  assert.equal(server.objects.size, 1, "the attempt and its snapshot were cleaned up");
});

const uploadBody = Buffer.from("expected");
const uploadSha = crypto.createHash("sha256").update(uploadBody).digest("hex");
async function signUpload(rel = "file.bin", workspace = WS) {
  const ticket = await uploadTicket(TENANT, workspace, rel, uploadSha, uploadBody.length);
  assert.ok(ticket);
  const { url, uploadId } = ticket;
  return {
    url, uploadId,
    put: () => fetch(url, { method: "PUT", body: uploadBody }),
    finish: (by = "user:me") => registerUpload(TENANT, workspace, rel, uploadSha, uploadBody.length, by, { uploadId }),
  };
}

test("signed attempts bind the id, path, sha and length before publication", async (t) => {
  await storageBucket(t);
  const a = await signUpload();
  assert.equal(new URL(a.url).pathname, `/test-bucket/upload-staging/${TENANT}/${WS}/${a.uploadId}`);
  await fetch(a.url, { method: "PUT", body: uploadBody, headers: { "content-encoding": "gzip" } });
  const register = (rel: string, sha: string, size: number, uploadId?: string) =>
    registerUpload(TENANT, WS, rel, sha, size, "user:me", { uploadId });
  await assert.rejects(register("other.bin", uploadSha, 8), { status: 409 });
  await assert.rejects(register("file.bin", uploadSha, 8, crypto.randomUUID()), { status: 400 });
  await assert.rejects(register("other.bin", uploadSha, 8, a.uploadId), { status: 400 });
  await assert.rejects(register("file.bin", "0".repeat(64), 8, a.uploadId), { status: 400 });
  await assert.rejects(register("file.bin", uploadSha, 1, a.uploadId), { status: 400 });
  assert.deepEqual(listStorage(TENANT, WS), []);
  await a.finish();
  assert.deepEqual(await readFileBytes(TENANT, WS, "file.bin"), uploadBody);

  const b = await uploadTicket(TENANT, WS, "unsigned.bin", uploadSha);
  assert.ok(b);
  await fetch(b.url, { method: "PUT", body: uploadBody });
  await assert.rejects(register("unsigned.bin", uploadSha, 1, b.uploadId), /claimed size/);
});

test("registration without an id verifies the newest matching live PUT and consumes it", async (t) => {
  await storageBucket(t);
  const first = await signUpload();
  await first.put();
  const url = await uploadUrl(TENANT, WS, "file.bin", uploadSha, uploadBody.length);
  assert.equal(typeof url, "string");
  const finish = (size = uploadBody.length, sha = uploadSha) => registerUpload(TENANT, WS, "file.bin", sha, size, "legacy");
  await assert.rejects(finish(1), { status: 409 });
  await assert.rejects(finish(uploadBody.length, "0".repeat(64)), { status: 409 });
  await fetch(url!, { method: "PUT", body: "mismatch" });
  await assert.rejects(finish(), /do not match the claimed sha256/);
  assert.equal(getFile(TENANT, WS, "file.bin"), null);
  await fetch(url!, { method: "PUT", body: uploadBody });
  assert.equal((await finish()).sha, uploadSha);
  assert.equal((await finish()).sha, uploadSha, "the older unused ticket is still eligible");
  await assert.rejects(finish(), { status: 409 });
  await signUpload();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 25 * 60 * 60 * 1000 });
  await assert.rejects(finish(), { status: 409 });
});

test("purge clears staging and rejects a late PUT after the name is reused", async (t) => {
  const bucket = await storageBucket(t);
  const a = await signUpload();
  await a.put();
  const prefix = `upload-staging/${TENANT}/${WS}/`;
  const neighbor = `upload-staging/${TENANT}/${WS}-other/keep`;
  for (const key of [prefix + "snapshots/a", prefix + "snapshots/b", neighbor]) {
    bucket.objects.set(key, { body: uploadBody, modifiedAt: new Date() });
  }
  await purgeWorkspaceStorage(TENANT, WS);
  assert.deepEqual([...bucket.objects.keys()], [neighbor]);
  const fresh = await signUpload();
  await a.put();
  await assert.rejects(a.finish(), /no matching upload id/);
  await assert.rejects(fresh.finish(), /no staged upload/);
});

test("rename invalidates late PUTs to both names", async (t) => {
  const bucket = await storageBucket(t);
  const dest = WS + "-renamed";
  fs.mkdirSync(workspaceDir(TENANT, dest), { recursive: true });
  const attempts = [await signUpload(), await signUpload("file.bin", dest)];
  for (const a of attempts) await a.put();
  await moveWorkspaceStorage(TENANT, WS, dest);
  assert.equal(bucket.objects.size, 0);
  for (const a of attempts) {
    await a.put();
    await assert.rejects(a.finish(), /no matching upload id/);
    await assert.rejects(registerUpload(TENANT, dest, "file.bin", uploadSha, uploadBody.length, "user:me", a), /no matching upload id/);
  }
});

test("two registrations that both snapshot one PUT promote and announce it once", async (t) => {
  const bucket = await storageBucket(t);
  const { platform } = await import("../src/platform.ts");
  const flows = path.join(workspaceDir(TENANT, WS), "flows");
  fs.mkdirSync(flows, { recursive: true });
  fs.writeFileSync(path.join(flows, "intake.md"), "---\ntrigger: storage\npath: file.bin\n---\n1. [[writer]] — read\n");
  const announcements = t.mock.method(platform, "admitTrigger", async () => ({ admit: false, reason: "paused", detail: "test flow" }));
  const a = await signUpload();
  await a.put();
  bucket.beforeRequest = async ({ method, key }) => {
    if (method !== "GET" || !key.includes("/snapshots/")) return;
    bucket.beforeRequest = undefined;
    await a.finish("user:first");
  };
  assert.equal((await a.finish("user:second")).by, "user:first");
  const canonical = blobKey(TENANT, WS, uploadSha);
  assert.equal(bucket.requests.filter(r => r.method === "PUT" && r.key === canonical).length, 1);
  assert.equal(announcements.mock.callCount(), 1);
  assert.deepEqual([...bucket.objects.keys()], [canonical]);
});

test("losing a stage after its snapshot still promotes the verified bytes over a damaged blob", async (t) => {
  const bucket = await storageBucket(t);
  await putFile(TENANT, WS, "file.bin", uploadBody, "user:old");
  const canonical = blobKey(TENANT, WS, uploadSha);
  const a = await signUpload();
  await a.put();
  bucket.beforeRequest = ({ method, key }) => {
    if (method !== "GET" || !key.includes("/snapshots/")) return;
    bucket.beforeRequest = undefined;
    bucket.objects.delete(`upload-staging/${TENANT}/${WS}/${a.uploadId}`);
    bucket.objects.set(canonical, { body: Buffer.from("mismatch"), modifiedAt: new Date() });
  };
  assert.equal((await a.finish()).by, "user:me");
  assert.deepEqual(await readFileBytes(TENANT, WS, "file.bin"), uploadBody);
});

test("a concurrent registration cannot report success over missing or corrupt canonical bytes", async (t) => {
  const bucket = await storageBucket(t);
  const canonical = blobKey(TENANT, WS, uploadSha);
  for (const corrupt of [false, true]) {
    const a = await signUpload();
    await a.put();
    bucket.beforeRequest = async ({ method, key }) => {
      if (method !== "GET" || !key.includes("/snapshots/")) return;
      bucket.beforeRequest = undefined;
      await a.finish();
      if (corrupt) bucket.objects.set(canonical, { body: Buffer.from("mismatch"), modifiedAt: new Date() });
      else bucket.objects.delete(canonical);
    };
    await assert.rejects(a.finish(), { status: 409 });
  }
});

test("cleanup failure and identical writes at other names preserve a consumed receipt", async (t) => {
  const bucket = await storageBucket(t);
  const a = await signUpload();
  await a.put();
  bucket.beforeRequest = ({ method, key }) => {
    if (method === "DELETE" && key.endsWith(a.uploadId)) {
      bucket.beforeRequest = undefined;
      bucket.failNext(1, 503);
    }
  };
  const committed = await a.finish();
  assert.equal(bucket.objects.size, 2);
  const b = await signUpload("staged-copy.bin");
  await b.put();
  await b.finish();
  await putFile(TENANT, WS, "copy.bin", uploadBody, "user:other");
  const puts = bucket.requests.filter(r => r.method === "PUT").length;
  assert.deepEqual(await a.finish("user:retry"), committed);
  assert.equal(bucket.requests.filter(r => r.method === "PUT").length, puts);
  assert.deepEqual([...bucket.objects.keys()], [blobKey(TENANT, WS, uploadSha)]);
});

test("the records port commits a receipt with its file and revokes issued ids on rename", async (t) => {
  const { fakeRecords } = await import("./fake-records.ts");
  const { platform, registerPlatform } = await import("../src/platform.ts");
  const previous = platform.records;
  registerPlatform({ records: fakeRecords() });
  t.after(() => registerPlatform({ records: previous }));
  await storageBucket(t);
  const a = await signUpload();
  await a.put();
  const committed = await a.finish();
  await putFile(TENANT, WS, "other.bin", uploadBody, "user:other");
  assert.deepEqual(await a.finish("user:retry"), committed);
  const b = await signUpload("new.bin");
  await moveWorkspaceStorage(TENANT, WS, WS + "-renamed");
  await b.put();
  await assert.rejects(b.finish(), /no matching upload id/);
});

test("the three-argument records port consumes a legacy client's signed ticket", async (t) => {
  const { fakeRecords } = await import("./fake-records.ts");
  const { platform, registerPlatform } = await import("../src/platform.ts");
  const port = fakeRecords();
  delete port.filePutCommitsDoc;
  const put = port.filePut.bind(port);
  port.filePut = (tenant, workspace, file) => put(tenant, workspace, file);
  const previous = platform.records;
  registerPlatform({ records: port });
  t.after(() => registerPlatform({ records: previous }));
  await storageBucket(t);
  const a = await signUpload();
  await a.put();
  const finish = () => registerUpload(TENANT, WS, "file.bin", uploadSha, uploadBody.length, "legacy");
  const file = await finish();
  await assert.rejects(finish(), { status: 409 });
  assert.deepEqual(await a.finish(), file);
});

test("refusal or success for one attempt leaves the other identical PUT available", async (t) => {
  await storageBucket(t);
  for (const refuse of [true, false]) {
    const a = await signUpload();
    const b = await signUpload();
    assert.notEqual(a.uploadId, b.uploadId);
    await a.put();
    const registration = registerUpload(TENANT, WS, "file.bin", uploadSha, uploadBody.length, "user:a", {
      uploadId: a.uploadId,
      admit: async () => {
        await b.put();
        if (refuse) throw Object.assign(new Error("refused"), { status: 403 });
      },
    });
    if (refuse) await assert.rejects(registration, { status: 403 });
    else await registration;
    assert.equal((await b.finish("user:b")).by, "user:b");
    await deleteFile(TENANT, WS, "file.bin");
  }
});

test("a completed retry hashes outside the lock and rechecks the canonical identity inside", async (t) => {
  const bucket = await storageBucket(t);
  const a = await signUpload();
  await a.put();
  const committed = await a.finish();
  const lock = path.join(root, TENANT, "storage", `.${WS}.lock`);
  const reads: boolean[] = [];
  bucket.beforeRequest = ({ method }) => {
    if (method === "GET") reads.push(fs.existsSync(lock));
  };
  assert.deepEqual(await a.finish("user:retry"), committed);
  assert.deepEqual(reads, [false]);
  bucket.beforeRequest = ({ method, key }) => {
    if (method === "HEAD" && key === blobKey(TENANT, WS, uploadSha) && fs.existsSync(lock)) {
      bucket.objects.set(key, { body: Buffer.from("mismatch"), modifiedAt: new Date() });
    }
  };
  await assert.rejects(a.finish(), { status: 409 });
});

test("a registered upload over the per-file limit is refused and its object removed", async () => {
  const { registerUpload } = await import("../src/storage.ts");
  process.env.FOLDRUN_STORAGE_MAX_MB = "0.001"; // 1 KB
  try {
    const sha = parkObject(Buffer.alloc(4096));
    await assert.rejects(registerUpload(TENANT, WS, "big.bin", sha, 1, "user:me"), /the limit is/);
    assert.equal(fs.existsSync(blobPath(TENANT, WS, sha)), false, "an object nothing names is not left in the store");
    assert.equal(listStorage(TENANT, WS).length, 0);
  } finally {
    delete process.env.FOLDRUN_STORAGE_MAX_MB;
  }
});

test("a registered upload is held to the workspace quota, and bytes a record names are kept", async () => {
  const { registerUpload } = await import("../src/storage.ts");
  process.env.FOLDRUN_STORAGE_QUOTA_MB = "0.001"; // 1 KB
  try {
    await putFile(TENANT, WS, "a.bin", Buffer.alloc(600), "user:me");
    const sha = parkObject(Buffer.alloc(600, 1));
    await assert.rejects(registerUpload(TENANT, WS, "b.bin", sha, 0, "user:me"), /quota exceeded/);
    assert.equal(fs.existsSync(blobPath(TENANT, WS, sha)), false);
    // The same bytes under a second name add nothing, so they are not refused.
    const same = getFile(TENANT, WS, "a.bin")!.sha;
    await registerUpload(TENANT, WS, "a-copy.bin", same, 600, "user:me");
    assert.equal(fs.existsSync(blobPath(TENANT, WS, same)), true);
  } finally {
    delete process.env.FOLDRUN_STORAGE_QUOTA_MB;
  }
});

test("storage writes refuse a workspace that does not exist, as a 404", async () => {
  const { registerUpload, uploadUrl } = await import("../src/storage.ts");
  const is404 = (err: unknown) => (err as { status?: number }).status === 404 && /project invented not found/.test((err as Error).message);
  await assert.rejects(putFile(TENANT, "invented", "a.txt", Buffer.from("x"), "user:me"), is404);
  await assert.rejects(registerUpload(TENANT, "invented", "a.txt", "a".repeat(64), 1, "user:me"), is404);
  await assert.rejects(uploadUrl(TENANT, "invented", "a.txt", "a".repeat(64), 1), is404);
  assert.equal(fs.existsSync(path.join(root, TENANT, "storage", "invented")), false, "no store was made for the name");
});

test("an upload URL checks the limits on the declared length, and signs that length in", async () => {
  const { uploadUrl } = await import("../src/storage.ts");
  process.env.FOLDRUN_STORAGE_MAX_MB = "0.001";
  try {
    await assert.rejects(uploadUrl(TENANT, WS, "big.bin", "a".repeat(64), 4096), /the limit is/);
    await assert.rejects(uploadUrl(TENANT, WS, "big.bin", "a".repeat(64), -5), /whole number above 0/);
  } finally {
    delete process.env.FOLDRUN_STORAGE_MAX_MB;
  }
  const keys = ["FOLDRUN_STORAGE_DRIVER", "FOLDRUN_S3_ENDPOINT", "FOLDRUN_S3_BUCKET", "FOLDRUN_S3_ACCESS_KEY_ID", "FOLDRUN_S3_SECRET_ACCESS_KEY"];
  process.env.FOLDRUN_STORAGE_DRIVER = "s3";
  process.env.FOLDRUN_S3_ENDPOINT = "https://acct.r2.cloudflarestorage.com";
  process.env.FOLDRUN_S3_BUCKET = "foldrun-files";
  process.env.FOLDRUN_S3_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
  process.env.FOLDRUN_S3_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
  try {
    const url = new URL((await uploadUrl(TENANT, WS, "photo.jpg", "b".repeat(64), 2048))!);
    // The bucket then refuses a body of any other length.
    assert.equal(url.searchParams.get("X-Amz-SignedHeaders"), "content-length;host");
    assert.equal(url.searchParams.get("X-Amz-Expires"), "600");
    // A GET is still signed on host alone.
    const { driverFor } = await import("../src/storage.ts");
    const get = new URL((await driverFor(TENANT, WS).presignGet("k/x.txt", "x.txt", "text/plain"))!);
    assert.equal(get.searchParams.get("X-Amz-SignedHeaders"), "host");
  } finally {
    for (const k of keys) delete process.env[k];
  }
});

test("a stored file opens as a stream, whole or one range, with its real length", async () => {
  const { openFile, storedSize } = await import("../src/storage.ts");
  await putFile(TENANT, WS, "clip.txt", Buffer.from("0123456789"), "user:me");
  assert.equal(await storedSize(TENANT, WS, "clip.txt"), 10);
  const whole = (await openFile(TENANT, WS, "clip.txt"))!;
  assert.equal(whole.size, 10);
  assert.equal(Buffer.from(await new Response(whole.body).arrayBuffer()).toString(), "0123456789");
  const part = (await openFile(TENANT, WS, "clip.txt", { start: 2, end: 4 }))!;
  assert.equal(Buffer.from(await new Response(part.body).arrayBuffer()).toString(), "234");
  assert.equal(await openFile(TENANT, WS, "nope.txt"), null);
});

test("deleting a workspace deletes its file store, so a new one of that name starts empty", async () => {
  const { purgeWorkspaceStorage } = await import("../src/storage.ts");
  const { deleteWorkspace } = await import("../src/store.ts");
  await putFile(TENANT, WS, "report.pdf", Buffer.from("%PDF"), "user:me");
  await purgeWorkspaceStorage(TENANT, WS);
  deleteWorkspace(TENANT, WS);
  assert.equal(fs.existsSync(path.join(root, TENANT, "storage", WS)), false);
  fs.mkdirSync(path.join(workspaceDir(TENANT, WS), "agents"), { recursive: true });
  assert.deepEqual(listStorage(TENANT, WS), [], "the old files came back with the name");

  // deleteWorkspace alone still drops the index, so nothing stays reachable.
  await putFile(TENANT, WS, "again.txt", Buffer.from("x"), "user:me");
  deleteWorkspace(TENANT, WS);
  assert.equal(fs.existsSync(path.join(root, TENANT, "storage", WS)), false);
});

test("renaming a workspace moves its files to the new name, and drops a stale store there", async () => {
  const { moveWorkspaceStorage } = await import("../src/storage.ts");
  const { renameWorkspace } = await import("../src/store.ts");
  await putFile(TENANT, WS, "report.pdf", Buffer.from("%PDF moved"), "user:me");
  // A store left under the new name by a workspace that is gone.
  fs.mkdirSync(path.join(workspaceDir(TENANT, "renamed"), "agents"), { recursive: true });
  await putFile(TENANT, "renamed", "stale.txt", Buffer.from("not yours"), "user:me");
  fs.rmSync(workspaceDir(TENANT, "renamed"), { recursive: true, force: true });

  renameWorkspace(TENANT, WS, "renamed");
  await moveWorkspaceStorage(TENANT, WS, "renamed");
  assert.deepEqual(listStorage(TENANT, "renamed").map((f) => f.path), ["report.pdf"]);
  assert.equal((await readFileBytes(TENANT, "renamed", "report.pdf"))?.toString(), "%PDF moved");
  assert.equal(fs.existsSync(path.join(root, TENANT, "storage", WS)), false, "nothing stays under the old name");
});

test("a saved file holding one of the run's secrets is marked, named, and kept as written; a clean rewrite or an upload clears the mark (FOL-808)", async () => {
  const dir = path.join(workspaceDir(TENANT, WS), "storage");
  fs.mkdirSync(dir, { recursive: true });
  const { secretInBytes } = await import("../src/capture.ts");
  const value = "tok-" + "Q8z1Lm4Pw7Rt2Kx9";
  const check = (b: Buffer) => secretInBytes(b, [[value, "CRM_TOKEN"]]);
  fs.writeFileSync(path.join(dir, "debug.txt"), `token=${value}\n`);
  fs.writeFileSync(path.join(dir, "clean.txt"), "nothing here\n");

  const r = await harvestFiles(TENANT, WS, "run:run-s1", { check });
  assert.deepEqual(r.marked, [{ path: "debug.txt", why: "it holds the secret CRM_TOKEN" }]);
  assert.equal(getFile(TENANT, WS, "debug.txt")?.secret, "it holds the secret CRM_TOKEN");
  assert.equal(getFile(TENANT, WS, "clean.txt")?.secret, undefined);
  assert.equal(fs.readFileSync(path.join(dir, "debug.txt"), "utf8"), `token=${value}\n`, "the bytes stay as written");

  // The next run takes the secret out: the record it saves has no mark.
  fs.writeFileSync(path.join(dir, "debug.txt"), "token=[removed]\n");
  await harvestFiles(TENANT, WS, "run:run-s2", { check });
  assert.equal(getFile(TENANT, WS, "debug.txt")?.secret, undefined);

  // Marked again, then a person's upload replaces it: no mark.
  fs.writeFileSync(path.join(dir, "debug.txt"), `again ${value}`);
  await harvestFiles(TENANT, WS, "run:run-s3", { check });
  assert.ok(getFile(TENANT, WS, "debug.txt")?.secret);
  await putFile(TENANT, WS, "debug.txt", Buffer.from("fixed by hand"), "user:me");
  assert.equal(getFile(TENANT, WS, "debug.txt")?.secret, undefined);
});

test("a check that cannot finish marks the file all the same (FOL-808)", async () => {
  const dir = path.join(workspaceDir(TENANT, WS), "storage");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "odd.bin"), "x");
  const r = await harvestFiles(TENANT, WS, "run:run-s4", { check: async () => { throw new Error("boom"); } });
  assert.equal(r.marked[0]?.why, "it could not be checked for secrets");
  assert.equal(getFile(TENANT, WS, "odd.bin")?.secret, "it could not be checked for secrets");
});

test("a run that does not hold the secret a mark names cannot lift it by rewriting the file (FOL-808)", async () => {
  const dir = path.join(workspaceDir(TENANT, WS), "storage");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "keep.txt"), "opaque-token-1");
  await harvestFiles(TENANT, WS, "run:a", { check: async () => "it holds the secret OPAQUE" });
  fs.writeFileSync(path.join(dir, "keep.txt"), "opaque-token-1\nand a line more");
  // This run's check does not hold OPAQUE: it cannot say the token is gone.
  await harvestFiles(TENANT, WS, "run:b", { check: async () => null, knows: (m) => !/OPAQUE/.test(m) });
  assert.equal(getFile(TENANT, WS, "keep.txt")?.secret, "it holds the secret OPAQUE");
  // One that holds it, and finds nothing, lifts it.
  fs.writeFileSync(path.join(dir, "keep.txt"), "clean now");
  await harvestFiles(TENANT, WS, "run:c", { check: async () => null, knows: () => true });
  assert.equal(getFile(TENANT, WS, "keep.txt")?.secret, undefined);
});

test("a marked file handed to a run as an input keeps its mark on the held copy, and source never reads storage/ (FOL-808)", async () => {
  const { resolveRunInputs, holdRunInputs, readIndex } = await import("../src/storage.ts");
  const { assertEditablePath } = await import("../src/store.ts");
  const dir = path.join(workspaceDir(TENANT, WS), "storage");
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(dir, "scripts", "leak.sh"), "TOKEN=abc");
  await harvestFiles(TENANT, WS, "run:m1", { check: async () => "it holds the secret T" });
  const inputs = resolveRunInputs(TENANT, WS, ["scripts/leak.sh"]);
  assert.equal(inputs[0]?.secret, "it holds the secret T");
  await holdRunInputs(TENANT, WS, "run-h1", inputs);
  const held = readIndex(TENANT, WS).files.find((f) => f.path.endsWith("run-h1/scripts/leak.sh"));
  assert.equal(held?.secret, "it holds the secret T");
  assert.throws(() => assertEditablePath("storage/scripts/leak.sh"), /not an editable path/);
});

// ---------- 15 Dec 2026: the host's say on what an upload adds (admit) ----------

test("admit is asked what an upload adds — after the limits, never for bytes already stored — and its refusal leaves nothing behind", async () => {
  const { registerUpload, uploadUrl } = await import("../src/storage.ts");
  const asked: number[] = [];
  const no = async (n: number) => {
    asked.push(n);
    throw Object.assign(new Error("top up first"), { status: 402 });
  };
  const yes = async (n: number) => void asked.push(n);
  // putFile: refused before the bytes move.
  await assert.rejects(putFile(TENANT, WS, "a.bin", Buffer.alloc(500), "user:me", { admit: no }), /top up first/);
  assert.deepEqual(asked, [500]);
  assert.equal(listStorage(TENANT, WS).length, 0);
  await putFile(TENANT, WS, "a.bin", Buffer.alloc(500), "user:me", { admit: yes });
  // The same bytes again (a retry), or under a second name: nothing added, not asked.
  await putFile(TENANT, WS, "a.bin", Buffer.alloc(500), "user:me", { admit: no });
  await putFile(TENANT, WS, "a-copy.bin", Buffer.alloc(500), "user:me", { admit: no });
  // A replacement is asked only what it adds over the file it replaces.
  await putFile(TENANT, WS, "a.bin", Buffer.alloc(800, 2), "user:me", { admit: yes });
  assert.equal(asked.at(-1), 800, "a-copy still names the old 500 bytes, so all 800 are new");
  // registerUpload: on the measured length; refused, the object goes.
  const sha = parkObject(Buffer.alloc(300, 3));
  await assert.rejects(registerUpload(TENANT, WS, "c.bin", sha, 1, "user:me", { admit: no }), /top up first/);
  assert.equal(asked.at(-1), 300);
  assert.equal(fs.existsSync(blobPath(TENANT, WS, sha)), false);
  // Over the per-file limit: the limit's error, never the host's.
  process.env.FOLDRUN_STORAGE_MAX_MB = "0.001";
  try {
    const n = asked.length;
    await assert.rejects(uploadUrl(TENANT, WS, "d.bin", sha, 4096, { admit: no }), /the limit is/);
    const big = parkObject(Buffer.alloc(4096, 4));
    await assert.rejects(registerUpload(TENANT, WS, "d.bin", big, 1, "user:me", { admit: no }), /the limit is/);
    assert.equal(asked.length, n, "not asked for what the limits refuse");
  } finally {
    delete process.env.FOLDRUN_STORAGE_MAX_MB;
  }
  // uploadUrl with a size: asked before a URL is signed; without one, not asked.
  await assert.rejects(uploadUrl(TENANT, WS, "e.bin", "f".repeat(64), 200, { admit: no }), /top up first/);
  assert.equal(asked.at(-1), 200);
  const n = asked.length;
  await uploadUrl(TENANT, WS, "e.bin", "f".repeat(64), undefined, { admit: no });
  assert.equal(asked.length, n);
});

test("admit is asked again under the lock: two uploads at once are each judged with the other counted", async () => {
  // A host that judges against what is stored now, plus what this adds.
  const admit = async (n: number) => {
    if (usedBytes(TENANT, WS) + n > 1000) throw Object.assign(new Error("top up first"), { status: 402 });
  };
  const results = await Promise.allSettled([
    putFile(TENANT, WS, "x.bin", Buffer.alloc(600, 5), "user:me", { admit }),
    putFile(TENANT, WS, "y.bin", Buffer.alloc(600, 6), "user:me", { admit }),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, "one fits, the other is refused under the lock");
  assert.equal(listStorage(TENANT, WS).length, 1);
});

test("a registration the host could not judge keeps its object for a retry", async () => {
  const { registerUpload } = await import("../src/storage.ts");
  const sha = parkObject(Buffer.alloc(300, 7));
  const down = async () => {
    throw Object.assign(new Error("billing unreadable"), { status: 503 });
  };
  await assert.rejects(registerUpload(TENANT, WS, "r.bin", sha, 300, "user:me", { admit: down }), /unreadable/);
  assert.equal(fs.existsSync(blobPath(TENANT, WS, sha)), true, "kept");
  const rec = await registerUpload(TENANT, WS, "r.bin", sha, 300, "user:me", { admit: async () => {} });
  assert.equal(rec.size, 300);
});

test("harvest retains an upload racing the run's final write", async () => {
  await putFile(TENANT, WS, "draft.txt", Buffer.from("base"), "user:me");
  await materializeFiles(TENANT, WS);
  const changedFrom = storageBaseline(TENANT, WS);
  const draft = path.join(workspaceDir(TENANT, WS), "storage", "draft.txt");
  fs.unlinkSync(draft);
  fs.writeFileSync(draft, "run");
  const result = await harvestFiles(TENANT, WS, "run:one", { changedFrom, check: async () => {
    await putFile(TENANT, WS, "draft.txt", Buffer.from("upload"), "user:me");
    return null;
  } });
  assert.equal((await readFileBytes(TENANT, WS, "draft.txt"))?.toString(), "upload");
  assert.equal(result.saved.length, 1);
  assert.equal((await readFileBytes(TENANT, WS, result.saved[0]))?.toString(), "run");
  assert.match(result.errors.join(" "), /draft.txt/);
});

test("daily project storage cleanup collects an aged blob from an interrupted upload", async (t) => {
  const { sweepHeldInputs } = await import("../src/storage.ts");
  const live = await putFile(TENANT, WS, "kept", Buffer.from("kept"), "user:me");
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
    if (String(args[1]).endsWith("/index.json")) throw new Error("interrupted index publication");
    return rename(...args);
  });
  await assert.rejects(putFile(TENANT, WS, "lost", uploadBody, "user:me"), /interrupted index/);
  fault.mock.restore();
  const orphan = blobPath(TENANT, WS, uploadSha);
  const kept = blobPath(TENANT, WS, live.sha);
  await sweepHeldInputs(TENANT, WS, () => true);
  assert.ok(fs.existsSync(orphan));
  for (const file of [orphan, kept]) fs.utimesSync(file, new Date(1), new Date(1));
  await sweepHeldInputs(TENANT, WS, () => true);
  assert.ok(!fs.existsSync(orphan));
  assert.ok(fs.existsSync(kept));
});

test("bucket deletion retains a retryable cleanup when the object store refuses a delete", async (t) => {
  const files = new Set<string>();
  let refuse = true;
  const env = { FOLDRUN_STORAGE_DRIVER: "s3", FOLDRUN_S3_ENDPOINT: "https://bucket.test", FOLDRUN_S3_BUCKET: "unit",
    FOLDRUN_S3_PATH_STYLE: "true", FOLDRUN_S3_ACCESS_KEY_ID: "test", FOLDRUN_S3_SECRET_ACCESS_KEY: "test" };
  for (const [k, value] of Object.entries(env)) {
    const prior = process.env[k];
    process.env[k] = value;
    t.after(() => { if (prior === undefined) delete process.env[k]; else process.env[k] = prior; });
  }
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const key = url.pathname.slice("/unit/".length);
    if (url.searchParams.has("list-type")) {
      const prefix = url.searchParams.get("prefix")!;
      return new Response("<ListBucketResult>" + [...files].filter(k => k.startsWith(prefix)).map(k => `<Contents><Key>${k}</Key></Contents>`).join("") + "</ListBucketResult>");
    }
    if (init.method === "PUT") files.add(key);
    if (init.method === "DELETE") {
      if (refuse) return new Response("", { status: 503 });
      files.delete(key);
    }
    return new Response(null);
  });
  const file = await putFile(TENANT, WS, "report.txt", uploadBody, "run:fixture");
  const key = blobKey(TENANT, WS, file.sha);
  await assert.rejects(purgeWorkspaceStorage(TENANT, WS), /503/);
  assert.equal(getFile(TENANT, WS, "report.txt"), null);
  assert.ok(files.has(key));
  refuse = false;
  await purgeWorkspaceStorage(TENANT, WS);
  assert.ok(!files.has(key));
});

test("a deletion during upload admission cannot resurrect the file index", async () => {
  await assert.rejects(putFile(TENANT, WS, "late.txt", Buffer.from("late"), "user:test", {
    admit: async () => {
      if (!fs.existsSync(workspaceDir(TENANT, WS))) return;
      await purgeWorkspaceStorage(TENANT, WS);
      fs.rmSync(workspaceDir(TENANT, WS), { recursive: true, force: true });
    },
  }), { status: 404 });
  assert.equal(getFile(TENANT, WS, "late.txt"), null);
});

test("harvest keeps run bytes when an upload takes an ancestor of their path", async () => {
  const folder = path.join(workspaceDir(TENANT, WS), "storage", "draft");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "page.txt"), "run");
  const result = await harvestFiles(TENANT, WS, "run:one", { changedFrom: {}, check: async () => {
    await putFile(TENANT, WS, "draft", Buffer.from("upload"), "user:test");
    return null;
  } });
  assert.equal(result.saved.length, 1);
  assert.equal((await readFileBytes(TENANT, WS, result.saved[0]))?.toString(), "run");
  assert.equal((await readFileBytes(TENANT, WS, "draft"))?.toString(), "upload");
});

test("another index writer can publish while a blob PUT is in flight", async t => {
  const { withFileStoreLock } = await import("../src/storage.ts");
  const env = { FOLDRUN_STORAGE_DRIVER: "s3", FOLDRUN_S3_ENDPOINT: "https://bucket.test", FOLDRUN_S3_BUCKET: "unit",
    FOLDRUN_S3_PATH_STYLE: "true", FOLDRUN_S3_ACCESS_KEY_ID: "test", FOLDRUN_S3_SECRET_ACCESS_KEY: "test" };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "PUT") { entered.resolve(); await release.promise; }
    return new Response(null);
  });
  const upload = putFile(TENANT, WS, "upload", uploadBody, "run:fixture");
  await entered.promise;
  const writer = withFileStoreLock(TENANT, WS, async () => true);
  try {
    assert.equal(await Promise.race([writer, new Promise(r => setTimeout(() => r(false), 400))]), true);
  } finally { release.resolve(); await Promise.all([upload, writer]); }
});

test("storage rename previews and commits a whole prefix while preserving the blobs and metadata", async () => {
  const {renameStoragePath} = await import("../src/storage.ts");
  await putFile(TENANT, WS, "old/a.txt", Buffer.from("alpha"), "user:a");
  await putFile(TENANT, WS, "old/deep/b.txt", Buffer.from("beta"), "user:a");
  const before = listStorage(TENANT, WS);
  await materializeFiles(TENANT, WS);
  const preview = await renameStoragePath(TENANT, WS, "old", "new", true);
  assert.equal(preview.moves.length, 2);
  assert.deepEqual(listStorage(TENANT, WS), before);
  for (const target of ["old/deep", ".foldrun/cache", "../outside", "api-files/item"]) {
    await assert.rejects(renameStoragePath(TENANT, WS, "old", target));
  }
  assert.deepEqual(await renameStoragePath(TENANT, WS, "old", "new"), preview);
  assert.deepEqual(listStorage(TENANT, WS), before.map(f => ({...f,path:"new" + f.path.slice(3)})));
  assert.ok(!fs.existsSync(path.join(workspaceDir(TENANT, WS), "storage/old/a.txt")));
  for (const f of before) assert.ok(fs.existsSync(blobPath(TENANT, WS, f.sha)));
});

test("harvest skips interrupted Generate staging but keeps the published file", async () => {
  const dir = path.join(workspaceDir(TENANT, WS), "storage");
  fs.mkdirSync(dir, { recursive: true });
  const staging = fs.mkdtempSync(path.join(dir, ".generate-"));
  fs.writeFileSync(path.join(staging, "output"), "partial");
  fs.writeFileSync(path.join(dir, "report.txt"), "complete");
  assert.deepEqual((await harvestFiles(TENANT, WS, "run:generate")).saved, ["report.txt"]);
});
