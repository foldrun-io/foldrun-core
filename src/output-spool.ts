// A command's whole output, kept where the model can read it back
// (koder-context-plan.md, Part 2).
//
// Bash used to keep the first 60% and the last 40% of a long output and drop
// the middle for good: a failing test in the middle of 4,000 lines of output
// was lost, and the model ran the command again. Now, past the inline limit,
// everything the command printed is written to files the model can Read or
// Grep, and the result says what was left out, in numbers, and where it is.
//
// The rules (the plan's, checked by Codex against the code):
// - Nothing is lost: what cannot be kept (no folder, a write that fails)
//   falls back to the old head and tail, never to less.
// - Short output does not change, and never touches the disk (it can hold
//   secrets): a file is opened only once the output passes the limit.
// - Files are 0600, never over a file or link already there, in a 0700
//   folder whose real path stays inside the host's root (a command may put a
//   link where the folder goes), and in pieces under 2 MiB, because Grep
//   skips a larger file.
// - Memory stays bounded whatever is printed: samples are clipped as they
//   are taken, and a line that never ends is written as it grows.
// - Line numbers are the output's own: a line is counted at its newline.
// - The parts that matter come first: the exit, the error lines with their
//   line numbers (plain patterns, never a model call), the start, the end.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/** Where a host keeps long outputs: an absolute folder, how the model is told
 *  a file's path, and the folder whose real path it must stay inside
 *  (default: the folder itself). */
export interface KeepOutput {
  dir: string;
  name: (file: string) => string;
  root?: string;
  /** The root's real path, taken by the host before any command ran: a root moved since (a link put in its
   *  place) is refused. Without it, the real path is taken at the first spill. */
  rootReal?: string;
  /** The folder's identity when the host made it: a folder put in its place later is refused. */
  dirId?: { dev: bigint; ino: bigint };
  /** Bytes kept by every spool of the step together, against SPOOL_STEP_MAX_BYTES; shared by the host. */
  used?: { bytes: number };
}

/** Past this many characters the output is kept in files and summarised. */
export const SPOOL_INLINE_CHARS = 30_000;
/** One kept file at most, in bytes: under Grep's 2 MiB. */
export const SPOOL_PIECE_BYTES = 2 * 1024 * 1024 - 64 * 1024;
/** All the kept files of one command at most, in bytes; past it the rest is counted, not kept. */
export const SPOOL_MAX_BYTES = 50 * 1024 * 1024;
/** All the kept files of one step at most, in bytes. Files live as their folder does (core removes nothing: the CLI's
 *  folder is a private temp folder removed at exit; a runner that keeps an agent's folder keeps them with it). */
export const SPOOL_STEP_MAX_BYTES = 200 * 1024 * 1024;
/** What the summary shows. */
export const SUMMARY_HEAD_LINES = 60;
export const SUMMARY_TAIL_LINES = 80;
export const SUMMARY_ERROR_LINES = 40;
/** The summary's size at most, in characters (under Bash's result cap, so nothing in it is cut). */
export const SUMMARY_CAP_CHARS = 28_000;
/** A line in the summary is shown up to this many characters (and only that much of it is held). */
export const SUMMARY_LINE_CHARS = 400;
/** The longest line Read shows whole (engine-tools READ_LINE_CHARS): past it the files cannot be read back in full. */
export const READ_BACK_LINE_CHARS = 2000;
/** A line still being printed is written out once it holds this many bytes. */
export const OPEN_LINE_BYTES = 256 * 1024;
const FLUSH_BYTES = 64 * 1024;

/** A line worth showing first: a failure, an error, a stack's start. Plain words, never a model call. These are
 *  looked for anywhere in a line; ERROR_START holds the ones that need its start. */
const ERROR_INNER =
  /(\berror\b|\bERROR\b|\bError\b|\bfailed\b|\bFAILED\b|\bFAIL\b|\bfailure\b|✖|✗|\bTraceback\b|\bpanic:|\bAssertionError\b|\bException\b|\bfatal:|npm ERR!|error\[E\d+\]|error TS\d+)/;

