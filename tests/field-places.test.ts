import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { FRONTMATTER } from "../src/frontmatter-fields.ts";
import { frontmatterJsonSchema } from "../src/frontmatter-json-schema.ts";

test("check --schema describes both places for every field, including grouped spellings", () => {
  for (const [kind, fields] of Object.entries(FRONTMATTER)) {
    const { properties } = frontmatterJsonSchema(kind);
    for (const field of fields) {
      const place = properties[field.key]["x-foldrun-place"];
      assert.ok(place?.cloud && place.local, kind + "." + field.key);
      if (field.job) assert.deepEqual(properties[field.job].properties?.[field.key]["x-foldrun-place"], place);
    }
  }
  const agent = frontmatterJsonSchema("agent").properties;
  assert.notEqual(agent.compute["x-foldrun-place"].local, agent.compute["x-foldrun-place"].cloud);
  assert.match(agent.sandbox["x-foldrun-place"].local, /shared files/i);
});

test("both Checks pages carry the current field table", {
  skip: existsSync(new URL("../../foldrun-docs/", import.meta.url)) ? false : "docs sibling absent",
}, () => {
  const script = fileURLToPath(new URL("../scripts/field-places-doc.mjs", import.meta.url));
  const check = spawnSync(process.execPath, [script, "--check"], { encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
});
