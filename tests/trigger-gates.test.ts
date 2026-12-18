// The frontmatter that says how many of a trigger's starts are real, and the
// rules about who may answer a gate.
//
//   node --test tests/trigger-gates.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFlow, mayApprove } from "../src/store.ts";
import { deliveryKey } from "../src/triggers.ts";
import { lintFlow } from "../src/flow-lint.ts";

const flowWith = (frontmatter: string) =>
  parseFlow(
    "orders.md",
    `---\nname: orders\ntrigger: webhook\n${frontmatter}\n---\n\n1! [[reviewer]] — check it\n`,
  );

// ------------------------------------------------------------- parsing

test("the gates parse as literals, in the same duration units as wait:", () => {
  const flow = flowWith(
    [
      "idempotency: X-GitHub-Delivery",
      "throttle: 15m",
      "debounce: 90s",
      "catchup: none",
      "disable_after: 5",
      "sla: 2h",
      "approve_within: 3d",
      "approvers: [Ops@Example.com, admins]",
    ].join("\n"),
  );
  // Lower-cased: a header name is case-insensitive on the wire, and an
  // address that differs only in case is the same person.
  assert.equal(flow.idempotency, "x-github-delivery");
  assert.equal(flow.throttle, 15 * 60);
  assert.equal(flow.debounce, 90);
  assert.equal(flow.catchup, "none");
  assert.equal(flow.disableAfter, 5);
  assert.equal(flow.sla, 2 * 3600);
  assert.equal(flow.approveWithin, 3 * 86400);
  assert.deepEqual(flow.approvers, ["ops@example.com", "admins"]);
});

test("a flow that says none of it gets null for all of it — nothing is on by default", () => {
  const flow = flowWith("description: plain");
  assert.equal(flow.idempotency, null);
  assert.equal(flow.throttle, null);
  assert.equal(flow.debounce, null);
  assert.equal(flow.catchup, null);
  assert.equal(flow.disableAfter, null);
  assert.equal(flow.sla, null);
  assert.equal(flow.approvers, null);
  assert.equal(flow.approveWithin, null);
});

test("nonsense values are refused rather than half-read", () => {
  const flow = flowWith(
    ["throttle: soon", "debounce: -5", "catchup: maybe", "disable_after: 0", "approvers: []"].join("\n"),
  );
  assert.equal(flow.throttle, null, "an unparseable duration is no throttle, not a zero one");
  assert.equal(flow.debounce, null);
  assert.equal(flow.catchup, null);
  assert.equal(flow.disableAfter, null, "zero failures would quarantine a flow that never ran");
  assert.equal(flow.approvers, null, "an empty list is no list — it must not lock everyone out");
});

test("a single address is a list, and duplicates collapse", () => {
  assert.deepEqual(flowWith("approvers: ops@example.com").approvers, ["ops@example.com"]);
  assert.deepEqual(flowWith("approvers: [a@x.com, A@X.com]").approvers, ["a@x.com"]);
});

test("durations are capped at thirty days, like every other duration in the format", () => {
  assert.equal(flowWith("throttle: 400d").throttle, 30 * 86400);
});

// ------------------------------------------------------- delivery keys

// GitHub's signature has no timestamp, so a captured delivery could be
// replayed for ever: a GitHub-signed webhook dedupes on its delivery id
// unless the file says otherwise (FOL-94).
test("signature: github dedupes on x-github-delivery by default; the file's own idempotency: wins; none turns it off", () => {
  assert.equal(flowWith("signature: github\nsigning_secret: GH_SECRET").idempotency, "x-github-delivery");
  assert.equal(flowWith("signature: github\nsigning_secret: GH_SECRET\nidempotency: body:id").idempotency, "body:id");
  for (const off of ["none", "None", "off", "false"]) {
    assert.equal(flowWith(`signature: github\nsigning_secret: GH_SECRET\nidempotency: ${off}`).idempotency, null, off);
  }
  // Only GitHub: the others sign a timestamp, and a plain hmac sender has no id to name.
  for (const sig of ["stripe", "slack", "hmac"]) assert.equal(flowWith(`signature: ${sig}\nsigning_secret: S`).idempotency, null, sig);
  // And the default reads the header GitHub sends.
  assert.equal(deliveryKey("x-github-delivery", (n) => (n === "x-github-delivery" ? "72d3162e-cc78-11e3-81ab-4c9367dc0958" : null), "{}"), "72d3162e-cc78-11e3-81ab-4c9367dc0958");
});

test("idempotency reads a header, or a top-level field of a JSON body", () => {
  const headers = (h: Record<string, string>) => (name: string) => h[name] ?? null;

  assert.equal(deliveryKey("x-delivery", headers({ "x-delivery": "abc" }), ""), "abc");
  assert.equal(deliveryKey("body:message_id", () => null, JSON.stringify({ message_id: "m-1" })), "m-1");
  // A number is an identifier too; it comes back as text because that is
  // what it is compared as.
  assert.equal(deliveryKey("body:id", () => null, JSON.stringify({ id: 42 })), "42");
});

test("a delivery that carries no key is admitted, never refused", () => {
  // Refusing a delivery because the sender omitted a header would turn
  // "dedupe when you can" into an outage.
  assert.equal(deliveryKey("x-delivery", () => null, ""), null);
  assert.equal(deliveryKey("body:id", () => null, "not json at all"), null);
  assert.equal(deliveryKey("body:id", () => null, JSON.stringify({ other: 1 })), null);
  assert.equal(deliveryKey(null, () => "anything", "{}"), null, "no idempotency: means no key");
});