const ERROR_INNER_ALL = new RegExp(ERROR_INNER.source, "g");
/** How much of an open line's end is kept to find a marker split across chunks (the longest marker fits). */
const TAIL_KEEP = 32;
/** The patterns that need a line's start. */
const ERROR_START = /^\s*not ok\b|^\s*--- FAIL/;

export interface KeptPiece {
  /** The path as the model is told it. */
  name: string;
  fromLine: number;
  toLine: number;
}

const clip = (l: string) => (l.length > SUMMARY_LINE_CHARS ? `${l.slice(0, SUMMARY_LINE_CHARS)} [… line cut]` : l);
const within = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

/** The longest start of `s` that is at most `bytes` in UTF-8, never splitting a surrogate pair. */
export function prefixOfBytes(s: string, bytes: number): string {
  if (bytes <= 0) return "";
  if (Buffer.byteLength(s) <= bytes) return s;
  let lo = 0;
  let hi = Math.min(s.length, bytes);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(s.slice(0, mid)) <= bytes) lo = mid;
    else hi = mid - 1;
  }
  const c = s.charCodeAt(lo - 1);
  if (lo > 0 && c >= 0xd800 && c <= 0xdbff) lo--;
  return s.slice(0, lo);
}

export class Spool {
  private readonly keep: KeepOutput | null;
  private readonly label: string;
  private readonly inline: number;
  private chars = 0;
  /** The open line: its part not yet written, the first characters of all of it, and whether a part is written. */
  private cur = "";
  private curSample = "";
  private curWritten = false;
  /** The open line's length so far, its last characters (a marker split across chunks), and whether it holds a marker. */
  private curLen = 0;
  /** The bytes of `cur` (counted as it grows, never by rescanning it). */
  private curBytes = 0;
  private curTail = "";
  private curErr = false;
  /** Text not yet in a file while the output is short (whole lines, and maybe the start of the open one). */
  private pending: string[] = [];
  private lineNo = 0;
  private readonly head: string[] = [];
  private readonly tail: string[] = [];
  private readonly errorsFirst: Array<[number, string]> = [];
  private readonly errorsLast: Array<[number, string]> = [];
  private errorCount = 0;
  /** A line too long for Read, or a NUL byte (Read and Grep skip such a file): the files are kept, but cannot be paged. */
  private unpageable = false;
  /** Bytes that were not UTF-8 (the caller's decoder made them U+FFFD). */
  private replaced = false;
  /** The line the per-command limit cut in the middle, if it did. */
  private cutLine = 0;
  // Files.
  private failed = false;
  private realDir = "";
  private stem = "";
  private fd: number | null = null;
  private pieceBytes = 0;
  private totalBytes = 0;
  private readonly pieces: Array<{ file: string; fromLine: number; toLine: number }> = [];
  private full = false;
  private lostBytes = 0;
  private buffer: string[] = [];
  private bufferBytes = 0;

  constructor(keep: KeepOutput | null | undefined, label: string, inline = SPOOL_INLINE_CHARS) {
    this.keep = keep ?? null;
    // One counter for the step, on the host's shared object: a caller that gave none gets one here, shared by every
    // spool made from the same object.
    if (this.keep && !this.keep.used) this.keep.used = { bytes: 0 };
    this.label = label.replace(/[^A-Za-z0-9_.-]+/g, "_").slice(0, 40) || "output";
    this.inline = inline;
  }

  /** How many characters were printed in all. */
  get length(): number {
    return this.chars;
  }

  /** Whether files are open for this output (written to as it comes). */
  private get spilled(): boolean {
    return this.pieces.length > 0 && !this.failed;
  }

  /** Whether the output is in files the model can read. */
  get kept(): boolean {
    // A piece with nothing in it (no character fitted the room left) is not kept output.
    return this.pieces.length > 0 && !this.failed && this.totalBytes + this.bufferBytes > 0;
  }

  /** Whether Read and Grep can page through the files: no line longer than Read shows, no NUL byte. */
  get pageable(): boolean {
    return !this.unpageable;
  }

  /** Whether the files stop short of the output (the per-command limit was reached). */
  get truncated(): boolean {
    return this.full;
  }

