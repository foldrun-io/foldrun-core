// A turn of a project's shared coding agent (FOL-550) gets no secret at all:
// none it declares, none an API names, none from the account — it runs for
// every editor of the project. The same agent in an ordinary run keeps its
// own. And its conversation key is in a scope no client's context id makes.
//
//   node --test tests/shared-turn-secrets.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentContext } from "../src/runner.ts";
import { setSecret } from "../src/secrets.ts";
import { writeRun, type RunRecord } from "../src/store.ts";
import { contextKey, runContext, sharedRunContext, SHARED_CONTEXT_ID } from "../src/conversation.ts";

const OWN = "own-value-for-test";
const ACCT = "account-value-for-test";

function run(id: string, context: RunRecord["context"]): RunRecord {
  return {
    id,
    flow: "adhoc:coder",
    tags: [],
    status: "running",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    steps: [],
    ...(context ? { context } : {}),
  } as unknown as RunRecord;
}

test("a shared-agent turn resolves no secret; the same agent's ordinary run keeps its own", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-shared-secrets-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    const agentDir = path.join(ws, "agents/coder");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(
      path.join(agentDir, "agent.md"),
      "---\nname: coder\ndescription: codes\nsecrets: [OWN_KEY, ACCOUNT_KEY]\n" +
        "apis:\n  - name: crm\n    base: https://crm.example.com\n    auth: { header: Authorization, value: \"Bearer ${CRM_TOKEN}\" }\n" +
        "mcpServers:\n  local:\n    command: node\n    args: [x.js]\n    env: { TOKEN: \"${OWN_KEY}\" }\n  remote:\n    url: https://mcp.example.com/mcp\n    headers: { Authorization: \"Bearer ${ACCOUNT_KEY}\" }\n---\n\nCode.\n",
    );
    setSecret("acme", "OWN_KEY", OWN, "desk");
    // An account secret, the fallback a workspace without one would use.
    setSecret("acme", "ACCOUNT_KEY", ACCT);
    setSecret("acme", "CRM_TOKEN", ACCT);
    writeRun("acme", "desk", run("run-plain", runContext("code-1")));
    writeRun("acme", "desk", run("run-shared", sharedRunContext("desk")));

    type Ctx = { secretEnv: Record<string, string>; secretScopes: Record<string, string>; mcpServers: Record<string, { env?: Record<string, string>; headers?: Record<string, string> }> };
    const plain = agentContext(agentDir, "acme", [], { runId: "run-plain", agent: "coder" }, null, true) as Ctx;
    assert.equal(plain.secretEnv.OWN_KEY, OWN);
    assert.equal(plain.mcpServers.local!.env!.TOKEN, OWN, "an ordinary run's MCP server gets its secret");
    assert.equal(plain.secretEnv.ACCOUNT_KEY, ACCT);

    const shared = agentContext(agentDir, "acme", [], { runId: "run-shared", agent: "coder" }, null, true) as Ctx;
    assert.deepEqual(shared.secretEnv, {}, "no secret reaches a shared turn");
    // Nor through an MCP server's environment or headers (review, FOL-550).
    assert.equal(shared.mcpServers.local!.env!.TOKEN, "${OWN_KEY}");
    assert.equal(shared.mcpServers.remote!.headers!.Authorization, "Bearer ${ACCOUNT_KEY}");
    assert.ok(!Object.values(shared.secretEnv).includes(OWN));
    assert.deepEqual(Object.keys(shared.secretScopes ?? {}), [], "and none is even looked up");
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the shared agent's conversation key is not one a client's context id makes", () => {
  const s = sharedRunContext("desk");
  assert.equal(s.id, SHARED_CONTEXT_ID);
  assert.equal(s.shared, true);
  assert.notEqual(s.key, contextKey(SHARED_CONTEXT_ID));
  assert.notEqual(s.key, contextKey("desk"));
  assert.notEqual(s.key, sharedRunContext("desk2").key);
  assert.equal(s.key, sharedRunContext("desk").key);
});
