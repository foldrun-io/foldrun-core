// A gallery tool nobody installed, run on the host. In a sandbox the gallery
// is laid down under the library, so `account/tools/<t>/…` is simply there;
// `foldrun run` on a laptop has no such merge, and an agent granting
// `web` found no program to run.
//
//   node --test tests/run-path-gallery.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveRunPath } from "../src/script-tools.ts";
import { registerPlatform, resetPlatform } from "../src/platform.ts";

function tree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "run-path-"));
  const agentDir = path.join(root, "ws", "agents", "a");
  const libTools = path.join(root, "library", "tools");
  const gallery = path.join(root, "gallery");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(libTools, { recursive: true });
  fs.mkdirSync(path.join(gallery, "tools", "web"), { recursive: true });
  fs.writeFileSync(path.join(gallery, "tools", "web", "run.mjs"), "");
  return { root, agentDir, libTools, gallery };
}

test("with no copy in the library, the gallery's program is the one that runs", () => {
  const t = tree();
  registerPlatform({ galleryDir: () => t.gallery });
  try {
    assert.equal(resolveRunPath(t.agentDir, "account/tools/web/run.mjs", t.libTools), path.join(t.gallery, "tools", "web", "run.mjs"));
  } finally {
    resetPlatform();
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});

test("an installed copy still wins over the gallery", () => {
  const t = tree();
  const own = path.join(t.root, "library", "tools", "web", "run.mjs");
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, "");
  registerPlatform({ galleryDir: () => t.gallery });
  try {
    assert.equal(resolveRunPath(t.agentDir, "account/tools/web/run.mjs", t.libTools), own);
  } finally {
    resetPlatform();
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});

test("with no gallery at all, the library path is answered as before", () => {
  const t = tree();
  try {
    assert.equal(resolveRunPath(t.agentDir, "account/tools/web/run.mjs", t.libTools), path.join(t.root, "library", "tools", "web", "run.mjs"));
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});

test("retired script paths do not resolve, including relative paths back to the shared directory", () => {
  const t = tree();
  try {
    for (const run of ["scripts/x.py", "../../scripts/x.py", "workspace/scripts/x.py", "account/scripts/x.py", "shared/x.py", "library/x.py"]) {
      assert.equal(resolveRunPath(t.agentDir, run, t.libTools), null, run);
    }
    const helper = "workspace/tools/report/scripts/run.py";
    assert.equal(resolveRunPath(t.agentDir, helper, t.libTools), path.join(t.root, "ws/tools/report/scripts/run.py"));
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});
