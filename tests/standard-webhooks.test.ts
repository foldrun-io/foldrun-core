// Standard Webhooks: foldrun's notify: webhooks are signed to the spec, and
// `signature: standard` verifies a delivery signed to it.
//
//   node --test tests/standard-webhooks.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import { standardSignature, standardHeaders, verifyStandard, standardKey } from "../src/standard-webhooks.ts";

// The spec's own example (standard-webhooks spec, "Signature scheme"):
// secret whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw, id msg_p5jXN8AQM9LWM0D4loKWxJek,
// timestamp 1614265330, body {"test": 2432232314}.
const SPEC = { secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", id: "msg_p5jXN8AQM9LWM0D4loKWxJek", ts: 1614265330, body: '{"test": 2432232314}', sig: "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=" }; // gitleaks:allow — the spec's published example key, not a secret

const from = (h: Record<string, string>) => (name: string) => h[name] ?? null;

test("the spec's own example signs and verifies exactly", () => {
  assert.equal(standardSignature(SPEC.secret, SPEC.id, SPEC.ts, SPEC.body), SPEC.sig);
  const h = { "webhook-id": SPEC.id, "webhook-timestamp": String(SPEC.ts), "webhook-signature": SPEC.sig };
  assert.deepEqual(verifyStandard(SPEC.secret, from(h), SPEC.body, SPEC.ts * 1000).ok, true);
});

test("refused: a changed body, a stale or future timestamp, a missing header; any one of several signatures is enough", () => {
  const now = Date.now();
  const h = standardHeaders("plain-secret", "dlv_1", '{"a":1}', now);
  assert.equal(verifyStandard("plain-secret", from(h), '{"a":1}', now).ok, true);
  assert.equal(verifyStandard("plain-secret", from(h), '{"a":2}', now).ok, false);
  assert.equal(verifyStandard("other", from(h), '{"a":1}', now).ok, false);
  assert.match(verifyStandard("plain-secret", from(h), '{"a":1}', now + 301_000).reason, /5-minute/);
  assert.match(verifyStandard("plain-secret", from(h), '{"a":1}', now - 301_000).reason, /5-minute/);
  assert.match(verifyStandard("plain-secret", from({ ...h, "webhook-id": "" }), '{"a":1}', now).reason, /missing/);
  const rotated = { ...h, "webhook-signature": `v1,AAAA ${h["webhook-signature"]}` };
  assert.equal(verifyStandard("plain-secret", from(rotated), '{"a":1}', now).ok, true);
  assert.equal(verifyStandard("plain-secret", from({ ...h, "webhook-signature": h["webhook-signature"].replace("v1,", "v2,") }), '{"a":1}', now).ok, false);
  assert.equal(verifyStandard("plain-secret", from({ ...h, "webhook-timestamp": "1e9" }), '{"a":1}', now).ok, false);
});

test("the key: whsec_ is base64, anything else is its own bytes", () => {
  assert.deepEqual(standardKey("whsec_aGk="), Buffer.from("hi"));
  assert.deepEqual(standardKey("hi"), Buffer.from("hi"));
  assert.deepEqual(standardKey("whsec_not base64!"), Buffer.from("whsec_not base64!"));
});
