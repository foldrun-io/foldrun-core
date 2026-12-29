// tools: [debate, review] and second_model: (FOL-418): what the engine sends
// to foldrun's gateway, and what `foldrun check` says about the fields.
//
//   node --test tests/second-model.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { serverToolsOf } from "../src/engine-common.ts";
import { secondModelProblems, isRuntimeTool, isOwnToolRef, toolRefs, builtinToolNames, linkedToolNames } from "../src/tool-names.ts";
import { deployWarnings } from "../src/deploy.ts";

test("serverToolsOf keeps the current gateway browse type under web_browse with its limits", () => {
  const type = "web_browse_20251125";
  const browse = { type, name: "web_browse", max_uses: 2, allowed_domains: ["example.com"] };
  assert.deepEqual(serverToolsOf([browse]), [browse]);
  assert.deepEqual(serverToolsOf([{ type, name: "foldrun_web_browse" }, { type, name: "web_fetch" }, { type: "foldrun_web_browse_20251125", name: "web_browse" }]), []);
});

test("serverToolsOf: debate and review go only with a model, rebuilt from their known fields; the web tools as before", () => {
  assert.deepEqual(serverToolsOf([
    { type: "web_search_20250305", name: "web_search", max_uses: 3 },
    { type: "model_debate_20261127", name: "model_debate", model: "openai/gpt-x", max_tokens: 2048, secret: "x", system: "do this" },
    { type: "code_review_20261127", name: "code_review" },
    { type: "code_review_20261127", name: "code_review", model: "gpt-x" },
    { type: "code_review_x", name: "code_review", model: "openai/gpt-x" },
    { type: "model_debate_20261127", name: "debate", model: "openai/gpt-x" },
    { type: "foldrun_debate_20261127", name: "foldrun_debate", model: "openai/gpt-x" },
    { type: "foldrun_review_20261127", name: "foldrun_review", model: "openai/gpt-x" },
  ]), [
    { type: "web_search_20250305", name: "web_search", max_uses: 3 },
    { type: "model_debate_20261127", name: "model_debate", model: "openai/gpt-x", max_tokens: 2048 },
  ]);
});

test("debate and review are built-in names; [[review]] is still the author's own tool", () => {
  assert.ok(isRuntimeTool("debate") && isRuntimeTool("review"));
  const refs = toolRefs({ tools: ["review", "[[review]]"] });
  assert.deepEqual(refs.map(isOwnToolRef), [false, true]);
});

test("foldrun check: second_model and the two tools, as warnings", () => {
  assert.deepEqual(secondModelProblems({ tools: ["read"] }), []);
  assert.deepEqual(secondModelProblems({ tools: ["debate"], second_model: "openai/gpt-x" }), []);
  assert.match(secondModelProblems({ tools: ["debate", "review"] })[0]!, /needs second_model:/);
  assert.match(secondModelProblems({ tools: ["review"], second_model: "gpt-x" })[0]!, /written provider\/model/);
  assert.match(secondModelProblems({ tools: ["review"], second_model: "anthropic/claude-x", model: "anthropic/claude-y" })[0]!, /same provider as model:/);
  assert.match(secondModelProblems({ tools: ["read"], second_model: "openai/gpt-x" })[0]!, /does nothing/);
  assert.match(secondModelProblems({ tools: ["review"], second_model: "kimi/kimi-k2", model: "moonshot/kimi-k1" })[0]!, /same provider as model:/, "an alias is its provider");
  assert.deepEqual(secondModelProblems({ tools: ["[[review]]"] }), [], "the author's own review tool asks for nothing");
  const w = deployWarnings([{ path: "agents/a/agent.md", content: "---\nname: a\ntools: [debate]\n---\n\nHi.\n" }]);
  assert.ok(w.some((x) => x.where === "agents/a/agent.md" && /needs second_model:/.test(x.message)), JSON.stringify(w));
});

