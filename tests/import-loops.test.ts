import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { importLoops } from "../scripts/import-loops.mjs";

const SRC = path.join(import.meta.dirname, "..", "src");

test("no file in src needs itself through others", () => {
  assert.deepEqual(importLoops(SRC), [], "move what both files need into a file of its own (src/places.ts is one)");
});

test("a loop is found, `import type` is not one, `import { type A }` loads the file and is", async () => {
  const fs = await import("node:fs"), os = await import("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loops-"));
  const put = (f: string, s: string) => fs.writeFileSync(path.join(dir, f), s);
  put("a.ts", 'import { b } from "./b.ts";\nexport const a = 1;\n');
  put("b.ts", 'import type { A } from "./a.ts";\nexport const b = 1;\n');
  assert.deepEqual(importLoops(dir), []);
  put("b.ts", 'import { type A } from "./a.ts";\nexport const b = 1;\n');
  assert.deepEqual(importLoops(dir), [["a.ts", "b.ts"]]);
  put("b.ts", 'export {\n  a, // re-exported; "here"\n} from "./a.ts";\nexport const b = 1;\n');
  assert.deepEqual(importLoops(dir), [["a.ts", "b.ts"]]);
  put("b.ts", 'export * from "./c.ts";\nexport const b = 1;\n');
  put("c.ts", 'import "./a.ts";\n');
  assert.deepEqual(importLoops(dir), [["a.ts", "b.ts", "c.ts"]]);
  put("c.ts", 'export const c = 1;  import "./a.ts";\n');
  assert.equal(importLoops(dir).length, 1, "anywhere on a line");
  put("c.ts", 'const s = `\nimport "./a.ts";\n`;\n/*\nimport "./a.ts";\n*/\nexport const c = () => [s, import("./a.ts")];\n');
  assert.deepEqual(importLoops(dir), [], "not in a text, a comment, or import() when called");
  put("c.ts", 'import "./a.ts";\n');
  assert.deepEqual(importLoops(dir, [["c.ts", "a.ts"]]), [], "an import left out by name");
  fs.rmSync(dir, { recursive: true, force: true });
});
