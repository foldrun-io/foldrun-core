// Writes tests/fixtures/mail-layout-golden.json from the family's shared mail
// layout, so src/mail-layout.ts is held to the same output:
//   node scripts/mail-golden.mjs <path to the shared layout's index.ts>
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const from = process.argv[2];
if (!from) { console.error("usage: node scripts/mail-golden.mjs <shared mail index.ts>"); process.exit(2); }
const { renderEmail } = await import(pathToFileURL(path.resolve(from)).href);
const file = new URL("../tests/fixtures/mail-layout-golden.json", import.meta.url);
const { cases } = JSON.parse(fs.readFileSync(file, "utf8"));
for (const c of cases) c.want = renderEmail(c.mail, c.lang, c.brand);
fs.writeFileSync(file, JSON.stringify({ cases }, null, 1) + "\n");
console.log(`${cases.length} cases written`);
