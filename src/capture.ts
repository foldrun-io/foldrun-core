// A tool call's content, from a step's event to the file beside its run
// (FOL-54 step 4), masked twice: the step's own secrets by value (the
// runner's redact, from redactionsFor), then anything shaped like a
// credential or a private key — a key the agent read from a file or a page
// is not in the vault, and is still a key. Masked first, cut second, so a
// secret on the cap's edge is never kept half. Recording never fails the step.

import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { opsError } from "./ops-log.ts";
import { hasUrlPassword, redactText } from "./scan.ts";
import { writeCapturedCall, CAPTURE_CAP, type CapturedCall } from "./store.ts";
import { isFileValue, fileContent, isApiValue, apiConfigOf, isClientCertValue, clientCertOf } from "./secrets.ts";
import type { CallIo } from "./step-exec.ts";

/** How much past the cap a step sends, so masking sees a secret whole
 *  before the cut (a value longer than this is a file secret, which is also
 *  masked line by line). */
export const CAPTURE_SLACK = 4096;

/**
 * What the step's scrub replaces: every secret value it holds → its name,
 * longest first. An `@file` secret (a key, a certificate) by its content, not
 * its stored form; a multi-line value also line by line, because a file is
 * read back a line at a time (the Read tool numbers each); and every value
 * also as it appears inside JSON, where `"` `\` and newlines are escaped — a
 * tool's input is JSON. A declared value of 3 characters or more is masked
 * (FOL-709: a four-digit PIN is a secret; one or two characters is no secret
 * and would redact half the language); one under 8 characters is masked only where it
 * stands alone as a token (see `standsAlone`), so the same digits inside a
 * longer number, a date or a word are left as they were.
 */
export function redactionsFor(secrets: Record<string, string | undefined>): [string, string][] {
  const out = new Map<string, string>();
  const put = (v: string, name: string) => {
    if (v.trim().length >= MIN_SECRET && !out.has(v)) out.set(v, name);
  };
  // Every value also as a tool prints it encoded (Kousha's review, 14 Nov
  // 2026): hex, URL-encoded, and base64 — standard and URL-safe, at each of
  // the three byte alignments it can take inside a longer encoded text
  // (`base64 <<< "user:$TOKEN"`, a JWT segment, a Basic header the agent built).
  const add = (v: string, name: string) => {
    put(v, name);
    for (const e of encodedForms(v)) put(e, name);
  };
  for (const [name, raw] of Object.entries(secrets)) {
    // a blank value is no secret, and its JSON form (`\n`) would mask every line break
    if (typeof raw !== "string" || raw.trim().length < MIN_SECRET) continue;
    // An API connection's header values are each a secret in their own right
    // (a token, Basic credentials) — and a Basic header's password too.
    // An exported client certificate's passphrase and private key reach the
    // sandbox as files: each is masked, whole and line by line.
    if (isClientCertValue(raw)) {
      const c = clientCertOf(raw);
      for (const v of [c.passphrase, c.key]) {
        if (!v) continue;
        add(v, name);
        add(v.trim(), name);
        const escaped = JSON.stringify(v).slice(1, -1);
        if (escaped !== v) add(escaped, name);
        for (const line of v.split(/\r?\n/)) if (line.trim().length >= 16) add(line.trim(), name);
      }
    }
    if (isApiValue(raw)) {
      // Each as written and as JSON would escape it, like every value here.
      const both = (v: string) => {
        add(v, name);
        const escaped = JSON.stringify(v).slice(1, -1);
        if (escaped !== v) add(escaped, name);
      };
      for (const v of Object.values(apiConfigOf(raw).headers ?? {})) {
        both(v);
        const basic = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(v.trim());
        if (basic) {
          both(basic[1]!);
          const decoded = Buffer.from(basic[1]!, "base64").toString("utf8");
          if (decoded.includes(":")) both(decoded.slice(decoded.indexOf(":") + 1));
        }
      }
    }
    for (const v of isFileValue(raw) ? [raw, fileContent(raw)] : [raw]) {
      add(v, name);
      add(v.trim(), name);
      const escaped = JSON.stringify(v).slice(1, -1);
      if (escaped !== v) add(escaped, name);
      if (/\r?\n/.test(v.trim())) {
        for (const line of v.split(/\r?\n/)) {
          const l = line.trim();
          if (l.length >= 16) add(l, name);
        }
      }
    }
  }
  return [...out.entries()].sort((a, b) => b[0].length - a[0].length);
}