  /** Text as printed. The caller decodes each stream with its own decoder, so a character split across chunks stays whole. */
  write(s: string): void {
    if (!s) return;
    this.chars += s.length;
    // Nothing more can be kept (a write failed, or the limit is reached): only counted, no work per line.
    if (this.failed || this.full) {
      if (this.full) this.lostBytes += Buffer.byteLength(s);
      return;
    }
    if (!this.unpageable && s.includes("\0")) this.unpageable = true;
    if (!this.replaced && s.includes("\uFFFD")) this.replaced = true;
    let rest = s;
    for (let nl = rest.indexOf("\n"); nl !== -1; nl = rest.indexOf("\n")) {
      this.endLine(rest.slice(0, nl), true);
      rest = rest.slice(nl + 1);
    }
    if (rest) this.grow(rest);
    if (!this.pieces.length && !this.failed && this.keep && this.chars > this.inline) this.spill();
  }

  /** The kept files, in order, with the lines each holds. */
  files(): KeptPiece[] {
    if (!this.kept || !this.keep) return [];
    return this.pieces.map((p) => ({ name: this.keep!.name(p.file), fromLine: p.fromLine, toLine: Math.max(p.fromLine, p.toLine) }));
  }

  /** Whether a line has begun and not ended yet (in memory, or partly written). */
  get openLine(): boolean {
    return this.cur.length > 0 || this.curWritten;
  }

  /** Whether `seen` (the open line's kept end, then new text) holds a marker. A match touching the end waits for more
   *  unless the line has ended; one at the very start of a cut tail waits too: the character before it is gone. */
  private marked(seen: string, ended: boolean): boolean {
    const cut = this.curTail.length > TAIL_KEEP;
    for (const m of seen.matchAll(ERROR_INNER_ALL)) {
      if (cut && m.index === 0) continue;
      if (ended || m.index + m[0].length < seen.length) return true;
    }
    return false;
  }

  /** Whether an opened file is piece `i` as written (identity, one name, its size). */
  isPiece(i: number, st: { dev: bigint | number; ino: bigint | number; nlink: bigint | number; size: bigint | number }): boolean {
    const id = this.ids[i];
    return !!id && BigInt(st.dev) === id.dev && BigInt(st.ino) === id.ino && Number(st.nlink) === 1 && Number(st.size) === id.size;
  }

  /** The kept files' real paths (for a host's own read policy). */
  realFiles(): string[] {
    if (!this.kept) return [];
    return this.pieces.map((p) => path.join(this.realDir, path.basename(p.file)));
  }

  /** Write every ended line so far, so a Read now sees it (a job still running). The open line waits for its end
   *  (the caller shows it inline): written now, a piece could end inside it and split a line Read and Grep expect
   *  whole. One too long for Read anyway is written as it grows. */
  sync(): void {
    if (this.spilled && this.cur && this.curLen > READ_BACK_LINE_CHARS) this.writeOpen();
    this.flush();
  }

  /** Whether every kept file is still the one written, whole (a command may have removed, replaced or cut it).
   *  Call after sync() or close(): bytes still buffered are not on disk yet. */
  intact(): boolean {
    if (!this.kept) return false;
    try {
      return this.pieces.every((p, i) => {
        // The path the model is told must still lead to the file written.
        if (fs.realpathSync(path.dirname(p.file)) !== this.realDir) return false;
        const st = fs.lstatSync(path.join(this.realDir, path.basename(p.file)), { bigint: true });
        return st.isFile() && st.nlink === BigInt(1) && st.ino === this.ids[i].ino && st.dev === this.ids[i].dev && Number(st.size) === this.ids[i].size && st.mtimeNs === this.ids[i].mtimeNs;
      });
    } catch {
      return false;
    }
  }

