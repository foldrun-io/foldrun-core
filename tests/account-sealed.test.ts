// The account file browser never serves the vault, the money or the
// bookkeeping. billing.json, oauth-connections.json and secret-health.json
// were listed and served to any member until 2026-09-24.
//
//   node --test tests/account-sealed.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { accountDir, accountFileSealed, listAccountFiles, readAccountFile } from "../src/store.ts";

test("private account files are sealed and left out of the listing", () => {
  const dir = accountDir("sealtest");
  fs.mkdirSync(path.join(dir, "once"), { recursive: true });
  fs.mkdirSync(path.join(dir, "library", "skills"), { recursive: true });
  for (const f of ["secrets.json", "oauth-clients.json", "ledger.jsonl", "billing.json", "oauth-connections.json", "secret-health.json", "once/abc", "billing.json.imported-2026-09-24", "AGENTS.md", "library/skills/x.md"]) {
    fs.writeFileSync(path.join(dir, f), "{}");
  }
  for (const f of ["secrets.json", "oauth-clients.json", "ledger.jsonl", "billing.json", "oauth-connections.json", "secret-health.json", "once/abc", "topups/x", "billed/run-1", "billing.json.imported-2026-09-24", "oauth-connections.json.imported-2026-09-24"]) {
    assert.ok(accountFileSealed(f), `${f} must be sealed`);
  }
  for (const f of ["AGENTS.md", "library/skills/x.md"]) assert.equal(accountFileSealed(f), null, `${f} is authored`);
  const listed = listAccountFiles("sealtest");
  for (const f of ["billing.json", "oauth-connections.json", "secret-health.json", "once/abc", "secrets.json", "billing.json.imported-2026-09-24"]) {
    assert.ok(!listed.includes(f), `${f} must not be listed`);
  }
  assert.ok(listed.includes("AGENTS.md"));
});

test("FOL-595: the ledger a move into the database set aside (its lines name who paid) is sealed and unlisted, with the once/billed folders beside it", () => {
  const dir = accountDir("sealtest-ledger");
  const aside = ["ledger.jsonl.imported-2026-11-30", "ledger.jsonl.imported-2026-11-30-2", "once.imported-2026-11-30/run:r1", "billed.imported-2026-11-30/run-1"];
  for (const f of aside) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), JSON.stringify({ kind: "run", usd: -0.1, payer: "u_secret_payer" }) + "\n");
  }
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "# hi");
  const listed = listAccountFiles("sealtest-ledger");
  for (const f of aside) {
    assert.ok(!listed.includes(f), `${f} must not be listed`);
    assert.ok(accountFileSealed(f), `${f} must be sealed`);
    const got = readAccountFile("sealtest-ledger", f);
    assert.ok("sealed" in got, `${f} must not be served`);
  }
  assert.equal(listed.some((f) => f.includes("imported")), false);
  assert.ok(listed.includes("AGENTS.md"));
  // An authored file that only looks alike stays readable.
  assert.equal(accountFileSealed("notes.jsonl.imported-2026-11-30"), null);
});
