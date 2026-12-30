import path from "node:path";
import { anchoredReason } from "./places.ts";
import { FRONTMATTER, STEP_OPTIONS, schemaKindOf } from "./frontmatter-fields.ts";
import { STEP_RE, stripLink } from "./refs.ts";
import { isRuntimeTool } from "./tool-names.ts";
import { patchFrontmatter } from "./agents-md.ts";

export function identity(rel: string) {
  const kind = schemaKindOf(rel);
  if (kind && kind !== "agents-md") {
    const stem = path.basename(rel, ".md");
    const name =
      /\/(?:agent|tool|hook|SKILL|skill)\.md$/.test(rel) && rel.split("/").length > 2
        ? path.basename(path.dirname(rel))
        : stem;
    return { kind, name };
  }
  const doc = /^(?:agents\/[^/]+\/)?(knowledge|memory)\/(.+)\.md$/.exec(rel);
  return doc && !anchoredReason(rel) ? { kind: doc[1], name: doc[2] } : null;
}

export function referenceSpellings(kind: string, name: string) {
  if (kind === "knowledge" || kind === "memory")
    return [name, name + ".md", kind + "/" + name, kind + "/" + name + ".md"];
  return [name];
}

export function visitReferences(raw: string, rel: string, data: Record<string, unknown>,
  visit: (kind: string | undefined, name: string, field: string, line: number) => string | undefined,
  patch: Record<string, unknown> = {}) {
  const kind = schemaKindOf(rel);
  const header = /^---[^\n]*\n[\s\S]*?\n---(?:\r?\n|$)/;
  const headerText = header.exec(raw)?.[0] ?? "";
  const lines = headerText.split("\n");
  // A linked field value has already been visited with its declared target kind.
  const typedLinks = new Map<number, string[]>();
  function wikilinks(line: string, number: number, firstStepLink = -1, inHeader = false) {
    return line.replace(/\[\[(flow:)?([^\]\n]+)\]\]/g, (link, prefix, rawName: string, offset: number) => {
      const name = rawName.trim();
      const consumed = inHeader && typedLinks.get(number);
      if (consumed) {
        const index = consumed.indexOf((prefix ?? "") + name);
        if (index >= 0) {
          consumed.splice(index, 1);
          return link;
        }
      }
      const step = offset === firstStepLink;
      const targetKind = prefix ? "flow" : step ? "agent" : undefined;
      const replacement = visit(targetKind, name, step ? "step" : "wikilink", number);
      return replacement === undefined ? link : "[[" + (prefix ?? "") + rawName.replace(name, () => replacement) + "]]";
    });
  }
  if (kind) {
    for (const field of FRONTMATTER[kind]) {
      if (!field.references || data[field.key] == null) continue;
      const targetKind = field.references;
      const fieldLine = lines.findIndex(line => line.trimStart().startsWith(field.key + ":")) + 1;
      // Locate entries in a block list as well as names on the key's own line.
      let cursor = fieldLine - 1;
      let column = fieldLine ? lines[cursor].indexOf(":") + 1 : 0;
      let modified = false;
      const entryLine = (name: string) => {
        if (!fieldLine) return 1;
        for (let i = cursor; i < lines.length; i++) {
          const line = lines[i];
          if (i > cursor && /^\s*(?:[\w-]+:|---)/.test(line)) break;
          if (line.trimStart().startsWith("#")) continue;
          const at = line.indexOf(name, i === cursor ? column : 0);
          if (at >= 0) {
            cursor = i;
            column = at + name.length;
            return i + 1;
          }
        }
        return fieldLine;
      };
      const renameName = (value: string, linked: boolean) => {
        const ref = stripLink(value);
        const flowPrefix = field.references === "flow" && ref.name.startsWith("flow:");
        const name = flowPrefix ? ref.name.slice(5) : ref.name;
        if (field.references === "tool" && !linked && !ref.linked && isRuntimeTool(name)) return value;
        if (!name) return value;
        const line = entryLine(name);
        if (linked || ref.linked) {
          const consumed = typedLinks.get(line) ?? [];
          consumed.push(ref.name);
          typedLinks.set(line, consumed);
        }
        const replacement = visit(targetKind, name, field.key, line);
        if (replacement !== undefined && replacement !== name) modified = true;
        return replacement === undefined ? value : value.replace(ref.name, () => (flowPrefix ? "flow:" : "") + replacement);
      };
      const ancestors = new Set<unknown[]>();
      const apply = (value: unknown, linked: boolean): unknown => {
        if (Array.isArray(value)) {
          if (ancestors.has(value)) return value;
          ancestors.add(value);
          const result = value.map(entry => apply(entry, true));
          ancestors.delete(value);
          return result;
        }
        if (typeof value === "string")
          return value
            .split(",")
            .map((part) => renameName(part, linked))
            .join(",");
        if (value && typeof value === "object" && field.references === "tool") {
          return Object.fromEntries(Object.entries(value).map(([key, mode]) => [renameName(key, false), mode]));
        }
        return value;
      };
      const value = data[field.key];
      const changed = Array.isArray(value) ? value.map((entry) => apply(entry, false)) : apply(value, false);
      if (modified) patch[field.key] = changed;
    }
  }
  const updatedHeader = lines.map((line, i) => wikilinks(line, i + 1, -1, true)).join("\n");
  let text = updatedHeader + raw.slice(headerText.length);
  if (Object.keys(patch).length) text = patchFrontmatter(text, patch);
  const opts = new Map(STEP_OPTIONS.map((field) => [field.key, field.references]));
  const patchedHeader = header.exec(text)?.[0] ?? "";
  const bodyLine = lines.length;
  const body = text
    .slice(patchedHeader.length)
    .split("\n")
    .map((line, index) => {
      const number = bodyLine + index;
      const step = kind === "flow" ? STEP_RE.exec(line.replace(/\r$/, "")) : null;
      const option = kind === "flow" ? /^(\s+)([\w-]+):([^\r\n]*)/.exec(line) : null;
      const targetKind = option && opts.get(option[2]);
      if (option && targetKind) {
        return line.replace(
          option[0],
          () =>
            option[1] +
            option[2] +
            ":" +
            option[3].replace(
              /[\w-]+/g,
              (name) => visit(targetKind, name, option[2], number) ?? name,
            ),
        );
      }
      const firstLink = step ? line.indexOf("[[") : -1;
      return wikilinks(line, number, firstLink);
    })
    .join("\n");
  return patchedHeader + body;
}
