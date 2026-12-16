// The Files API's ids and expiry (src/api-files.ts, storage.ts
// isExpiredApiFile): an id carries its expiry, and past it the store no
// longer finds the file.
//
//   node --test tests/api-files.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import { newFileId, parseFileId, fileIdOfPath, apiFilePath } from "../src/api-files.ts";
import { isExpiredApiFile } from "../src/storage.ts";

test("an id with an expiry folds it in; one without never expires", () => {
  const now = Math.floor(Date.now() / 1000);
  const past = newFileId(now - 10);
  const future = newFileId(now + 3600);
  const forever = newFileId();
  assert.equal(isExpiredApiFile(apiFilePath(past, "a.txt")), true);
  assert.equal(isExpiredApiFile(apiFilePath(future, "a.txt")), false);
  assert.equal(isExpiredApiFile(apiFilePath(forever, "a.txt")), false);
  assert.equal(fileIdOfPath(apiFilePath(future, "a.txt")), future);
});

test("only paths under api-files/<id>/ count, and an expiry no date can hold is no id", () => {
  assert.equal(isExpiredApiFile("reports/file_aaaaaaaaaaaaaaaaaaaaaaaa_x1/a.txt"), false);
  assert.equal(parseFileId(`file_${"a".repeat(24)}_xzzzzzzzzzz`), null);
  assert.equal(isExpiredApiFile(`api-files/file_${"a".repeat(24)}_xzzzzzzzzzz/a.txt`), false);
  assert.equal(fileIdOfPath("api-files/not-an-id/a.txt"), null);
});
