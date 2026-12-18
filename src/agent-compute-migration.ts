import { patchFrontmatter } from "./agents-md.ts";
import matter, { configMatter, jobFold } from "./matter.ts";
import { computeFields, removedAgentCompute } from "./step-limits.ts";
import { readCompute } from "./resources.ts";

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