/** A value's encoded forms, each long enough to be its own and nothing else's
 *  (12 characters or more). Base64: the characters that come from the value's
 *  bytes alone at each alignment, so the form matches inside a longer
 *  encoding whatever came before or after the value. */
export function encodedForms(v: string): string[] {
  const bytes = Buffer.from(v, "utf8");
  const forms = new Set<string>([bytes.toString("hex"), bytes.toString("hex").toUpperCase()]);
  try {
    const pct = encodeURIComponent(v);
    forms.add(pct);
    // a form body writes a space as `+`, and some encoders write the escapes
    // in lower case (`%2f`); all four spellings are the same secret
    const plus = pct.replace(/%20/g, "+");
    forms.add(plus);
    const lower = (t: string) => t.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
    forms.add(lower(pct));
    forms.add(lower(plus));
  } catch {
    // a lone surrogate: no URL form
  }
  for (let pad = 0; pad < 3; pad++) {
    const b64 = Buffer.concat([Buffer.alloc(pad), bytes]).toString("base64").replace(/=+$/, "");
    // character i holds bits [6i, 6i + 6); the value's are [8·pad, 8·(pad + n))
    const first = Math.ceil((8 * pad) / 6);
    const last = Math.floor((8 * (pad + bytes.length)) / 6); // exclusive
    const part = b64.slice(first, last);
    forms.add(part);
    forms.add(part.replace(/\+/g, "-").replace(/\//g, "_"));
  }
  forms.delete(v);
  return [...forms].filter((f) => f.length >= 12);
}

/** The shortest piece of a secret that is masked when a cut left only that
 *  much of it at an edge of a text. The same floor as a whole secret (8):
 *  fewer characters than that is no key. */
const EDGE_MIN = 8;

/** The shortest declared value that is masked at all. */
export const MIN_SECRET = 3;

/** A value shorter than this is masked only where it stands alone. */
export const WHOLE_TOKEN_BELOW = 8;

const WORD = /[\p{L}\p{N}_]/u;
const DIGIT = /\p{Nd}/u;
const NUMBER_GLUE = ".,:/-+";

/** Does the match `text[at, end)` stand alone as a token? Not touching a
 *  letter, digit or `_` on either side, and — for a value of digits only — not
 *  a piece of a longer number: `1234` is not found in `1234.50`, `12,345`,
 *  `2026-1234` or `10:1234`, but is in `pin 1234.`, `PIN=1234`, `"1234"`. */
function standsAlone(text: string, at: number, end: number, numeric: boolean): boolean {
  const before = text[at - 1];
  const after = text[end];
  if ((before && WORD.test(before)) || (after && WORD.test(after))) return false;
  if (numeric) {
    if (after && NUMBER_GLUE.includes(after) && DIGIT.test(text[end + 1] ?? "")) return false;
    if (before && NUMBER_GLUE.includes(before) && DIGIT.test(text[at - 2] ?? "")) return false;
  }
  return true;
}

/** Every value → its marker, in one pass over the original text, longest
 *  first, spans never overlapping: a short value cannot match inside a longer
 *  secret already claimed, nor inside a marker an earlier replacement wrote. */
function replaceValues(redactions: [string, string][], text: string): string {
  const spans: { start: number; end: number; name: string }[] = [];
  const taken = new Uint8Array(text.length);
  for (const [value, name] of redactions) {
    if (!value) continue;
    const short = value.length < WHOLE_TOKEN_BELOW;
    const numeric = short && /^\p{Nd}+$/u.test(value);
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
      const end = at + value.length;
      if (taken[at] || taken[end - 1]) continue;
      if (short && !standsAlone(text, at, end, numeric)) continue;
      taken.fill(1, at, end);
      spans.push({ start: at, end, name });
      at = end - 1;
    }
  }
  if (!spans.length) return text;
  spans.sort((x, y) => x.start - y.start);
  let out = "";
  let from = 0;
  for (const sp of spans) {
    out += `${text.slice(from, sp.start)}[redacted:${sp.name}]`;
    from = sp.end;
  }
  return out + text.slice(from);
}

/**
 * Every secret value in `text` → `[redacted:NAME]` (the runner's scrub), and
 * also the piece of one a cut left at an end of the text. A sandbox cuts what
 * it sends (a tool's output, a reply, an error line, the stderr tail) before
 * the host sees it, so a secret on the cut arrives as a prefix at the end
 * (or a suffix at the start), which no whole-value match recognises — and
 * masking first and cutting second cannot help what was cut before it got
 * here. An end that is the start of a value (8+ characters, `EDGE_MIN`) is
 * masked as that value, plain or in any of the encoded forms in the list.
 */
export function scrubWith(redactions: [string, string][], text: string): string {
  let out = replaceValues(redactions, text);
  if (out.length < EDGE_MIN) return out;
  for (const [value, name] of redactions) {
    if (value.length <= EDGE_MIN) continue;
    const mark = `[redacted:${name}]`;
    // the end of the text begins the value: look only where a piece shorter
    // than the whole value can fit
    const tail = out.slice(-(value.length - 1));
    const head8 = value.slice(0, EDGE_MIN);
    for (let at = tail.indexOf(head8); at >= 0; at = tail.indexOf(head8, at + 1)) {
      if (value.startsWith(tail.slice(at))) {
        out = out.slice(0, out.length - (tail.length - at)) + mark;
        break;
      }
    }
    // the start of the text ends the value
    const lead = out.slice(0, value.length - 1);
    const first8 = lead.slice(0, EDGE_MIN);
    if (first8.length === EDGE_MIN) {
      for (let j = value.indexOf(first8, 1); j >= 0 && value.length - j >= EDGE_MIN; j = value.indexOf(first8, j + 1)) {
        if (out.startsWith(value.slice(j))) {
          out = mark + out.slice(value.length - j);
          break;
        }
      }
    }
  }
  return out;
}

// A private key's whole block — scan.ts names a key header and leaves the
// body, which is right for a finding and wrong for a stored output.
// Unterminated too: a key cut short, or printed without its END line, is
// masked to the end of the text.
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$(?![\s\S]))/g;

