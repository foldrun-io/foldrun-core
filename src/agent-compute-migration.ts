import { patchFrontmatter } from "./agents-md.ts";
import matter, { configMatter, jobFold } from "./matter.ts";
import { computeFields, removedAgentCompute } from "./step-limits.ts";
import { readCompute } from "./resources.ts";
import { retiredModelWord } from "./model-names.ts";

/** Prepare a source revision for one stored agent. Preserve the prompt bytes. */
export function migrateAgentCompute(text: string): string | null {
  const removed = removedAgentCompute(configMatter(text).data);
  if (!removed) return null;

  const compute = computeFields(removed.replacement);
  const { problems } = readCompute(compute, "agent");
  if (problems.length) throw new Error(problems.join("; "));

  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = text.slice(bom.length);
  const match = /^(---[ \t]*\r?\n)[\s\S]*?\r?\n---(?=[ \t]*(?:\r?\n|$))/.exec(source);
  if (!match) throw new Error("agent frontmatter has no closing delimiter");
  const { data, content } = matter(source);
  const patch: Record<string, unknown> = { size: null, resources: null, compute };
  for (const key of ["guardrail", "governance"]) {
    const block = data[key];
    if (!block || typeof block !== "object" || Array.isArray(block) || block instanceof Date) continue;
    const rest = { ...block };
    delete rest.compute;
    if (key === "guardrail") delete rest.resources;
    if (Object.keys(rest).length !== Object.keys(block).length) patch[key] = Object.keys(rest).length ? rest : null;
  }
  const verify = (updated: string) => {
    const parsed = configMatter(updated);
    if (parsed.content !== content) throw new Error("agent prompt changed");
    if (removedAgentCompute(parsed.data)) throw new Error("old compute fields are still present");
    const conflicts = jobFold(parsed.data)?.conflicts;
    if (conflicts?.size) throw new Error(`conflicting frontmatter fields: ${[...conflicts.keys()].join(", ")}`);
  };
  try {
    const updated = patchFrontmatter(source, patch);
    verify(updated);
    return bom + updated;
  } catch {
    // A root written as an inline map, or a merge that supplies the old
    // keys, needs a parsed rewrite of the header.
  }

  const front = { ...data };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete front[key];
    else front[key] = value;
  }
  const ending = match[1].endsWith("\r\n") ? "\r\n" : "\n";
  const header = matter.stringify("", front).trimEnd().replaceAll("\n", ending);
  const updated = bom + header + source.slice(match[0].length);
  verify(updated);
  return updated;
}

/**
 * The way back for a rollback past settings plan row 12: an agent the
 * migration rewrote to `compute: {vcpu, memory, disk}` gets
 * `resources: {cpu, memory, disk}` again, which a release from before row 12
 * reads on top of its default size (it reads `compute:` on flows only, so an
 * agent left on `compute:` would run at the default). The migration left
 * default dimensions out of `compute:`, so the same figures in `resources:`
 * resolve to the same sandbox. Null when there is nothing to put back.
 */
export function revertAgentCompute(text: string): string | null {
  const parsed = configMatter(text);
  if (removedAgentCompute(parsed.data)) return null;
  const top = parsed.data.compute;
  const { data, content } = matter(text.startsWith("﻿") ? text.slice(1) : text);
  const guardrail = data.guardrail && typeof data.guardrail === "object" && !Array.isArray(data.guardrail) ? (data.guardrail as Record<string, unknown>) : null;
  const raw = data.compute ?? guardrail?.compute ?? top;
  if (raw === undefined || raw === null) return null;
  const { value, problems } = readCompute(raw, "agent");
  if (problems.length) throw new Error(problems.join("; "));
  const fields = computeFields(value);
  if (!Object.keys(fields).length) return null;
  const { vcpu, ...rest } = fields;
  const resources = { ...(vcpu === undefined ? {} : { cpu: vcpu }), ...rest };
  const patch: Record<string, unknown> = { compute: null, resources };
  if (guardrail && Object.hasOwn(guardrail, "compute")) {
    const kept = { ...guardrail };
    delete kept.compute;
    patch.guardrail = Object.keys(kept).length ? kept : null;
  }
  const bom = text.startsWith("﻿") ? "﻿" : "";
  const updated = patchFrontmatter(text.slice(bom.length), patch);
  if (configMatter(updated).content !== content) throw new Error("agent prompt changed");
  return bom + updated;
}

/**
 * An agent whose `model:` is a retired tier word (`fast`, `default`, `max`,
 * …) gets the family it ran on (`haiku`, `sonnet`, `opus`), which every
 * release reads, so it is safe on either side of the deploy that retired the
 * words. A list (one model per attempt) has each word replaced. The prompt
 * bytes are kept. Null when there is nothing to change.
 */
export function migrateAgentModel(text: string): string | null {
  const model = configMatter(text).data.model;
  const swap = (v: unknown) => retiredModelWord(v) ?? v;
  let next: unknown;
  if (typeof model === "string" && retiredModelWord(model)) next = retiredModelWord(model);
  else if (Array.isArray(model) && model.some((v) => retiredModelWord(v))) next = model.map(swap);
  else return null;
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = text.slice(bom.length);
  const { data, content } = matter(source);
  const verify = (updated: string) => {
    const parsed = configMatter(updated);
    if (parsed.content !== content) throw new Error("agent prompt changed");
    const after = parsed.data.model;
    if ((Array.isArray(after) ? after : [after]).some((v) => retiredModelWord(v))) throw new Error("a retired model word is still present");
  };
  try {
    const updated = patchFrontmatter(source, { model: next });
    verify(updated);
    return bom + updated;
  } catch {
    // A root written as an inline map, or an anchor on the model line that a
    // later alias uses, needs a parsed rewrite of the header (aliases resolved).
  }
  const match = /^(---[ \t]*\r?\n)[\s\S]*?\r?\n---(?=[ \t]*(?:\r?\n|$))/.exec(source);
  if (!match) throw new Error("agent frontmatter has no closing delimiter");
  const ending = match[1].endsWith("\r\n") ? "\r\n" : "\n";
  const header = matter.stringify("", { ...data, model: next }).trimEnd().replaceAll("\n", ending);
  const updated = header + source.slice(match[0].length);
  verify(updated);
  return bom + updated;
}

/** Every rewrite a stored agent needs for this release: compute fields, then
 *  model names. Null when the agent is already current. */
export function migrateAgentSource(text: string): string | null {
  const computed = migrateAgentCompute(text);
  const modelled = migrateAgentModel(computed ?? text);
  return modelled ?? computed;
}
