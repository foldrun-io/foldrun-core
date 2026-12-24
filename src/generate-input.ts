// Read in the browser too (the dashboard): nothing here may need Node. Reading a source file is generate-source.ts.

export const GENERATE_TEMPLATES = ["default", "dark", "editorial", "bold"] as const;
/** The most one request may weigh, pictures included. */
export const GENERATE_INPUT_MAX = 4 * 1024 * 1024;
export const generateName = (name: unknown, format: string): name is string =>
  typeof name === "string" &&
  /^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,149}$/u.test(name) &&
  new TextEncoder().encode(name).length <= 200 &&
  name.endsWith("." + format);

export const GENERATE_HELP = [
  "Create one file. Input is exactly one of markdown, spec or files.",
  "markdown: txt, md, docx, pdf, png, pptx (a slide at each # or ## heading).",
  "spec: {rows: [[…]]} for csv and xlsx; {text} for txt, docx and pdf; any JSON for json; {svg} for svg and png; {html, width?, height?, artboard?} for a designed page as pdf or png (self-contained: no scripts, nothing from the internet).",
  "A deck as pptx, pdf (one page a slide) or png (every slide on one picture): {slides: [{layout?, title?, body?, notes?, …}], accent?: \"#RRGGBB\", footer?, dir?: rtl | ltr}. layout: title, section, content, columns, quote, numbers, table, chart, image, closing.",
  "files: [{name, base64}] for zip.",
  "template: default, dark, editorial or bold for a deck; default for docx and xlsx.",
].join("\n");
