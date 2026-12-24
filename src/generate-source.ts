import fs from "node:fs";
import path from "node:path";
import { exactNumbers, GENERATE_INPUT_MAX } from "./generate-input.ts";

export { generateName } from "./generate-input.ts";

const PICTURES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml" };
const SOURCES = [".json", ".html", ".htm", ".svg", ".md", ".markdown", ".txt"];
const FONTS: Record<string, string> = { ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".otf": "font/otf" };

/**
 * The input for one file from a file a person or an agent keeps and edits: a .json spec, an .html page, an .svg, or
 * text. The pictures it names by path go with it, since the engine reaches neither this disk nor the internet: in a
 * spec `image: "logo.png"` or `image: {path, alt}`; in a page its `src`, `url()` and stylesheets. Nothing outside
 * `root` is read, through a link neither, and only files of these kinds, so never a key beside them: the source may
 * be another's text. Throws one plain sentence.
 */
export function generateSource(file: string, root: string): { spec: unknown } | { markdown: string } {
  const top = fs.realpathSync(root);
  let left = GENERATE_INPUT_MAX;
  const within = (dir: string, at: string) => {
    const rel = path.relative(dir, at);
    return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
  };
  const read = (from: string, name: string, kinds: string[]): Buffer => {
    const at = path.resolve(from, name);
    // By its name first: on Windows, looking at a network path already calls that computer.
    if (!within(path.resolve(root), at) && !within(top, at)) throw new Error(`${name} is outside this folder: copy it in first`);
    let real: string;
    try {
      real = fs.realpathSync(at);
    } catch {
      throw new Error(`${name} is not there`);
    }
    if (!within(top, real)) throw new Error(`${name} is outside this folder: copy it in first`);
    // A link named logo.png may be to anything.
    for (const file of [at, real]) if (!kinds.includes(path.extname(file).toLowerCase())) throw new Error(`${name} is not a ${kinds.join(", ")} file`);
    const stat = fs.statSync(real);
    if (!stat.isFile()) throw new Error(`${name} is not a file`);
    // As base64, which is a third larger.
    left -= Math.ceil(stat.size / 3) * 4;
    if (left < 0) throw new Error(`${name} takes the pictures past ${GENERATE_INPUT_MAX / 1024 / 1024} MB together: make them smaller first (1600 pixels wide is enough)`);
    return fs.readFileSync(real);
  };
  const text = (from: string, name: string, kinds: string[]) => {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(read(from, name, kinds));
    } catch (err) {
      throw err instanceof TypeError ? new Error(`${name} is not UTF-8 text`) : err;
    }
  };
  // page.html#a: the one board of that id.
  const board = /^(.+\.html?)#([\w-]{1,64})$/i.exec(file);
  if (board) file = board[1]!;
  const dir = path.dirname(path.resolve(file));
  const body = text(dir, path.basename(file), SOURCES);
  const kind = path.extname(file).toLowerCase();
  if (kind === ".svg") return { spec: { svg: body } };
  if (kind === ".html" || kind === ".htm") return { spec: { html: selfContained(body, dir, read, text), ...(board ? { artboard: board[2] } : {}) } };
  if (kind !== ".json") return { markdown: body };
  let spec: unknown;
  try {
    spec = JSON.parse(body, exactNumbers);
  } catch (err) {
    throw new Error(`${path.basename(file)} is not valid JSON: ${err instanceof Error ? err.message : err}`);
  }
  const slides = (spec as { slides?: unknown } | null)?.slides;
  for (const slide of Array.isArray(slides) ? slides : []) {
    const image = slide?.image;
    const name = typeof image === "string" ? image : image?.path;
    if (typeof name !== "string") continue;
    if (!/\.(png|jpe?g)$/i.test(name)) throw new Error(`${name}: a slide takes a .png or .jpg picture`);
    slide.image = { base64: read(dir, name, [".png", ".jpg", ".jpeg"]).toString("base64"), ...(typeof image?.alt === "string" ? { alt: image.alt } : {}) };
  }
  return { spec };
}

/** The page with its own files inside it. An address on the internet stays as it is: the engine refuses it by name. */
function selfContained(html: string, dir: string, read: (from: string, name: string, kinds: string[]) => Buffer, text: (from: string, name: string, kinds: string[]) => string): string {
  const inside = (from: string, raw: string): string | null => {
    const name = raw.trim().replace(/&amp;/g, "&");
    if (!name || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(name)) return null;
    const bare = name.replace(/[?#].*$/, "");
    const type = PICTURES[path.extname(bare).toLowerCase()] ?? FONTS[path.extname(bare).toLowerCase()];
    if (!type) return null;
    let at = bare;
    try {
      at = decodeURIComponent(bare);
    } catch {
      /* a lone % is part of the name */
    }
    return `data:${type};base64,${read(from, at, [...Object.keys(PICTURES), ...Object.keys(FONTS)]).toString("base64")}`;
  };
  const css = (from: string, sheet: string) =>
    sheet.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^"')\s]+))\s*\)/gi, (whole, a, b, c) => {
      const data = inside(from, a ?? b ?? c);
      // Bare: the rule may sit in a style="…" attribute, which a quote would end.
      return data ? `url(${data})` : whole;
    });
  return css(
    dir,
    html
      .replace(/<link\b[^>]*>/gi, (tag) => {
        const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
        const name = href?.[1] ?? href?.[2];
        if (!name || !/\brel\s*=\s*["']?stylesheet\b/i.test(tag) || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(name)) return tag;
        // Its own pictures are named from where the sheet is.
        return `<style>${css(path.dirname(path.resolve(dir, name)), text(dir, name, [".css"])).replace(/<\/style/gi, "<\\/style")}</style>`;
      })
      .replace(/<(?:img|source|image|input|video)\b[^>]*>/gi, (tag) =>
        tag.replace(/(\s(?:src|poster|href|xlink:href)\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi, (whole, name, a, b) => {
          const data = inside(dir, a ?? b);
          return data ? `${name}"${data}"` : whole;
        }),
      ),
  );
}
