import test from "node:test";
import assert from "node:assert/strict";
import { dockerfileFor } from "../src/container.ts";
import { NODE_BASE } from "../src/run-container.ts";
import { fingerprint, RUNTIME_NODE } from "../src/runtime.ts";

test("every image a script runs in has the runner's own Node.js", () => {
  assert.match(NODE_BASE, new RegExp(`^node:${RUNTIME_NODE}[.-]`), "RUNTIME_NODE moves with NODE_BASE");
  assert.match(dockerfileFor({ packages: [], npm: ["ms"] }), new RegExp(`^FROM node:${RUNTIME_NODE}-slim\n`));
  const both = dockerfileFor({ packages: ["six"], npm: ["ms"] });
  assert.match(both, new RegExp(`COPY --from=node:${RUNTIME_NODE}-slim /usr/local/bin/node `));
  assert.doesNotMatch(both, /install.* nodejs/, "never Debian's own older Node");
});

test("a new Node.js builds npm packages again, and leaves a Python environment as it is", () => {
  // The value a Python-only declaration has had since before Node 26: changing it would rebuild every venv.
  assert.equal(fingerprint({ packages: ["six"], npm: [] }), "a00f88b6fb4707c1");
  assert.notEqual(fingerprint({ packages: [], npm: ["ms"] }), "e77877a4285debe3");
});
