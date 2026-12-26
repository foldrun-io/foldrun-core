import assert from "node:assert/strict";
import { test } from "node:test";
import { BROWSE_ENVIRONMENT, readEnvironmentValue } from "../src/browse-environment.ts";
import { BROWSE_ENGINE_LIMITS, BROWSE_SETTING_KEYS, browseSettingsEnv, readBrowseSettings, webProblems } from "../src/providers.ts";
import { BROWSE_FIELDS, BROWSE_IDENTITY_FIELDS } from "../src/frontmatter-fields.ts";
import { frontmatterJsonSchema } from "../src/frontmatter-json-schema.ts";
import { readFrontmatter } from "../src/store.ts";
import { completionsAt } from "../src/completions.ts";
import { slimBrowseBlocker } from "../src/browser-pod.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ALL = {
  screen: "1440x900", scale: 2, mobile: true, touch: true, cores: 6, reduced_motion: true, contrast: "more", forced_colors: true,
  media: "print", network: "slow-3g", cpu_slowdown: 4, clock: "2030-01-31T09:00:00Z", javascript: false, text_size: 1.5, vision: "blurred",
  posture: "folded", sensors: { tilt: [10, 20, 30], movement: [1, 2, 3] }, idle: "locked", client_certificate: "CLIENT_CERT",
  client_certificate_origin: "https://portal.example.com", camera: "test", microphone: "test", fonts: ["library/fonts/Brand.ttf"],
};

test("every environment key is read from the block and travels as one setting", () => {
  assert.deepEqual(Object.keys(ALL).sort(), BROWSE_ENVIRONMENT.map((e) => e.key).sort(), "this test names every key");
  const read = readBrowseSettings({ engine: "chrome", ...ALL });
  assert.equal(read.error, undefined);
  assert.equal(read.rest, undefined, "none is taken for a vendor's setting");
  assert.deepEqual(read.settings.environment, ALL);
  assert.deepEqual(JSON.parse(browseSettingsEnv(read.settings).FOLDRUN_BROWSER_ENVIRONMENT!), ALL);
  assert.equal(browseSettingsEnv({}).FOLDRUN_BROWSER_ENVIRONMENT, undefined);
});

test("a wrong value is refused by name, and a certificate pasted in is not said back", () => {
  const bad: Record<string, unknown[]> = {
    screen: ["big", "1x1", "99999x100", 1440], scale: [0, 9, "x"], mobile: ["maybe"], cores: [0, 1.5, 500], contrast: ["less"], media: ["tv"],
    network: ["5g"], cpu_slowdown: [0.5, 100], clock: ["tomorrow", 5], text_size: [9], vision: ["none"], posture: ["bent"],
    sensors: ["x", {}, { tilt: [1, 2] }, { tilt: [1, 2, 900] }, { wind: [1, 2, 3] }], idle: ["away"],
    client_certificate_origin: ["http://a.com", "https://a.com/x", ".a.com"], camera: ["real"], microphone: [true],
    fonts: ["/etc/a.ttf", ["../a.ttf"], ["a.woff2"], []],
  };
  for (const [key, values] of Object.entries(bad)) for (const v of values) {
    assert.match(readBrowseSettings({ [key]: v }).error ?? "", new RegExp(`^web\\.browse\\.${key} `), `${key}: ${JSON.stringify(v)}`);
  }
  const pasted = "-----BEGIN PRIVATE KEY-----abc";
  const err = readEnvironmentValue("client_certificate", pasted).error!;
  assert.match(err, /NAME of a vault secret/);
  assert.ok(!err.includes("abc"));
  assert.match(readBrowseSettings({ client_certificate: "CERT" }).error!, /needs client_certificate_origin/);
  for (const key of ["platform", "os", "gpu", "chip", "client_hints"]) assert.ok(!BROWSE_SETTING_KEYS.includes(key), `${key} is not a setting`);
});

test("an identity carries the same keys, over the block's", () => {
  const read = readBrowseSettings({ client_certificate_origin: "https://a.example.com", client_certificate: "A", identities: { phone: { screen: "390x844", touch: true, locale: "fa-IR" } } });
  assert.equal(read.error, undefined);
  assert.deepEqual(read.settings.identities!.phone, { locale: "fa-IR", environment: '{"screen":"390x844","touch":true}' });
  assert.match(readBrowseSettings({ identities: { x: { cores: 0 } } }).error!, /identities\.x\.cores is a whole number/);
  assert.match(readBrowseSettings({ identities: { x: { client_certificate: "A" } } }).error!, /identities\.x\.client_certificate needs/);
});

