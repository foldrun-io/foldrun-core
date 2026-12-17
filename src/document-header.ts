import { schemaKindOf } from "./frontmatter-fields.ts";

export type OwnerSource = "agent" | "flow" | "skill" | "tool" | "hook" | "eval" | "workspace" | "account";

/** `owner:` down the cascade: the file's own, the workspace AGENTS.md's, the
 *  account's. Blank and non-string values are skipped. The caller labels
 *  the source of the file’s own value. */
export function resolveOwner(
  own: unknown,
  workspace?: unknown,
  account?: unknown,
  ownKind: OwnerSource = "agent",
): { owner: string | null; ownerFrom: OwnerSource | null } {
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  for (const [v, from] of [[own, ownKind], [workspace, "workspace"], [account, "account"]] as const) {
    const t = text(v);
    if (t) return { owner: t, ownerFrom: from };
  }
  return { owner: null, ownerFrom: null };
}

/** The file or folder that gives a document its default name. */
export function documentName(file: string, scopeName?: string): string | undefined {
  const rel = file.replace(/^library\//, "");
  const parts = rel.split("/");
  const base = parts.at(-1)!;
  const kind = schemaKindOf(file);
  if (!kind) return undefined;
  if (kind === "agents-md") return scopeName;
  if ((kind === "skill" && base.toLowerCase() === "skill.md" && parts.at(-3) === "skills") ||
      (parts.length === 3 && ["agents", "tools", "hooks"].includes(parts[0]!))) {
    return parts.at(-2);
  }
  return base.replace(/\.md$/, "");
}

/** Project the author's map onto the wire format. YAML aliases can be cyclic
 * or expand far beyond the file's size, so bound the JSON expansion. */
export function metadataOf(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Date) return undefined;
  let remaining = 8 * 1024 * 1024;
  try {
    const json = JSON.stringify(value, (key, entry: unknown) => {
      remaining -= key.length + (typeof entry === "string" ? entry.length : 0) + 8;
      if (remaining < 0) throw new RangeError("metadata exceeds the serialization limit");
      return entry;
    });
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

export function documentMetadata(value: unknown): { metadata?: Record<string, unknown> } {
  const metadata = metadataOf(value);
  return metadata ? { metadata } : {};
}
