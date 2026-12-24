import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { blocksFromText, contentFromText, mailLangOf, renderMail, type MailBrand, type MailContent, type MailLang, type RenderedMail } from "../src/mail-layout.ts";

const { cases } = JSON.parse(fs.readFileSync(new URL("./fixtures/mail-layout-golden.json", import.meta.url), "utf8")) as {
  cases: { name: string; lang: MailLang; brand: MailBrand; mail: MailContent; want: RenderedMail }[];
};

for (const c of cases) test(`the family's shared layout, byte for byte: ${c.name}`, () => {
  // The one difference: no alt words on the logo, whose name stands beside it.
  const want = { ...c.want, html: c.want.html.replace(`height="28" alt="${c.brand.name}"`, `height="28" alt=""`) };
  assert.deepEqual(renderMail(c.mail, c.lang, c.brand), want);
});

const brand = { ...cases[0].brand, support: "https://help.example.test/" };
test("a support page is linked, never a mailto", () => {
  const r = renderMail(cases[0].mail, "en", brand);
  assert.match(r.html, /<a href="https:\/\/help\.example\.test\/"[^>]*>help\.example\.test<\/a>/);
  assert.doesNotMatch(r.html, /mailto:/);
});

test("text with one address gets the button; several get links; words stay in order", () => {
  assert.deepEqual(blocksFromText("Run failed\nat step 2\n\nOpen the run: https://a.test/r\n", "en"),
    [{ p: "Run failed\nat step 2" }, { button: { label: "Open the run", url: "https://a.test/r" } }]);
  assert.deepEqual(blocksFromText("Decide:\nApprove: https://a.test/y\nReject: https://a.test/n", "en"),
    [{ p: "Decide:" }, { links: [{ label: "Approve", url: "https://a.test/y" }] }, { links: [{ label: "Reject", url: "https://a.test/n" }] }]);
  assert.deepEqual(blocksFromText("https://a.test/x", "fa"), [{ button: { label: "باز کردن", url: "https://a.test/x" } }]);
});

test("a link block takes web addresses only", () => {
  const r = renderMail({ ...cases[0].mail, blocks: [{ links: [{ label: "<x>", url: "javascript:alert(1)" }] }] }, "en", brand);
  assert.match(r.html, /<a href="#"[^>]*>&lt;x&gt;<\/a>/);
});

test("facts, a list, a code and the small print come out of plain text", () => {
  assert.deepEqual(blocksFromText("workspace: desk\nrun: r1\n\nThese:\n  A_KEY\n  B_KEY\n\nNote: one line stays words", "en"),
    [{ facts: [["workspace", "desk"], ["run", "r1"]] }, { p: "These:" }, { list: ["A_KEY", "B_KEY"] }, { p: "Note: one line stays words" }]);
  const code = "Your code: 123456\n\nIt works once.";
  assert.deepEqual(blocksFromText(code, "en", { codes: true, notes: true }), [{ p: "Your code:" }, { code: "123456" }, { note: "It works once." }]);
  assert.deepEqual(blocksFromText(code, "en"), [{ p: "Your code: 123456" }, { p: "It works once." }], "only where a code is meant");
});

test("the heading is the text's own first line when the subject repeats it", () => {
  const c = contentFromText("✗ publish failed — no key", "✗ publish failed\n\nno key\n", "en");
  assert.equal(c.heading, "✗ publish failed");
  assert.deepEqual(c.blocks, [{ p: "no key" }]);
  assert.equal(contentFromText("Subject", "Body.", "en").heading, "Subject");
  for (const text of ["Your sign-in code is 123456", "Your sign-in code is:\n\n    123456", "Your sign-in code: 123456"])
    assert.deepEqual(contentFromText("Your sign-in code", text, "en", { codes: true }).blocks, [{ code: "123456" }], text);
});

test("English words in a Persian brand's mail are set left to right", () => {
  assert.equal(mailLangOf("run failed", "fa"), "en");
  assert.equal(mailLangOf("اجرا ناموفق بود: deploy", "fa"), "fa");
  assert.equal(mailLangOf("اجرا", "en"), "en");
});