/** What no vault value covers: a credential-shaped string (a GitHub, Anthropic
 *  or AWS key, a JWT, `token=…`, a bearer) and a private key's whole block.
 *  Applied after the step's own value masks, to every piece of stored text that
 *  came out of a sandbox or a model — a tool's output, a prompt, stderr — so a
 *  key a tool read off disk is not kept just because it was never a secret
 *  of ours. Ordinary text (ids, URLs, paths, hashes) is left as it was. */
export function maskPatterns(text: string): string {
  return redactText(text).replace(CREDENTIAL_HEADER, maskHeaderValue).replace(PRIVATE_KEY, "[redacted:private key]");
}

// A credential header's value, at any length (FOL-709): `Authorization`,
// `X-Api-Key`, `Cookie` and the like carry a secret whatever it looks like, so
// a short one the shape rules above cannot know is masked by the header's
// name. Plain (`-H 'X-Api-Key: 1234'`), as a JSON field, or in a tool's
// JSON-escaped input. The value ends at a quote, a backslash or the line.
const CREDENTIAL_HEADER =
  /(?<![\p{L}\p{N}-])((?:proxy-)?authorization|x-api-key|api-key|x-auth-token|x-access-token|x-amz-security-token|set-cookie|cookie)(["']?[ \t]*[:=][ \t]*["']?)([^\r\n"'\\]+)/giu;

