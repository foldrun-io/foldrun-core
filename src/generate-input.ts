// Read in the browser too (the dashboard): nothing here may need Node. Reading a source file is generate-source.ts.

import { GENERATE_FORMATS } from "./frontmatter-fields.ts";

/** Made from files, not from text or a spec. gz holds one. */
export const GENERATE_ARCHIVES: readonly string[] = ["zip", "tar", "gz"];
export const GENERATE_TEMPLATES = ["default", "dark", "editorial", "bold"] as const;
/** The most one request may weigh, pictures included. */
export const GENERATE_INPUT_MAX = 4 * 1024 * 1024;
/** The most a file may weigh that comes back inside an answer (POST /v1/generate). */
export const GENERATE_INLINE_MAX = 12 * 1024 * 1024;
/** JSON.parse's reviver: a number too long for a JavaScript number (an account number) keeps every digit it was
 *  written with, all the way through the next JSON.stringify. Refused where the runtime cannot do that. */
export function exactNumbers(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value !== "number" || Number.isSafeInteger(value)) return value;
  const source = context?.source;
  const raw = (JSON as JSON & { rawJSON?: (token: string) => unknown }).rawJSON;
  if (source !== undefined && raw) return source.replace(/\D/g, "").length > 15 ? raw(source) : value;
  if (Number.isInteger(value)) throw new Error(`the number ${value} is too long to keep every digit: put it in quotes`);
  return value;
}
export const generateName = (name: unknown, format: string): name is string =>
  typeof name === "string" &&
  /^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,149}$/u.test(name) &&
  new TextEncoder().encode(name).length <= 200 &&
  name.endsWith("." + format);
/** The name with its ending: a model often says "Hello" for a PDF. A name that ends as another kind of file stays
 *  as it is, for generateName to refuse. */
export function withFormat<T>(name: T, format: string): T | string {
  if (typeof name !== "string" || !name || name.endsWith("." + format)) return name;
  const end = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase();
  // data.csv and backup.tar as gz are data.csv.gz and backup.tar.gz.
  if (format === "gz" && end !== "gz") return name + ".gz";
  if (end === format) return name.slice(0, -format.length) + format;
  return end && (GENERATE_FORMATS as readonly string[]).includes(end) ? name : name + "." + format;
}

export const GENERATE_HELP = [
  "Create one file. Input is exactly one of markdown, spec or files.",
  "markdown: txt, md, docx, pdf, png, pptx (a slide at each # or ## heading).",
  "spec: {rows: [[…]]} for csv and xlsx; {text} for txt, docx and pdf; any JSON for json and yaml; {text} (the XML itself, no doctype) for xml; {svg} for svg and png; {html, width?, height?, artboard?} for a designed page as pdf or png (self-contained: no scripts, nothing from the internet).",
  "A deck as pptx, pdf (one page a slide) or png (every slide on one picture): {slides: [{layout?, title?, body?, notes?, …}], accent?: \"#RRGGBB\", footer?, dir?: rtl | ltr}. layout: title, section, content, columns, quote, numbers, table, chart, image, closing.",
  "files: [{name, base64}] for zip and tar; one of them for gz.",
  "template: default, dark, editorial or bold for a deck; default for docx and xlsx.",
].join("\n");