test("check refuses what the engine, a vendor or a live session cannot do", () => {
  const problems = (browse: Record<string, unknown>) => webProblems({ web: { browse } }).join("\n");
  assert.equal(problems({ engine: "chrome", ...ALL }), "");
  assert.equal(problems({ engine: "edge", ...ALL }), "");
  assert.match(problems({ engine: "firefox", mobile: true }), /web\.browse\.mobile: mobile is a Chromium feature/);
  assert.equal(problems({ engine: "webkit", mobile: true, network: "offline", scale: 2, clock: "2030-01-01" }), "");
  assert.match(problems({ engine: "webkit", network: "4g" }), /network=4g is a Chromium feature/);
  for (const engine of ["lightpanda", "obscura"]) for (const key of Object.keys(ALL)) {
    if (key.startsWith("client_certificate")) continue;
    assert.match(problems({ engine, [key]: (ALL as Record<string, unknown>)[key] }), new RegExp(`web\\.browse\\.${key}: `), `${engine} ${key}`);
  }
  assert.match(problems({ engine: "chrome", cores: 4, identities: { ff: { engine: "firefox" } } }), /engine firefox with web\.browse\.cores/);
  assert.match(problems({ engine: "firefox", identities: { ff: { cores: 2 } } }), /identities\.ff\.cores/);
  assert.match(problems({ live: true, clock: "2030-01-01" }), /clock is given to a browser or page as it opens/);
  assert.match(problems({ via: "browserbase", key: "${BB}", camera: "test" }), /web\.browse\.camera: .* on its own machine/);
  for (const row of Object.values(BROWSE_ENGINE_LIMITS)) assert.equal(new Set(row.cannot).size, row.cannot.length, "no entry twice");
});

test("a step that needs its own browser for them is not put on the slim image", () => {
  assert.match(slimBrowseBlocker({ FOLDRUN_BROWSER_ENVIRONMENT: '{"cores":4}' })!, /cores/);
  assert.match(slimBrowseBlocker({ FOLDRUN_BROWSER_IDENTITIES: JSON.stringify({ a: { environment: '{"fonts":["a.ttf"]}' } }) })!, /fonts/);
  assert.equal(slimBrowseBlocker({ FOLDRUN_BROWSER_ENVIRONMENT: '{"screen":"800x600"}' }), null);
});

test("the editor and the JSON schema offer exactly the keys the reader takes", () => {
  const vendor = ["provider", "via", "key"]; // read by the vendor resolver
  assert.deepEqual(BROWSE_FIELDS.map((f) => f.key).filter((k) => !vendor.includes(k)).sort(), BROWSE_SETTING_KEYS.filter((k) => k !== "session").sort());
  for (const f of BROWSE_IDENTITY_FIELDS) {
    const err = readBrowseSettings({ identities: { x: { [f.key]: { a: 1 } } } }).error ?? "";
    assert.ok(!/not an identity setting/.test(err), `${f.key}: ${err}`);
  }
  for (const kind of ["agent", "agents-md"]) {
    const web = frontmatterJsonSchema(kind).properties.web!;
    const browse = web.properties!.browse!.properties!;
    assert.deepEqual(browse.vision!.enum, BROWSE_ENVIRONMENT.find((e) => e.key === "vision")!.values);
    assert.equal(web.additionalProperties, undefined, "offered, not enforced");
    assert.ok((browse.identities!.additionalProperties as { properties: object }).properties.hasOwnProperty("screen"));
    for (const p of ["foldrun", "cloudagent", "local", "browserbase"]) assert.ok(browse.provider!.enum!.includes(p), `provider offers ${p}`);
    assert.deepEqual(browse.provider!.enum, browse.via!.enum, "via offers the same providers as provider");
  }
  const at = (text: string) => completionsAt("agents/a/agent.md", text, text.length, { agents: [], flows: [], knowledge: [], skills: [], tools: [], secrets: [], types: [] });
  assert.ok(at("---\nweb:\n  browse:\n    sc")!.items.some((i) => i.label === "screen"));
  assert.deepEqual(at("---\nweb:\n  browse:\n    posture: ")!.items.map((i) => i.label), ["continuous", "folded"]);
  assert.ok(at("---\nweb:\n  browse:\n    provider: ")!.items.some((i) => i.label === "local") && at("---\nweb:\n  browse:\n    provider: ")!.items.some((i) => i.label === "foldrun"));
  assert.ok(at("---\nweb:\n  browse:\n    identities:\n      phone:\n        to")!.items.some((i) => i.label === "touch"));
  assert.ok(at("---\nweb:\n  br")!.items.some((i) => i.label === "browse"));
});

test("an unquoted YAML date is a clock", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fr-env-"));
  try {
    const f = path.join(dir, "agent.md");
    fs.writeFileSync(f, "---\nname: a\nweb:\n  browse:\n    clock: 2030-01-31T09:00:00Z\n---\nx\n");
    const front = readFrontmatter(f) as { web: { browse: unknown } };
    assert.match(readBrowseSettings(front.web.browse).settings.environment!.clock!, /^2030-01-31T09:00:00(\.000)?Z$/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
