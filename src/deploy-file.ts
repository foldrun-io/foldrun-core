// The same file crosses JSON on deploy, skill import and restore. Text stays
// readable there. A file that cannot make the trip through UTF-8 rides as bytes.
import { isUtf8 } from "node:buffer";

export interface SentFile {
  content: string;
  encoding?: "base64";
}

export interface DeployFile extends SentFile {
  path: string;
}

// Even an empty attachment or an ASCII-only PDF needs to round-trip through
// the attachment writer, which preserves whitespace and adds no newline.
export function attachmentSent(bytes: Buffer): SentFile {
  return { content: bytes.toString("base64"), encoding: "base64" };
}

export function deployFile(path: string, bytes: Buffer): DeployFile {
  // A literal NUL is valid in authored UTF-8 (including gallery JavaScript).
  // Run data can instead be a binary file with a text extension, e.g. UTF-16 CSV.
  const runData = /^(?:agents\/[^/]+\/)?(?:state|storage|outputs|memory(?!\/.+\.md$))\//.test(path);
  return !isUtf8(bytes) || (bytes.includes(0) && (runData || !SCRIPT_EXT.test(path)))
    ? { path, ...attachmentSent(bytes) }
    : { path, content: bytes.toString("utf8") };
}

/** Both local trees and published manifests restore source and skill attachments. */
export function restoreFile(path: string, bytes: Buffer): DeployFile | null {
  const file = deployFile(path, bytes);
  return !file.encoding || isSkillAsset(path.replace(/^library\//, "")) ? file : null;
}

export function fileBytes(file: SentFile): Buffer {
  return Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8");
}

// Text the editor can change. A skill can also hold files it cannot edit.
// csv/tsv: a desk's registers and ledgers (who was emailed, what was
// posted) are tables, and refusing them meant a register could be neither
// seeded nor read through the door — only rewritten by a run (2026-09-15).
export const SCRIPT_EXT = /\.(py|sh|[mc]?js|ts|rb|sql|graphql|gql|proto|txt|json|ya?ml|toml|env|md|[ct]sv)$/i;

/** A program a hook or tool folder brings by a plain name, as plugins do (`hooks/<name>/bin/check`): its first line says what runs it. */
export const HOOK_PROGRAM = /^(?:hooks|tools)\/[^/]+\/(?:[^/.][^/]*\/)*[A-Za-z0-9_-]+$/;

export const SKILL_MEMBER = /^(?:agents\/[^/]+\/)?skills\/[^/]+\/.+/;

// Only a folder skill has attachments. Its instructions, configuration and
// code still go through the text readers and their checks.
export function isSkillAsset(rel: string): boolean {
  if (!SKILL_MEMBER.test(rel) || SCRIPT_EXT.test(rel)) return false;
  if (/[\\\x00-\x1f\x7f]/.test(rel)) return false;
  return rel.split("/").every((s) => s && !s.startsWith(".") && !["runs", "outputs", "node_modules", "secrets.json"].includes(s) && Buffer.byteLength(s) <= 255);
}

// Buffer.from alone accepts truncated base64. Use the same check on a single
// write and on a deploy, before replacing anything.
export function decodeAttachment(path: string, content: string, encoding: unknown): { bytes: Buffer } | { problem: string } {
  if (encoding !== "base64") return { problem: "invalid file encoding" };
  const bytes = Buffer.from(content, "base64");
  if (bytes.toString("base64") !== content) return { problem: "invalid file encoding" };
  if (!isSkillAsset(path)) return { problem: "only a skill attachment can be sent as base64" };
  return { bytes };
}

export function encodingProblem(file: DeployFile): string | null {
  if (file.encoding === undefined) return null;
  const result = decodeAttachment(file.path, file.content, file.encoding);
  return "problem" in result ? result.problem : null;
}