function maskHeaderValue(whole: string, name: string, sep: string, value: string): string {
  // the agent's own `${NAME}` placeholder, or a value already masked, is no secret
  if (/^\s*(?:(?:Bearer|Basic|Token)\s+)?(?:\$\{[A-Za-z_][A-Za-z0-9_]*\}|\[redacted:[^\]]*\])\s*$/i.test(value)) return whole;
  const trail = /\s*$/.exec(value)![0];
  return `${name}${sep}[redacted:header]${trail}`;
}

/** Masked, then cut to the cap. */
export function maskCall(text: string, redactSecrets: (text: string) => string): { text: string; cut: boolean } {
  const masked = maskPatterns(redactSecrets(text));
  return masked.length > CAPTURE_CAP ? { text: masked.slice(0, CAPTURE_CAP), cut: true } : { text: masked, cut: false };
}

export function recordCallIo(
  workspaceRoot: string,
  runId: string,
  callId: string,
  tool: string,
  io: CallIo,
  /** The step's own scrub: its resolved secret values → `[redacted:NAME]`. */
  redactSecrets: (text: string) => string,
  /** Where the part goes instead of the file beside the run (captured-calls.ts). */
  sink?: (part: CapturedCall) => boolean,
): boolean {
  try {
    const input = io.input === undefined ? null : maskCall(io.input, redactSecrets);
    const output = io.output === undefined ? null : maskCall(io.output, redactSecrets);
    const part: CapturedCall = {
      id: callId,
      tool,
      // Which part was cut, each on its own: in the sandbox (the whole was
      // longer than what was sent) or here, after masking.
      ...(input ? { input: input.text, ...(io.inputChars !== undefined ? { inputChars: io.inputChars } : {}), ...(input.cut || (io.inputChars ?? 0) > io.input!.length ? { inputCut: true } : {}) } : {}),
      ...(output ? { output: output.text, ...(io.outputChars !== undefined ? { outputChars: io.outputChars } : {}), ...(output.cut || (io.outputChars ?? 0) > io.output!.length ? { outputCut: true } : {}) } : {}),
      ...(io.truncated || input?.cut || output?.cut ? { truncated: true } : {}),
    };
    if (sink) return sink(part);
    writeCapturedCall(workspaceRoot, runId, part);
    return true;
  } catch (err) {
    opsError("capture.write_failed", err, { tool, runId });
    return false;
  }
}

/** The shortest value searched for in a BINARY file: a shorter one would be
 *  met by chance in any picture. In a text file every value counts, a short
 *  one only where it stands alone as a token (the journal's rule). */
const FILE_SECRET_MIN = 8;
const FILE_CHUNK = 1024 * 1024;
/** Overlap between pieces for the shape rules: a key, or a private key's first
 *  line, is far shorter than this. */
const SHAPE_OVERLAP = 4096;

/** Bytes read a piece at a time: a buffer, or a file too large to hold. */
interface ByteSource {
  length: number;
  read: (at: number, length: number) => Buffer | Promise<Buffer>;
}

/**
 * Why these bytes must not be published (FOL-782), or null: they hold one of
 * the run's secret values (as written or encoded, the same list the journal
 * is scrubbed with), or, as text, a credential shape the scanner knows or a
 * private key block. The answer names the secret, never its value. The caller
 * hands the very bytes it will publish, so what is checked is what is served.
 * Read in pieces, yielding between them, so a large file does not hold up
 * the rest of the process.
 */
export async function secretInBytes(bytes: Buffer, redactions: [string, string][]): Promise<string | null> {
  return secretIn({ length: bytes.length, read: (at, n) => bytes.subarray(at, at + n) }, redactions);
}

/** The same check of a file, never whole in memory. The caller's own copy: one
 *  nobody writes meanwhile. */
export async function secretInFile(file: string, redactions: [string, string][]): Promise<string | null> {
  const handle = await fs.promises.open(file, "r");
  try {
    return await secretIn({
      length: (await handle.stat()).size,
      read: async (at, n) => {
        const buf = Buffer.allocUnsafe(n);
        let got = 0;
        while (got < n) {
          const { bytesRead } = await handle.read(buf, got, n - got, at + got);
          if (!bytesRead) break;
          got += bytesRead;
        }
        return buf.subarray(0, got);
      },
    }, redactions);
  } finally {
    await handle.close();
  }
}

