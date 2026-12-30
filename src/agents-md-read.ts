// Reading an AGENTS.md whole: its settings and the words a running agent is
// given. Apart from runner.ts, so that asking for one setting does not take
// the runner with it.
import fs from "node:fs";
import path from "node:path";
import { configMatter } from "./matter.ts";

/**
 * Rewrite a pre-rename `mdagent_version:` in an AGENTS.md to `foldrun_version:`,
 * once, in place.
 *
 * The reader used to accept both spellings, which meant the old name lived on
 * forever in files nobody would ever edit. Migrating on touch retires it: the
 * first read of an account or workspace converts the file, and after that
 * there is one name in the codebase and one name on disk.
 *
 * Only the key is touched — same line, same value, same everything else — so
 * a file with comments or unusual formatting comes through unchanged.
 */
export function adoptLegacyVersionKey(dir: string): void {
  for (const name of ["AGENTS.md", "project.md"]) {
    const file = path.join(/*turbopackIgnore: true*/ dir, name);
    let raw: string;
    try {
      raw = fs.readFileSync(/*turbopackIgnore: true*/ file, "utf8");
    } catch {
      continue;
    }
    if (!/^mdagent_version:/m.test(raw)) continue;
    try {
      fs.writeFileSync(file, raw.replace(/^mdagent_version:/m, "foldrun_version:"));
    } catch {
      /* read-only checkout, or a source tree we do not own: the caller reads
         the file either way, and a missing version is a warning, not a stop. */
    }
  }
}

/**
 * AGENTS.md without the block a coding tool reads.
 *
 * AGENTS.md is two things in a foldrun folder: the account's (or
 * workspace's) own context, which every running agent is given, and — the
 * convention Next.js set — the file a coding agent (Claude Code, Cursor,
 * Codex) reads before it edits the folder. The CLI writes a short managed
 * block for the second reader between these markers; it is about editing
 * the files, not about doing the work, so no running agent is shown it.
 */
export const AGENT_RULES_START = "<!-- BEGIN:foldrun-agent-rules -->";
export const AGENT_RULES_END = "<!-- END:foldrun-agent-rules -->";
export function withoutAgentRules(body: string): string {
  let out = body;
  for (;;) {
    const start = out.indexOf(AGENT_RULES_START);
    if (start === -1) return out;
    const end = out.indexOf(AGENT_RULES_END, start);
    if (end === -1) return out;
    out = out.slice(0, start) + out.slice(end + AGENT_RULES_END.length);
  }
}

export function readAgentsMd(dir: string): { data: Record<string, unknown>; body: string } | null {
  // Convert a pre-rename `mdagent_version:` before parsing. One name in the
  // code, one on disk — the reader no longer knows two spellings, so a file
  // written before the rename is migrated here rather than tolerated forever.
  adoptLegacyVersionKey(dir);
  for (const name of ["AGENTS.md", "project.md"]) {
    const file = path.join(/*turbopackIgnore: true*/ dir, name);
    if (!fs.existsSync(/*turbopackIgnore: true*/ file)) continue;
    try {
      const parsed = configMatter(fs.readFileSync(/*turbopackIgnore: true*/ file, "utf8"));
      return { data: parsed.data as Record<string, unknown>, body: withoutAgentRules(parsed.content).trim() };
    } catch {
      return null;
    }
  }
  return null;
}