test("a key is bounded — a sender does not get to write a megabyte into our state", () => {
  const long = "x".repeat(5000);
  assert.equal(deliveryKey("x-delivery", () => long, "")!.length, 200);
});

// ------------------------------------------------------ who may approve

test("no approvers: means the existing rule — whoever could reach the route", () => {
  assert.equal(mayApprove(flowWith("description: plain"), { email: "anyone@x.com", role: "editor" }), true);
});

test("approvers: is an allowlist, and admins is a role rather than an address", () => {
  const flow = flowWith("approvers: [ops@example.com, admins]");
  assert.equal(mayApprove(flow, { email: "ops@example.com", role: "viewer" }), true);
  assert.equal(mayApprove(flow, { email: "OPS@EXAMPLE.COM", role: "viewer" }), true, "case-insensitive");
  assert.equal(mayApprove(flow, { email: "someone@else.com", role: "admin" }), true, "admins");
  assert.equal(mayApprove(flow, { email: "someone@else.com", role: "owner" }), true, "owner is above admin");
  assert.equal(mayApprove(flow, { email: "someone@else.com", role: "editor" }), false);
});

test("a named list without admins does not let an admin through", () => {
  const flow = flowWith("approvers: ops@example.com");
  assert.equal(mayApprove(flow, { email: "boss@example.com", role: "owner" }), false);
});

// --------------------------------------------------------------- lint

test("check names a gate rule that can never apply", () => {
  const noGate = parseFlow(
    "x.md",
    "---\nname: x\napprovers: ops@example.com\napprove_within: 1d\n---\n\n1. [[writer]] — write\n",
  );
  const messages = lintFlow(noGate).map((w) => w.message);
  assert.ok(messages.some((m) => m.includes("approvers:")), "an approvers list with no gate is inert");
  assert.ok(messages.some((m) => m.includes("approve_within:")), "so is a deadline with no gate");
});

test("check names an idempotency key with no delivery to read, and a catchup with nothing to miss", () => {
  const scheduled = parseFlow(
    "x.md",
    '---\nname: x\ntrigger: schedule\nschedule: "0 5 * * *"\nidempotency: x-id\n---\n\n1. [[writer]] — write\n',
  );
  assert.ok(lintFlow(scheduled).some((w) => w.message.includes("idempotency:")));

  const manual = parseFlow("x.md", "---\nname: x\ncatchup: none\n---\n\n1. [[writer]] — write\n");
  assert.ok(lintFlow(manual).some((w) => w.message.includes("catchup:")));
});

test("a gate with its rules attached lints clean", () => {
  const good = parseFlow(
    "x.md",
    "---\nname: x\napprovers: ops@example.com\napprove_within: 1d\n---\n\n1! [[writer]] — write\n",
  );
  const messages = lintFlow(good).map((w) => w.message);
  assert.ok(!messages.some((m) => m.includes("approvers:") || m.includes("approve_within:")));
});

test("a duration under a second is one second, the same to check, the parser and the gate (FOL-729)", async () => {
  const { frontmatterProblems } = await import("../src/frontmatter-schema.ts");
  const { debouncesKeyedDeliveries, parseDuration } = await import("../src/store.ts");
  // `debounce: 0.1` unquoted is a YAML number; quoted, a string. Both were 0
  // or "not a duration" while the keyed-debounce rule said it debounced.
  for (const v of ["0.1", "\"0.1\"", "0.4s", "1.4"]) {
    const flow = flowWith(`debounce: ${v}\nthrottle: ${v}`);
    assert.equal(flow.debounce, 1, `debounce: ${v}`);
    assert.equal(flow.throttle, 1, `throttle: ${v}`);
  }
  assert.equal(parseDuration("0.1"), 1);
  assert.equal(parseDuration("1.6"), 2, "rounded to the nearest second past one");
  assert.equal(parseDuration("0"), undefined, "zero is no duration");
  assert.equal(flowWith("debounce: 0").debounce, null);
  // What the gate asks of the parsed flow and what check asks of the raw value agree.
  const parsed = flowWith("idempotency: x-delivery\ndebounce: 0.1");
  assert.equal(debouncesKeyedDeliveries({ idempotency: "x-delivery", debounce: 0.1 }), true);
  assert.equal(debouncesKeyedDeliveries({ idempotency: parsed.idempotency ?? false, debounce: parsed.debounce }), true);
  // check reads the raw value the same way: no "not a duration" for 0.1.
  const rules = (data: Record<string, unknown>) => frontmatterProblems("flow", data, () => null).map((p) => `${p.rule} ${p.key}`);
  assert.deepEqual(rules({ trigger: "webhook", debounce: 0.1, throttle: "0.5s" }), []);
  assert.deepEqual(rules({ trigger: "webhook", idempotency: "x-delivery", debounce: 0.1 }), ["config/idempotency-with-debounce debounce"]);
});

test("missing webhook signing secrets point to the project's vault", () => {
  const warning = lintFlow(flowWith("signature: hmac")).find((w) => w.message.includes("signing_secret:"));
  assert.match(warning?.detail ?? "", /Project Settings → Secrets/);
});
