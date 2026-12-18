import type { CompletionContext } from "./completions.ts";
import type { FieldSpec } from "./frontmatter-fields.ts";
import { inputSeparators, splitInputs } from "./flow-option-values.ts";

/** The token after a shell word boundary, keeping an opening quote separate. */
function commandToken(text: string): string | undefined {
  return /(?:^|[\s\x60;&|()<>])("(?:project|workspace)\/(?:\\[^\r\n]|[^"\\\r\n])*|'(?:project|workspace)\/[^'\r\n]*|(?:project|workspace)\/[^\s"'\x60;&|()<>]*)$/.exec(text)?.[1];
}

export function pathCompletion(
  text: string, after: string, cursor: number, paths: readonly string[],
  mode?: FieldSpec["pathValue"],
): CompletionContext | null {
  let token: string | undefined;
  let listSuffix: string | undefined;
  let laterListEntry = false;
  const list = mode === "project-list" || mode === "storage-list";
  switch (mode) {
    case "project-list":
    case "storage-list": {
      const quote = /^["']/.exec(text)?.[0];
      const left = quote ? text.slice(1) : text;
      if (quote && left.includes(quote)) return null;
      const right = after.split(/[\r\n]/, 1)[0];
      const end = quote ? right.indexOf(quote) : right.search(/\s#/);
      const tail = end < 0 ? right : right.slice(0, end);
      const value = left + tail;
      const separators = mode === "project-list"
        ? [...inputSeparators(value)]
        : Array.from(value.matchAll(/,/g), match => match.index);
      const start = (separators.findLast(at => at < left.length) ?? -1) + 1;
      const next = separators.find(at => at >= left.length) ?? value.length;
      laterListEntry = next < value.length;
      token = left.slice(start).trimStart();
      if (mode === "project-list" && token.includes("{")) return null; // Do not complete inside a glob.
      listSuffix = value.slice(left.length, next).trimEnd();
      break;
    }
    case "project":
      if (!/^\s*[\[{]/.test(text)) token = text.trimStart();
      break;
    case "rows":
      token = /^rows\s+of\s+(.*)$/i.exec(text)?.[1];
      break;
    case "file-assertion":
      token = /^file:\s*(.*)$/i.exec(text)?.[1];
      break;
    case "command":
      token = commandToken(text);
      break;
    default:
      token = /("(?:project|workspace)\/[^"\r\n]*|'(?:project|workspace)\/[^'\r\n]*|\x60(?:project|workspace)\/[^\x60\r\n]*)$/.exec(text)?.[1]
        ?? /(?:^|[\s(])((?:project|workspace)\/[^\s\x60)"'<>]*)$/.exec(text)?.[1];
      break;
  }
  if (token === undefined) return null;
  const quote = (list ? /^["']/.exec(text) : /^["'\x60]/.exec(token))?.[0] ?? "";
  const rawQuery = list ? token : token.slice(quote.length);
  const doubleCommand = mode === "command" && quote === '"';
  const query = doubleCommand ? rawQuery.replace(/\\(["\\$\x60])/g, "$1") : rawQuery;
  const restOfLine = after.split(/[\r\n]/, 1)[0];
  const quotedSuffix = doubleCommand
    ? /^(?:\\.|[^"\\])*/.exec(restOfLine)?.[0] ?? ""
    : restOfLine.split(quote, 1)[0];
  const hasClosingQuote = quote && restOfLine[quotedSuffix.length] === quote;
  const bareRows = mode === "rows";
  if (quote && !doubleCommand && query.includes(quote)) return null;
  const root = /^(?:project|workspace)\//.exec(query)?.[0];
  const storage = mode === "storage-list";
  const pathQuery = query.slice(root?.length ?? 0);
  const storagePrefix = storage && pathQuery.startsWith("storage/") ? "storage/" : "";
  const rel = pathQuery.slice(storagePrefix.length);
  const at = rel.lastIndexOf("/") + 1;
  const dir = rel.slice(0, at);
  const leaf = rel.slice(at).toLowerCase();
  const base = (storage ? "storage/" : "") + dir;
  const prefix = (root ?? (mode === "project-list" || mode === "rows" || mode === "file-assertion" ? "project/" : "")) + storagePrefix;
  const items = root && storage && !storagePrefix
    ? "storage/".startsWith(rel) && paths.includes("storage/") ? [{ label: root + "storage/", insert: root + "storage/", hint: "folder" }] : []
    : paths.flatMap((path) => {
      if (!path.startsWith(base) || path === base) return [];
      const entry = path.slice(base.length);
      const folder = entry.endsWith("/");
      if (entry.replace(/\/$/, "").includes("/") || !entry.toLowerCase().startsWith(leaf)) return [];
      const label = storage && !root && !storagePrefix && !dir && entry === "storage/"
        ? "project/storage/storage/" : prefix + dir + entry;
      if (/[\r\n]/.test(label) || storage && label.includes(",") ||
          mode === "project-list" && splitInputs(label).length !== 1) return [];
      // A typed quote is kept. Quoting complete shell arguments also handles
      // spaces in file names, while folder picks leave room to keep typing.
      if (quote && !doubleCommand && label.includes(quote)) return [];
      const escaped = doubleCommand ? label.replace(/["\\$\x60]/g, "\\$&") : label;
      let insert = escaped + (quote && !bareRows && !folder && !laterListEntry && !hasClosingQuote ? quote : "");
      if (!quote && mode === "command" && /[^\p{L}\p{N}_.@/-]/u.test(label)) {
        insert = "'" + label.replaceAll("'", "'\\''") + (folder ? "" : "'");
      } else if (!quote && (mode === "project" || !mode) && /\s/.test(label)) {
        const delimiter = (mode === "project" ? ['"', "'"] : ['"', "'", "\x60"]).find(mark => !label.includes(mark));
        if (!delimiter) return [];
        insert = delimiter + label + (folder ? "" : delimiter);
      }
      return [{ label, insert, hint: folder ? "folder" : "file" }];
    });
  let suffix = listSuffix;
  if (suffix === undefined) {
    if (quote) suffix = quotedSuffix + (bareRows && hasClosingQuote ? quote : "");
    else if (mode === "command") suffix = /^[^\s"'\x60;&|()<>]*/.exec(after)?.[0];
    else if (bareRows) suffix = restOfLine.trimEnd();
    else if (mode) suffix = /^[^,\r\n"']*/.exec(after)?.[0].trimEnd();
    else suffix = /^[\p{L}\p{M}\p{N}_.@/-]*/u.exec(after)?.[0];
  }
  return items.length ? {
    from: cursor - rawQuery.length - (bareRows ? quote.length : 0),
    to: cursor + (suffix?.length ?? 0),
    query,
    items,
    title: storage ? "Storage path" : "Project path",
  } : null;
}
