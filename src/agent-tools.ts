// Agent-as-tool: consult a colleague without ending your turn.
//
//   agents: [researcher]        # in agent.md frontmatter
//
// gives the agent one tool per named colleague — consult_researcher(question)
// — that runs that agent's persona as a one-shot, toolless model call and
// returns its answer inline. "Toolless" is the design, not a shortcut: a
// consult is asking a specialist what they think, and a consultant who could
// edit files or call APIs mid-question would be the supervisor pattern the
// spec rejects, wearing a different hat. Depth is structurally one — the
// callee is built without an agents server of its own.
//
// The flow file still owns the orchestration: who may be consulted is
// declared per agent, cost lands on the consulting step, and nothing about
// what runs next is decided by a model.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configMatter } from "./matter.ts";
import { z } from "zod";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { inheritedModelSetting, resolveModel, resolveEffort, type Effort } from "./store.ts";
import { settingWord, wireModelOf } from "./model-names.ts";
import { clampEffort, type Catalog } from "./catalog.ts";
import { namedSupplyModel, supplyModelName, type SupplyAnswer } from "./model-supply.ts";
import { executeStep } from "./step-exec.ts";
import type { ModelSpend } from "./model-spend.ts";
import { refNames } from "./refs.ts";

export interface ConsultSpec {
  name: string;
  systemPrompt: string;
  model: string;
  /** The colleague's effort, including its project or team default. */
  effort: Effort | null;
}


/**
 * Read the consultable colleagues' personas, host-side. Names that don't
 * resolve to an agent are reported, not silently dropped.
 */
export function gatherConsults(
  workspaceRoot: string,
  names: unknown,
  scope?: { tenant: string; projectDir: string },
): { consults: ConsultSpec[]; missing: string[]; refused?: { name: string; reason: string }[] } {
  const list = refNames(names);
  const consults: ConsultSpec[] = [];
  const missing: string[] = [];
  const refused: { name: string; reason: string }[] = [];
  const inherited = (key: "model" | "effort") =>
    scope ? inheritedModelSetting(key, scope.projectDir, scope.tenant)?.value : undefined;
  for (const name of list) {
    const file = path.join(workspaceRoot, "agents", name, "agent.md");
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || !fs.existsSync(file)) {
      missing.push(name);
      continue;
    }
    const parsed = configMatter(fs.readFileSync(file, "utf8"));
    // A colleague whose file still says a retired tier word (FOL-753) is
    // consulted on its family: resolveModel maps the word.
    consults.push({
      name,
      systemPrompt:
        `${parsed.content.trim()}\n\n` +
        `You are being consulted by another agent mid-task. Answer the question ` +
        `directly and completely in your reply — you have no tools and no files; ` +
        `everything you know is in this prompt and the question.`,
      model: resolveModel(settingWord(parsed.data.model) ?? inherited("model")),
      effort: resolveEffort(settingWord(parsed.data.effort) ?? inherited("effort")),
    });
  }
  return { consults, missing, ...(refused.length ? { refused } : {}) };
}

export interface ConsultToolResult {
  /** Passed to the SDK as an in-process MCP server (the agent just sees tools). */
  server: ReturnType<typeof createSdkMcpServer> | null;
  toolNames: string[];
  /** Model spend by the consults so far — the caller adds it to its step. */
  drainCost: () => number;
  /** Their calls' tokens, for a host that prices them (run-container.ts). */
  drainSpend: () => ModelSpend[];
}

/** Resolve the calls on the caller's route, before proxying its endpoint. */
export function resolveConsults(
  consults: ConsultSpec[],
  env: Record<string, string | undefined>,
  catalog: Catalog | null,
  supply: Extract<SupplyAnswer, { kind: "foldrun" }> | null,
  emit: (type: "info" | "error", text: string) => void,
): ConsultSpec[] {
  return consults.map((consult) => {
    const named = supply ? namedSupplyModel(consult.model) : null;
    let model = consult.model;
    if (named && supply && named.provider === supply.provider) {
      model = supply.door ? supplyModelName(named.provider, named.model) : named.model;
    }
    const { effort, note } = clampEffort(catalog, wireModelOf(model, env), consult.effort);
    if (note) emit("info", `consult ${consult.name} — ${note}`);
    return { ...consult, model, effort };
  });
}

/**
 * The MCP server carrying one consult_<name> tool per colleague. Works in
 * both homes — the server process and the runner container — because it
 * takes values, not stores.
 */
export function buildConsultTools(
  consults: ConsultSpec[],
  env: Record<string, string | undefined>,
  emit: (type: "info" | "error", text: string) => void,
  /** What an answer cost at list price, where the list is at hand; null: not known. */
  priceSpend?: (spend: ModelSpend[]) => number | null,
): ConsultToolResult {
  if (consults.length === 0) return { server: null, toolNames: [], drainCost: () => 0, drainSpend: () => [] };
  let cost = 0;
  const spent: ModelSpend[] = [];

  const tools = consults.map((c) =>
    tool(
      `consult_${c.name.replaceAll("-", "_")}`,
      `Ask ${c.name} — a colleague agent — one question and get their answer inline. ` +
        `They see only your question, not your files or conversation; include everything they need in it.`,
      { question: z.string().describe("The complete, self-contained question") },
      async (args) => {
        const started = Date.now();
        // Toolless and homeless on purpose: the consult reads and writes
        // nothing — cwd is a throwaway so even a confused model call has no
        // tree to touch (and no tools to touch it with).
        const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-consult-"));
        try {
          const outcome = await executeStep({
            agentDir: scratch,
            workspaceRoot: scratch,
            libraryRoot: scratch,
            prompt: args.question,
            model: c.model,
            effort: c.effort,
            systemPrompt: c.systemPrompt,
            allowed: [],
            mcpNames: [],
            mcpServers: {},
            env,
            emit: () => {}, // the consult's inner monologue stays its own
          });
          // Not the asking step's own model: named by the id it was sent as.
          const spend = (outcome.spend ?? []).map(({ own: _own, ...g }) => ({ ...g, declared: g.declared ?? wireModelOf(c.model, env) }));
          spent.push(...spend);
          const usd = (spend.length ? priceSpend?.(spend) : null) ?? outcome.costUsd ?? 0;
          cost += usd;
          emit(
            "info",
            `consult ${c.name} → ${outcome.status} ($${usd.toFixed(4)}, ${Date.now() - started}ms)`,
          );
          return {
            content: [{ type: "text" as const, text: outcome.result ?? "(no answer)" }],
            isError: outcome.status === "failed",
          };
        } finally {
          fs.rmSync(scratch, { recursive: true, force: true });
        }
      },
    ),
  );

  return {
    server: createSdkMcpServer({ name: "foldrun_agents", version: "1.0.0", alwaysLoad: true, tools }),
    toolNames: consults.map((c) => `mcp__foldrun_agents__consult_${c.name.replaceAll("-", "_")}`),
    drainCost: () => cost,
    drainSpend: () => spent,
  };
}
