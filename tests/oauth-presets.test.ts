import assert from "node:assert/strict";
import test from "node:test";
import { OAUTH_PROVIDER_PRESETS } from "../src/oauth-presets.ts";
import { oauthTokenRequest } from "../src/oauth-token.ts";

test("OAuth provider presets have unique IDs and HTTPS endpoints and docs", () => {
  const required = ["google", "microsoft", "slack", "github", "gitlab", "notion", "atlassian", "salesforce",
    "hubspot", "zoom", "dropbox", "box", "linear", "asana", "figma"];
  const ids = new Set<string>();
  for (const preset of OAUTH_PROVIDER_PRESETS) {
    assert.match(preset.id, /^[a-z][a-z0-9-]+$/);
    assert.ok(!ids.has(preset.id), preset.id);
    ids.add(preset.id);
    assert.ok(preset.label.trim());
    assert.equal(typeof preset.scopes_example, "string");
    for (const url of [preset.authorize_url, preset.token_url, preset.docs_url, ...(preset.issuer ? [preset.issuer] : [])]) {
      const parsed = new URL(url);
      assert.equal(parsed.protocol, "https:", url);
      assert.ok(!parsed.username && !parsed.password && !parsed.hash, url);
    }
    assert.ok(!("client_secret" in preset) && !("client_id" in preset));
    for (const key of ["scope", "state", "redirect_uri", "client_id", "response_type", "code_challenge"]) {
      assert.ok(!Object.hasOwn(preset.authorize_extra ?? {}, key), `${preset.id}: ${key}`);
    }
  }
  assert.ok(required.every((id) => ids.has(id)));
  assert.ok(OAUTH_PROVIDER_PRESETS.find((preset) => preset.id === "gitlab")?.issuer);
});

test("JSON presets keep their token format for code exchange and refresh", () => {
  for (const id of ["notion", "atlassian"]) {
    const preset = OAUTH_PROVIDER_PRESETS.find((item) => item.id === id)!;
    const client = { ...preset, client_id: "app", client_secret: "secret" };
    const code = oauthTokenRequest(client, { grant_type: "authorization_code", code: "code" });
    const refresh = oauthTokenRequest(client, { grant_type: "refresh_token", refresh_token: "refresh" });
    assert.equal(code.headers["content-type"], "application/json");
    assert.equal(JSON.parse(code.body).code, "code");
    assert.equal(JSON.parse(refresh.body).refresh_token, "refresh");
    if (id === "notion") {
      assert.match(code.headers.authorization, /^Basic /);
      assert.equal(JSON.parse(code.body).client_secret, undefined);
    } else {
      assert.equal(JSON.parse(code.body).client_secret, "secret");
    }
  }
});