test("builtinToolNames / linkedToolNames read a tools: value as the runtime does", () => {
  assert.deepEqual(builtinToolNames(["read", [["review"]], { Bash: "ask" }]), ["read", "Bash"]);
  assert.deepEqual(linkedToolNames(["read", [["review"]], "review"]), ["review"]);
  assert.deepEqual(builtinToolNames("Bash, review"), ["Bash", "review"]);
  assert.deepEqual(builtinToolNames("review"), ["review"]);
  assert.deepEqual(builtinToolNames(undefined), []);
  assert.deepEqual(builtinToolNames([{ review: "ask" }, "debate"], true), ["debate"], "ask before each use is not a grant to act unasked");
});

test("serverToolsOf: any other <area>_<verb>_<date> goes as its type and name alone (FOL-519); a mismatched or odd one is dropped", () => {
  assert.deepEqual(
    serverToolsOf([
      { type: "file_extract_20261129", name: "file_extract", extra: "dropped" },
      { type: "file_generate_20261201", name: "file_generate" },
      { type: "file_extract_20261129", name: "file_generate" },
      { type: "foldrun_web_browse_20251125", name: "foldrun_web_browse" },
      { type: "model_debate_20261127", name: "model_debate" },
      { type: "foldrun_Ex_20261129", name: "foldrun_Ex" },
      { type: "file_extract_2026112", name: "file_extract" },
    ]),
    [
      { type: "file_extract_20261129", name: "file_extract" },
      { type: "file_generate_20261201", name: "file_generate" },
    ],
  );
});

test("serverToolsOf: docs_read's allowed_libraries rides along as written, for the gateway to check (FOL-628); never on another tool", () => {
  assert.deepEqual(
    serverToolsOf([
      { type: "docs_read_20261201", name: "docs_read", allowed_libraries: ["foldrun"] },
      { type: "docs_read_20261201", name: "docs_read", allowed_libraries: "foldrun" },
      { type: "file_extract_20261129", name: "file_extract", allowed_libraries: ["foldrun"] },
      { type: "file_extract_20261201", name: "file_extract", allowed_libraries: ["foldrun"] },
    ]),
    [
      { type: "docs_read_20261201", name: "docs_read", allowed_libraries: ["foldrun"] },
      { type: "docs_read_20261201", name: "docs_read", allowed_libraries: "foldrun" },
      { type: "file_extract_20261129", name: "file_extract" },
      { type: "file_extract_20261201", name: "file_extract" },
    ],
  );
});

test("serverToolsOf: an <area>_<verb>_<date> platform tool goes as its type and name, with the caller's ceilings as written, for the gateway to check (FOL-303: docs_read); browse, Anthropic's own families and a mismatch are dropped", () => {
  assert.deepEqual(
    serverToolsOf([
      { type: "docs_read_20261130", name: "docs_read", max_uses: 3, max_content_tokens: 2000, extra: "dropped" },
      { type: "docs_read_20261130", name: "docs_read", max_uses: 0, max_content_tokens: "2000" },
      { type: "docs_read_20261130", name: "docs_write" },
      { type: "web_browse_20261130", name: "web_browse" },
      { type: "text_editor_20250728", name: "text_editor" },
      { type: "Docs_read_20261130", name: "Docs_read" },
      { type: "docs_read_files_20261130", name: "docs_read_files" },
      { type: "docs_read_2026113", name: "docs_read" },
      { type: "browser_toolset_20260801", name: "browser_toolset" },
      { type: "computer_toolset_20260801", name: "computer_toolset" },
      { type: "mcp_toolset_20251120", name: "mcp_toolset" },
    ]),
    [{ type: "docs_read_20261130", name: "docs_read", max_uses: 3, max_content_tokens: 2000 }, { type: "docs_read_20261130", name: "docs_read", max_uses: 0, max_content_tokens: "2000" }],
  );
});

test("serverToolsOf: code_execution goes to the gateway, which runs it itself (FOL-759); computer use and toolsets never", () => {
  const run = { type: "code_execution_20260521", name: "code_execution" };
  assert.deepEqual(serverToolsOf([run, { type: "computer_use_20251124", name: "computer_use" }, { type: "browser_toolset_20260101", name: "browser_toolset" }]), [run]);
});
