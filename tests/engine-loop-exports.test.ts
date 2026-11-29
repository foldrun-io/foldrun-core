import { test } from "node:test";
import assert from "node:assert/strict";
import { globMatcher, globProblem } from "../src/engine-loop.ts";

test("engine-loop gives the Grep/Glob file filter core itself uses (FOL-491)", () => {
  const ts = globMatcher("*.ts");
  assert.equal(ts("a.ts"), true);
  assert.equal(ts("a.json"), false);
  assert.equal(globProblem("*.ts"), null);
});
