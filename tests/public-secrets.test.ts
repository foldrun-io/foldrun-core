// FOL-782: bytes about to be published from storage/public/ that hold a
// secret are never published. The caller hands the very bytes it serves.
import { test } from "node:test";
import assert from "node:assert/strict";
import { redactionsFor, secretInBytes } from "../src/capture.ts";

const KEY = "sk_l" + "ive_abcdefghijklmnop1234"; // a fake key, built so no scanner takes it for one
const red = redactionsFor({ STRIPE_KEY: KEY, PIN: "4821" });
const b = (x: string | Buffer) => (typeof x === "string" ? Buffer.from(x) : x);

test("a run's secret is found, by name, never by value", async () => {
  assert.equal(await secretInBytes(b(`the key is ${KEY} ok`), red), "it holds the secret STRIPE_KEY");
});

test("encoded the way a tool prints it (base64) is found too", async () => {
  assert.match((await secretInBytes(b(`x=${Buffer.from(KEY).toString("base64")}`), red)) ?? "", /STRIPE_KEY/);
});

test("inside a large binary file it is still found", async () => {
  const pad = Buffer.alloc(3 * 1024 * 1024, 0);
  assert.match((await secretInBytes(Buffer.concat([pad, b(KEY), pad]), red)) ?? "", /STRIPE_KEY/);
});

test("a short secret counts in text where it stands alone, never inside another number or in a picture", async () => {
  assert.equal(await secretInBytes(b("door code 4821"), red), "it holds the secret PIN");
  assert.equal(await secretInBytes(b("order 948213 shipped"), red), null);
  assert.equal(await secretInBytes(Buffer.concat([Buffer.from([0x89, 0]), b(" 4821 ")]), red), null);
});

test("a short secret's neighbours are known everywhere: a longer number across a 1 MB mark is not it", async () => {
  const text = "a".repeat(1024 * 1024 - 5) + " 48213 end";
  assert.equal(await secretInBytes(b(text), red), null);
});

test("UTF-16 text (with its byte-order mark) is read as text", async () => {
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`key ${KEY}`, "utf16le")]);
  assert.match((await secretInBytes(le, red)) ?? "", /STRIPE_KEY/);
  const be = Buffer.from(Buffer.concat([Buffer.from(`pin 4821`, "utf16le")])).swap16();
  assert.match((await secretInBytes(Buffer.concat([Buffer.from([0xfe, 0xff]), be]), red)) ?? "", /PIN/);
});

test("a private key block or a known key shape that is not the run's own is held back too", async () => {
  assert.match((await secretInBytes(b(["-----BEGIN RSA PRIV", "ATE KEY-----\nMIIEow\n-----END RSA PRIV", "ATE KEY-----\n"].join("")), [])) ?? "", /credential or a private key/);
  assert.match((await secretInBytes(b("aws AKIAIOSFODNN7EXAMPLQ" /* gitleaks:allow — a fake key shape the check must find */), [])) ?? "", /credential/);
});

test("a private key past 4 MB in a large text export is still found", async () => {
  assert.match((await secretInBytes(b("a".repeat(5 * 1024 * 1024) + "\n-----BEGIN OPENSSH PRIV" + "ATE KEY-----\nb3Blbg==\n"), [])) ?? "", /private key/);
});

test("an article that only shows an Authorization header, a picture, and text that already says [redacted:NAME] are published", async () => {
  assert.equal(await secretInBytes(b("Send `Authorization: Bearer <your token>` with each call."), red), null);
  assert.equal(await secretInBytes(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]), red), null);
  assert.equal(await secretInBytes(b("the log shows [redacted:PIN] here"), red), null);
});

test("a password inside a URL is held back, by the scanner's own rule; a placeholder is not", async () => {
  assert.match((await secretInBytes(b("db: postgres://app:" + "Zq7x9Lk2Pw4@db.internal:5432/main"), [])) ?? "", /credential/);
  assert.equal(await secretInBytes(b("db: postgres://app:<password>@db.internal:5432/main"), []), null);
});

test("a short secret far into a large text export is found too", async () => {
  assert.equal(await secretInBytes(b("x".repeat(9 * 1024 * 1024) + " pin 4821 end"), red), "it holds the secret PIN");
});