  /** Finish: the last line, the last buffered bytes. Call once the command has ended. */
  close(): void {
    if (this.cur || this.curWritten) this.endLine("", false);
    // Long by its count but never spilled (it ended within one write): kept now.
    if (!this.pieces.length && !this.failed && this.keep && this.chars > this.inline) this.spill();
    this.flush();
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        /* closed */
      }
      this.fd = null;
    }
  }

  /**
   * The result the model gets, once closed: null when the output was short or
   * could not be kept (the caller shows it as before). Otherwise the summary,
   * with `status` (the exit, said by the caller) first.
   */
  summary(status = "", cap = SUMMARY_CAP_CHARS): string | null {
    if (!this.kept || !this.pageable || this.chars <= this.inline) return null;
    const lines = this.lineNo;
    // Whole rows within the cap, chosen before anything is joined: the pointer and the line ranges are never cut.
    const fit = (rows: string[], room: number, fromEnd = false) => {
      const order = fromEnd ? [...rows].reverse() : rows;
      const got: string[] = [];
      let size = 0;
      for (const r of order) {
        if (size + r.length + 1 > room) break;
        got.push(r);
        size += r.length + 1;
      }
      return { rows: fromEnd ? got.reverse() : got, size };
    };
    const out: string[] = [];
    if (status) out.push(status);
    // Where the whole of it is, first.
    out.push(`[${this.where()}. Read it with offset/limit or Grep it; line numbers below are the output's own.]`, "");
    let room = cap - out.join("\n").length - 400;
    const errorRows = [...this.errorsFirst, ...this.errorsLast].map(([n, l]) => `  ${n}: ${l}`);
    const errors = fit(errorRows, Math.floor(room * 0.35));
    if (errors.rows.length) {
      out.push(`Lines that look like errors or failures (${this.errorCount}${this.errorCount > errors.rows.length ? `, ${errors.rows.length} shown` : ""}):`, ...errors.rows, "");
      room -= errors.size + 80;
    }
    const head = fit(this.head, Math.floor(room * 0.4));
    const shownHead = head.rows.length;
    // The tail holds the last lines; only those after the head rows shown.
    const tailAll = this.tail.slice(this.tail.length - Math.max(0, Math.min(this.tail.length, lines - shownHead)));
    const tail = fit(tailAll, room - head.size, true).rows;
    const tailFrom = lines - tail.length + 1;
    out.push(`First ${shownHead} lines:`, ...head.rows);
    const gapFrom = shownHead + 1;
    const gapTo = tailFrom - 1;
    if (gapTo >= gapFrom) out.push(`\n[lines ${gapFrom}–${gapTo} not shown (${gapTo - gapFrom + 1} lines)]\n`);
    if (tail.length) out.push(`Last ${tail.length} lines (from line ${tailFrom}):`, ...tail);
    return out.join("\n");
  }

  /** Where the output is: all of it, or the part kept before the per-command limit. "" when nothing is kept. */
  where(): string {
    const files = this.files();
    if (!files.length) return "";
    // One file: its path. Several: their folder once, then each name, so a long folder cannot crowd the list out.
    const dir = path.posix.dirname(files[0].name.split(path.sep).join("/"));
    const one = files.length === 1 || files.some((f) => path.posix.dirname(f.name.split(path.sep).join("/")) !== dir);
    const list = one
      ? files.map((f) => `\`${f.name}\` (lines ${f.fromLine}–${f.toLine})`).join(", ")
      : `the folder \`${dir}/\`: ${files.map((f) => `\`${path.posix.basename(f.name.split(path.sep).join("/"))}\` (lines ${f.fromLine}–${f.toLine})`).join(", ")}`;
    const last = files.at(-1)!.toLine;
    // A line begun and not ended: partly in the files, or still only in memory (written once it ends).
    const open = this.cur.length > 0 ? " (its last line, not ended yet, is not in the files yet)" : this.curWritten ? " (the last line has not ended yet)" : "";
    const lines = this.lineNo + (this.curWritten && !this.cur.length ? 1 : 0);
    const said = this.full
      ? `The output up to the keep limit (${Math.round(SPOOL_MAX_BYTES / 1024 / 1024)} MB a command, ${Math.round(SPOOL_STEP_MAX_BYTES / 1024 / 1024)} MB for the agent's whole run) — the first ${last} lines${this.cutLine === last ? `, line ${last} only in part` : ""} — is in ${list}; the ${this.lostBytes} bytes after that were not kept`
      : `The whole output — ${lines} lines, ${this.chars} characters${open} — is in ${list}`;
    return this.replaced ? `${said} (a � in it may stand for bytes that were not UTF-8)` : said;
  }


  // ---- lines ----

  /** More of the open line. Written out once it is large, so only its first characters stay in memory. */
  private grow(s: string): void {
    if (this.curSample.length <= SUMMARY_LINE_CHARS) this.curSample = (this.curSample + s).slice(0, SUMMARY_LINE_CHARS + 1);
    this.cur += s;
    this.curLen += s.length;
    this.curBytes += Buffer.byteLength(s);
    if (this.curLen > READ_BACK_LINE_CHARS) this.unpageable = true;
    // A match that reaches the chunk's end waits for more (`error` then `less`): a chunk's end is not a word's end.
    if (!this.curErr && this.marked(this.curTail + s, false)) this.curErr = true;
    this.curTail = (this.curTail + s).slice(-(TAIL_KEEP + 1));
    if (this.curBytes <= OPEN_LINE_BYTES) return;
    this.curBytes = 0;
    if (this.spilled) this.writeOpen();
    else if (this.keep && !this.failed && !this.pieces.length) {
      // Not in a file yet: its start waits with the rest for the first file (which comes at once: it is long).
      this.pending.push(this.cur);
      this.cur = "";
      this.curWritten = true;
    } else {
      // Nowhere to keep it (the caller keeps its own window): only the start is held.
      this.cur = "";
      this.curWritten = true;
    }
  }

  private writeOpen(): void {
    this.put(this.cur, this.lineNo + 1);
    this.cur = "";
    this.curBytes = 0;
    this.curWritten = true;
  }

  /** A line ended (at a newline, or the last one at close): counted, sampled, written. */
  private endLine(rest: string, newline: boolean): void {
    this.lineNo++;
    const n = this.lineNo;
    const whole = this.curSample.length <= SUMMARY_LINE_CHARS ? this.curSample + rest : this.curSample;
    const text = clip(whole.endsWith("\r") ? whole.slice(0, -1) : whole);
    const raw = this.cur + rest + (newline ? "\n" : "");
    if (this.curLen + rest.length - (whole.endsWith("\r") ? 1 : 0) > READ_BACK_LINE_CHARS) this.unpageable = true;
    // Markers are looked for in the whole line as it came, not only in the part the summary shows.
    // The start-of-line patterns on the line's start; the rest on the text as it came, never on the clipped preview
    // (its added " [… line cut]" would make a word end where the line had none).
    const isError = this.curErr || ERROR_START.test(whole) || this.marked(this.curTail + rest, true);
    this.curLen = 0;
    this.curTail = "";
    this.curErr = false;
    const wasWritten = this.curWritten;
    this.cur = "";
    this.curBytes = 0;
    this.curSample = "";
    this.curWritten = false;
    // The tail rolls over every line; the summary drops what it shares with the head once it knows how many head rows fit.
    if (this.head.length < SUMMARY_HEAD_LINES) this.head.push(text);
    this.tail.push(text);
    if (this.tail.length > SUMMARY_TAIL_LINES) this.tail.shift();
    if (isError) {
      this.errorCount++;
      const firstMax = Math.floor(SUMMARY_ERROR_LINES / 4);
      if (this.errorsFirst.length < firstMax) this.errorsFirst.push([n, text]);
      else {
        this.errorsLast.push([n, text]);
        if (this.errorsLast.length > SUMMARY_ERROR_LINES - firstMax) this.errorsLast.shift();
      }
    }
    if (this.pieces.length) {
      if (!this.failed) this.put(raw, n);
    } else if (this.keep && !this.failed) {
      if (wasWritten && this.pending.length) this.pending[this.pending.length - 1] += raw;
      else this.pending.push(raw);
    }
  }

  // ---- files ----

  private spill(): void {
    if (!this.keep) return;
    try {
      // The root exists before any command runs (the host makes it): a folder made now could follow a link a command put
      // in its way. Below it, the part that exists must be exactly where it should be before the rest is made.
      // Inside its root by name before anything is made: a folder outside it is never touched.
      const lex = path.relative(path.resolve(this.keep.root ?? this.keep.dir), path.resolve(this.keep.dir));
      if (lex === ".." || lex.startsWith(`..${path.sep}`) || path.isAbsolute(lex)) throw new Error("outside its root");
      const root = fs.realpathSync(this.keep.root ?? this.keep.dir);
      if (this.keep.rootReal !== undefined && root !== this.keep.rootReal) throw new Error("the root has moved");
      this.rootReal = root;
      // The step's room is spent: no empty file and a summary pointing at it; the old head and tail instead.
      if (this.keep.used && SPOOL_STEP_MAX_BYTES - this.keep.used.bytes < 4) throw new Error("the agent's room is spent");
      const near = nearestExisting(this.keep.dir);
      if (fs.realpathSync(/*turbopackIgnore: true*/ near) !== this.expected(near)) throw new Error("not where it should be");
      fs.mkdirSync(this.keep.dir, { recursive: true, mode: 0o700 });
      this.realDir = this.checkedDir(root);
      this.stem = `${this.label}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
      this.open(1, 1);
    } catch {
      this.failed = true;
      this.pending = [];
      return;
    }
    // What was printed before the limit was passed goes first, numbered from line 1.
    const before = this.pending;
    this.pending = [];
    let n = 1;
    for (const chunk of before) {
      this.put(chunk, n);
      if (chunk.endsWith("\n")) n++;
    }
  }

  private rootReal = "";
  /** Each piece's identity and the bytes written to it, to tell a file removed, replaced or cut since. */
  private readonly ids: Array<{ dev: bigint; ino: bigint; size: number; mtimeNs: bigint }> = [];

  /** Whether the folder at its path is still the one the host made (when the host said which). */
  private sameDir(): boolean {
    const id = this.keep?.dirId;
    if (!id) return true;
    const st = fs.lstatSync(this.realDir, { bigint: true });
    return st.isDirectory() && st.dev === id.dev && st.ino === id.ino;
  }

  /** Where `p` (the folder or one of its parents) must really be: the root's real path, then the same names. */
  private expected(p: string): string {
    const rel = path.relative(path.resolve(this.keep!.root ?? this.keep!.dir), path.resolve(p));
    return rel ? path.join(this.rootReal, rel) : this.rootReal;
  }

  /** The folder's real path; refused when it is a link, not a folder, has left the root, or has moved since the first file. */
  private checkedDir(root: string): string {
    const dir = this.keep!.dir;
    const st = fs.lstatSync(dir, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("not a plain folder");
    if (this.keep!.dirId && (st.dev !== this.keep!.dirId.dev || st.ino !== this.keep!.dirId.ino)) throw new Error("replaced");
    const real = fs.realpathSync(dir);
    // Exactly the folder asked for, not somewhere else under the root (a `.cache` linked to `outputs/` would put
    // private logs where they are copied back).
    if (!within(real, root) || real !== this.expected(dir)) throw new Error("not where it should be");
    if (this.realDir && real !== this.realDir) throw new Error("moved");
    return real;
  }

  private open(n: number, fromLine: number): void {
    this.checkedDir(this.rootReal);
    const base = `${this.stem}.${n}.txt`;
    // Never over a file, or through a link, already there.
    const at = path.join(this.realDir, base);
    const fd = fs.openSync(at, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    // A parent renamed between the check and the open would put the file elsewhere: before a byte is written, the
    // file opened must be the one at the checked place, and that place still inside the root (Node has no openat).
    try {
      const mine = fs.fstatSync(fd, { bigint: true });
      const there = fs.lstatSync(at, { bigint: true });
      if (mine.ino !== there.ino || mine.dev !== there.dev || fs.realpathSync(path.dirname(at)) !== this.realDir || !this.sameDir()) throw new Error("moved");
    } catch (e) {
      fs.closeSync(fd);
      throw e;
    }
    this.fd = fd;
    const id = fs.fstatSync(fd, { bigint: true });
    this.ids.push({ dev: id.dev, ino: id.ino, size: 0, mtimeNs: id.mtimeNs });
    this.pieces.push({ file: path.join(this.keep!.dir, base), fromLine, toLine: fromLine - 1 });
    this.pieceBytes = 0;
  }

  /** Text of line `n` (all of it, or a part) into the files: pieces bounded in bytes, a new piece at a line's start when it can be. */
  private put(s: string, n: number): void {
    let text = s;
    while (text && !this.failed) {
      if (this.full) {
        this.lostBytes += Buffer.byteLength(text);
        return;
      }
      const used = this.pieceBytes + this.bufferBytes;
      // The step's counter already holds what every spool has buffered (add), so two spools never take the same room.
      const budget = Math.min(SPOOL_MAX_BYTES - this.totalBytes - this.bufferBytes, SPOOL_STEP_MAX_BYTES - (this.keep?.used?.bytes ?? 0));
      if (budget <= 0) {
        this.full = true;
        if (this.pieces[this.pieces.length - 1].toLine === n) this.cutLine = n;
        continue;
      }
      const room = Math.min(SPOOL_PIECE_BYTES - used, budget);
      const bytes = Buffer.byteLength(text);
      if (bytes <= room) {
        this.add(text, bytes, n);
        if (this.bufferBytes >= FLUSH_BYTES) this.flush();
        return;
      }
      // It does not fit this piece: a fresh one, when this one holds anything and the piece size (not the budget) is the bound.
      if (used > 0 && budget > room) {
        this.rotate(n);
        continue;
      }
      // An empty piece and still too big, or the budget stops it: as much as fits, cut on a character, then on.
      const part = prefixOfBytes(text, room);
      if (!part) {
        if (budget <= room) {
          this.full = true;
          if (this.pieces[this.pieces.length - 1].toLine === n) this.cutLine = n;
        }
        else this.rotate(n);
        continue;
      }
      this.add(part, Buffer.byteLength(part), n);
      text = text.slice(part.length);
      this.flush();
    }
  }

  private add(text: string, bytes: number, n: number): void {
    this.buffer.push(text);
    this.bufferBytes += bytes;
    if (this.keep?.used) this.keep.used.bytes += bytes;
    this.pieces[this.pieces.length - 1].toLine = n;
  }

  private rotate(n: number): void {
    this.flush();
    if (this.failed) return;
    try {
      if (this.fd !== null) fs.closeSync(this.fd);
      this.fd = null;
      this.open(this.pieces.length + 1, n);
    } catch {
      this.failed = true;
    }
  }

  private flush(): void {
    const data = this.buffer.length && this.fd !== null ? Buffer.from(this.buffer.join("")) : null;
    this.buffer = [];
    this.bufferBytes = 0;
    if (!data || this.fd === null) return;
    try {
      // The file must be as this spool left it: a command that cut it would leave a hole the next write fills past.
      const now = fs.fstatSync(this.fd, { bigint: true });
      const piece = this.ids[this.ids.length - 1];
      if (Number(now.size) !== piece.size || now.mtimeNs !== piece.mtimeNs || now.nlink !== BigInt(1)) throw new Error("changed under the spool");
      // Still at its own place in the private folder: a file moved elsewhere (into a project) is not written on.
      const at = fs.lstatSync(path.join(this.realDir, path.basename(this.pieces[this.pieces.length - 1].file)), { bigint: true });
      if (at.ino !== now.ino || at.dev !== now.dev || fs.realpathSync(path.dirname(this.pieces[this.pieces.length - 1].file)) !== this.realDir || !this.sameDir()) throw new Error("moved");
      // A short write is written on; a write that cannot go on fails the spool: never a summary over a file missing bytes.
      for (let off = 0; off < data.length; ) {
        const wrote = fs.writeSync(this.fd, data, off);
        if (wrote <= 0) throw new Error("nothing written");
        off += wrote;
      }
      this.pieceBytes += data.length;
      piece.size += data.length;
      piece.mtimeNs = fs.fstatSync(this.fd, { bigint: true }).mtimeNs;
      this.totalBytes += data.length;
    } catch {
      this.failed = true;
    }
  }
}

/** `p`, or its nearest parent that exists (to check where a folder would be made before making it). */
export function nearestExisting(p: string): string {
  let at = path.resolve(p);
  for (;;) {
    try {
      fs.lstatSync(at);
      return at;
    } catch {
      const up = path.dirname(at);
      if (up === at) return at;
      at = up;
    }
  }
}

