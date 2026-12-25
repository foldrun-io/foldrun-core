// A tool's program is sent nothing on its input. One that reads it must see
// the end at once: left open, the program waited for ever and the step stayed
// running, and paid for, until a person stopped it (dev, 25 Dec 2026).
//
//   node --test tests/tool-stdin.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runScript } from "../src/script-tools.ts";

test("a tool that reads its input ends instead of waiting", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "tool-stdin-"));
  const agentDir = path.join(ws, "agents", "a");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "read.mjs"), 'let s = ""; for await (const c of process.stdin) s += c; console.log("read " + s.length);\n');
  try {
    // The time limit only stops a broken build from hanging the suite.
    const r = await runScript(agentDir, { name: "read", description: "", run: "read.mjs", args: {}, timeout: 20 }, {}, {}, "", {}, null);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /read 0/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
