// FOL-709: a declared secret is masked at any length. One under 8 characters
// only where it stands alone as a token, so ordinary numbers in output keep
// their digits; a credential header is masked by its name at any length.
import { test } from "node:test";
import assert from "node:assert/strict";
import { redactionsFor, scrubWith, maskCall, maskPatterns } from "../src/capture.ts";

import { webhookPath, eventUrl } from "../src/webhook.ts";
import { redactSecret } from "../src/scan.ts";

test("captured delivery URLs mask the entire reusable inbound ID", () => {
  for (const url of [
    webhookPath("acme", "desk", "publish"),
    webhookPath("acme", "desk", "mail", "email"),
    eventUrl("acme", "desk", "run-1", { step: 0, at: "2026-12-17T00:00:00Z" }),
  ]) {
    const id = new URL(url, "https://example.test").pathname.split("/").pop()!;
    const output = JSON.stringify({ url });
    assert.equal(maskPatterns(output), output.replace(id, redactSecret(id)));
  }
});

const scrub = (secrets: Record<string, string>, text: string) => scrubWith(redactionsFor(secrets), text);

test("a four-digit PIN is masked as a token, in prose, a flag, JSON and a quote", () => {
  const s = { PIN: "4821" };
  assert.equal(scrub(s, "the pin is 4821."), "the pin is [redacted:PIN].");
  assert.equal(scrub(s, "PIN=4821"), "PIN=[redacted:PIN]");
  assert.equal(scrub(s, '{"pin":"4821"}'), '{"pin":"[redacted:PIN]"}');
  assert.equal(scrub(s, "(4821)"), "([redacted:PIN])");
  assert.equal(scrub(s, "4821"), "[redacted:PIN]");
  assert.equal(scrub(s, "4821 and 4821"), "[redacted:PIN] and [redacted:PIN]");
});

test("the same digits inside an ordinary number, date, time or word are left alone", () => {
  const s = { PIN: "4821" };
  for (const text of ["total 48210", "104821 rows", "price 4821.50", "0.4821", "12,4821", "4821,50", "2026-4821", "4821-12-02", "10:4821", "4821:30", "order_4821", "4821_x", "a4821b", "v1.4821.0"]) {
    assert.equal(scrub(s, text), text);
  }
});

test("a short value that is not digits stands alone by letters, digits and _ only", () => {
  const s = { PW: "p@ss" };
  assert.equal(scrub(s, "login p@ss ok"), "login [redacted:PW] ok");
  assert.equal(scrub(s, "p@ss-word"), "[redacted:PW]-word");
  assert.equal(scrub(s, "p@ssword"), "p@ssword");
  assert.equal(scrub(s, "xp@ss"), "xp@ss");
  // Persian letters and digits count as word characters, like Latin ones
  assert.equal(scrub({ PIN: "۱۲۳۴" }, "رمز ۱۲۳۴ است"), "رمز [redacted:PIN] است");
  assert.equal(scrub({ PIN: "۱۲۳۴" }, "۱۲۳۴۵"), "۱۲۳۴۵");
});

test("a short value is not matched inside a longer secret or a marker already written", () => {
  const s = { LONG: "pin 4821 and more", PIN: "4821", XYZ: "XYZ", TOK: "tok-1234567890" };
  assert.equal(scrub(s, "say: pin 4821 and more."), "say: [redacted:LONG].");
  // `XYZ` stands alone inside `[redacted:XYZ]`'s name, but markers come from the pass, not the text
  assert.equal(scrub(s, "XYZ and tok-1234567890"), "[redacted:XYZ] and [redacted:TOK]");
  assert.equal(scrub(s, "4821 tok-1234567890 4821"), "[redacted:PIN] [redacted:TOK] [redacted:PIN]");
});

test("an empty, blank or 1-2 character value is no secret; 3 is", () => {
  assert.deepEqual(redactionsFor({ A: "", B: "   ", C: "\n", D: "7", E: "ab", F: " ab " }), []);
  assert.equal(scrub({ P: "123" }, "code 123 of 1234"), "code [redacted:P] of 1234");
  assert.equal(scrub({ P: "ok" }, "ok"), "ok");
});

test("an API connection's short header value and a Basic password are masked", () => {
  const api = `@api ${JSON.stringify({ url: "https://x.example", headers: { "X-Pin": "4821", Authorization: "Basic " + Buffer.from("bob:9931").toString("base64") } })}`;
  const reds = redactionsFor({ CRM: api });
  const out = scrubWith(reds, 'curl -H "X-Pin: 4821" and password 9931 and 99310 or 19931');
  assert.match(out, /X-Pin: \[redacted:CRM\]/);
  assert.match(out, /password \[redacted:CRM\] and 99310 or 19931/);
});

test("ordinary numbers in a captured call survive when no secret is that short", () => {
  const { text } = maskCall("exit 0, 3 files, 120 ms, 4821 bytes, 2026-12-02", (t) => scrub({ TOKEN: ["abcd", "1234", "efgh"].join("") }, t));
  assert.equal(text, "exit 0, 3 files, 120 ms, 4821 bytes, 2026-12-02");
});

test("a credential header is masked by its name at any length, in every shape a tool shows it", () => {
  assert.equal(maskPatterns("curl -H 'X-Api-Key: 1234' https://a.example"), "curl -H 'X-Api-Key: [redacted:header]' https://a.example");
  assert.equal(maskPatterns('{"Authorization":"abc"}'), '{"Authorization":"[redacted:header]"}');
  assert.equal(maskPatterns('curl -H \\"Authorization: Basic xyz\\" -H \\"Accept: */*\\"'), 'curl -H \\"Authorization: [redacted:header]\\" -H \\"Accept: */*\\"');
  assert.equal(maskPatterns("GET /\nCookie: sid=1; theme=dark\nHost: a"), "GET /\nCookie: [redacted:header]\nHost: a");
  assert.equal(maskPatterns("Proxy-Authorization = 7"), "Proxy-Authorization = [redacted:header]");
  assert.equal(maskPatterns("set-cookie: a=b"), "set-cookie: [redacted:header]");
});

test("headers that are no credential, the agent's own ${NAME} and a mask already made are left as they were", () => {
  for (const text of ["Content-Type: application/json", "Accept: */*", "-H 'Authorization: Bearer ${API_TOKEN}'", "Authorization: ${TOKEN}", "X-Api-Key: [redacted:KEY]", "my-cookie-jar: 1", "x-api-keys: 2", "the authorization step passed"]) {
    assert.equal(maskPatterns(text), text);
  }
});