async function secretIn(source: ByteSource, redactions: [string, string][]): Promise<string | null> {
  const yieldNow = () => new Promise<void>((ok) => setImmediate(ok));
  // Long values as bytes, everywhere (binary included), a piece at a time
  // with an overlap of the longest value, yielding between pieces.
  const long = redactions.filter(([v]) => v.length >= FILE_SECRET_MIN).map(([v, name]) => [Buffer.from(v), name] as const);
  const longest = long.reduce((m, [b]) => Math.max(m, b.length), 0);
  let nul = false;
  for (let at = 0; at < source.length; at += FILE_CHUNK) {
    const from = Math.max(0, at - longest);
    const piece = await source.read(from, Math.min(source.length, at + FILE_CHUNK) - from);
    for (const [b, name] of long) if (piece.indexOf(b) >= 0) return `it holds the secret ${name}`;
    nul ||= piece.includes(0);
    await yieldNow();
  }
  // Text: UTF-8 with no NUL byte, or UTF-16 with its byte-order mark.
  const bom = await source.read(0, Math.min(2, source.length));
  const le = bom.length === 2 && bom[0] === 0xff && bom[1] === 0xfe;
  const be = bom.length === 2 && bom[0] === 0xfe && bom[1] === 0xff;
  if (nul && !le && !be) return null;
  // UTF-16 text holds a value as two bytes a letter: look in the decoded text.
  const wide = le || be ? redactions.filter(([v]) => v.length >= FILE_SECRET_MIN) : [];
  const short = redactions.filter(([v]) => v && v.length < FILE_SECRET_MIN);
  // Each piece is seen with the end of the one before it, long enough for any
  // value, any key shape and the neighbours a short value is judged by.
  const overlap = wide.reduce((m, [v]) => Math.max(m, v.length + 2), SHAPE_OVERLAP);
  // The first value in the list wins, wherever in the text it is, and a value
  // before a mere shape: a mark names the secret, and is lifted by that name.
  let wideAt = wide.length;
  let shortAt = short.length;
  let shape = false;
  const look = (t: string, first: boolean, last: boolean) => {
    for (let i = 0; i < wideAt; i++) if (t.includes(wide[i][0])) wideAt = i;
    for (let i = 0; i < shortAt; i++) {
      const [v] = short[i];
      const numeric = v.length < WHOLE_TOKEN_BELOW && /^\p{Nd}+$/u.test(v);
      for (let at = t.indexOf(v); at >= 0; at = t.indexOf(v, at + 1)) {
        // Two letters each side decide; at an edge the other piece has them.
        if ((!first && at < 2) || (!last && at + v.length + 2 > t.length)) continue;
        if (standsAlone(t, at, at + v.length, numeric)) { shortAt = i; break; }
      }
    }
    // Key shapes the scanner knows, a password inside a URL and a private
    // key's first line; not the header-name rule, which would hold back an
    // article that shows an `Authorization:` line.
    shape ||= redactText(t) !== t || hasUrlPassword(t) || /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(t);
  };
  const start = le || be ? 2 : 0;
  const end = be ? source.length - (source.length % 2) : source.length;
  const decoder = new StringDecoder(le || be ? "utf16le" : "utf8");
  let carry = "";
  for (let at = start; at < end; at += FILE_CHUNK) {
    let piece = await source.read(at, Math.min(end - at, FILE_CHUNK));
    if (be) piece = Buffer.from(piece).swap16();
    const last = at + FILE_CHUNK >= end;
    const t = carry + decoder.write(piece) + (last ? decoder.end() : "");
    look(t, at === start, last);
    if (wide.length ? wideAt === 0 : short.length > 0 && shortAt === 0) break; // nothing can come before it
    carry = t.slice(-overlap);
    await yieldNow();
  }
  if (wideAt < wide.length) return `it holds the secret ${wide[wideAt][1]}`;
  if (shortAt < short.length) return `it holds the secret ${short[shortAt][1]}`;
  return shape ? "it holds what looks like a credential or a private key" : null;
}
