// Bedrock's Converse API, as foldrun's door speaks it (owner, 10 Dec 2026:
// Bedrock models behind the LLM proxy, paid from wallet top-ups only).
//
// The door's API stays Anthropic's (`/v1/messages`). A call to a Bedrock
// model is translated here into a ConverseStream request, and the reply —
// AWS's binary event stream — back into Anthropic's server-sent events:
//   - toConverse: an Anthropic Messages request as a Converse request. The
//     model id stays in the body as `model` so the gateway can meter and
//     route it; it is taken out (it goes in the URL) just before sending.
//     Anthropic's `cache_control` marks become Converse `cachePoint`s: only
//     Converse reads a prompt cache on Bedrock (measured 3 Dec 2026: the
//     OpenAI-compatible routes write it on every call and never read it).
//   - EventStreamDecoder: AWS event-stream frames (application/
//     vnd.amazon.eventstream) into `{ <event type>: payload }` objects.
//   - ConverseStreamTranslator: those events as Anthropic SSE.
//   - fromConverseEvents: a whole reply from the same events, for a caller
//     that did not ask to stream (the door always asks Bedrock for a
//     stream, so the meter reads one shape).
//
// docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html
// and the event-stream encoding (smithy, "vnd.amazon.eventstream"), read
// 10 Dec 2026.

import crypto from "node:crypto";
import { resolveDeferredTools } from "./deferred-tools.ts";

type Json = Record<string, unknown>;

/** The most cache points a Converse request may carry (Bedrock refuses more). */
export const CONVERSE_MAX_CACHE_POINTS = 4;

const IMAGE_FORMATS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpeg", "image/jpg": "jpeg", "image/gif": "gif", "image/webp": "webp" };

function hasCacheMark(b: unknown): boolean {
  return !!b && typeof b === "object" && !!(b as Json).cache_control;
}

/** One Anthropic image or document block as Converse content, or null. */
function mediaBlock(b: Json, notes: string[]): Json | null {
  const src = b.source as Json | undefined;
  if (b.type === "image") {
    const fmt = IMAGE_FORMATS[String(src?.media_type ?? "").toLowerCase()];
    if (src?.type === "base64" && typeof src.data === "string" && fmt) return { image: { format: fmt, source: { bytes: src.data } } };
    notes.push("[an image was left out: only inline png, jpeg, gif or webp images can be sent to this model]");
    return null;
  }
  if (b.type === "document") {
    if (src?.type === "base64" && typeof src.data === "string" && String(src.media_type ?? "application/pdf") === "application/pdf") {
      // Converse names a document with letters, digits, spaces, hyphens,
      // parentheses and brackets only.
      const name = (typeof b.title === "string" ? b.title : "document").replace(/[^A-Za-z0-9 ()[\]-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) || "document";
      return { document: { format: "pdf", name, source: { bytes: src.data } } };
    }
    if (src?.type === "text" && typeof src.data === "string") return { text: src.data };
    notes.push("[a document was left out: only inline PDFs or text can be sent to this model]");
    return null;
  }
  return null;
}

/**
 * An Anthropic Messages request as a ConverseStream request. `model` is kept
 * in the result (the gateway's meter reads it; the sender moves it to the
 * URL). What Converse cannot say — server tools, unloaded tools, top_k — is
 * dropped; thinking blocks of an earlier turn are not sent back (their
 * signatures are another provider's).
 */
export function toConverse(req: Json): Json {
  req = resolveDeferredTools(req);
  const model = String(req.model ?? "");
  const out: Json = { model };
  const ergo = /^(?:[a-z0-9-]+\.)?amazon\.ergo(?:[-.:]|$)/.test(model);
  const kimi = /^(?:[a-z0-9-]+\.)?moonshotai\.kimi(?:[-.:]|$)/.test(model);
  let points = 0;
  function addCachePoint(blocks: Json[]) {
    const previous = blocks[blocks.length - 1];
    if (!previous || kimi || points >= CONVERSE_MAX_CACHE_POINTS) return;
    if (ergo && (previous.toolSpec || previous.toolResult)) return;
    blocks.push({ cachePoint: { type: "default" } });
    points++;
  }

  const system: Json[] = [];
  if (typeof req.system === "string") {
    if (req.system) system.push({ text: req.system });
  } else if (Array.isArray(req.system)) {
    for (const b of req.system as Json[]) {
      if (b?.type === "text" && typeof b.text === "string" && b.text) system.push({ text: b.text });
      if (hasCacheMark(b)) addCachePoint(system);
    }
  }

  const tools: Json[] = [];
  for (const t of (Array.isArray(req.tools) ? req.tools : []) as Json[]) {
    if (t.type && t.type !== "custom") continue;
    tools.push({
      toolSpec: {
        name: String(t.name),
        ...(t.description ? { description: String(t.description) } : {}),
        inputSchema: { json: t.input_schema ?? { type: "object", properties: {} } },
      },
    });
    if (hasCacheMark(t)) addCachePoint(tools);
  }

  const messages: Json[] = [];
  const push = (role: "user" | "assistant", content: Json[]) => {
    if (!content.length) return;
    // Converse wants turns to alternate: two of a kind in a row are one.
    const last = messages[messages.length - 1];
    if (last && last.role === role) (last.content as Json[]).push(...content);
    else messages.push({ role, content });
  };
  for (const m of (Array.isArray(req.messages) ? req.messages : []) as Json[]) {
    const role = m.role === "assistant" ? "assistant" : "user";
    const content: Json[] = [];
    if (typeof m.content === "string") {
      if (m.content) content.push({ text: m.content });
      push(role, content);
      continue;
    }
    const notes: string[] = [];
    for (const b of (Array.isArray(m.content) ? m.content : []) as Json[]) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "text") {
        if (typeof b.text === "string" && b.text) content.push({ text: b.text });
      } else if (b.type === "tool_use" && role === "assistant") {
        content.push({ toolUse: { toolUseId: String(b.id), name: String(b.name), input: b.input && typeof b.input === "object" ? b.input : {} } });
      } else if (b.type === "tool_result") {
        const inner = b.content;
        const parts: Json[] = [];
        const innerNotes: string[] = [];
        if (typeof inner === "string") {
          if (inner) parts.push({ text: inner });
        } else if (Array.isArray(inner)) {
          for (const x of inner as Json[]) {
            if (x?.type === "text" && typeof x.text === "string" && x.text) parts.push({ text: x.text });
            else if (x?.type === "image" || x?.type === "document") {
              const mb = mediaBlock(x, innerNotes);
              if (mb) parts.push(mb);
            }
          }
        }
        for (const n of innerNotes) parts.push({ text: n });
        if (!parts.length) parts.push({ text: b.is_error ? "error" : "ok" });
        content.push({ toolResult: { toolUseId: String(b.tool_use_id), content: parts, status: b.is_error ? "error" : "success" } });
      } else if (b.type === "image" || b.type === "document") {
        const mb = mediaBlock(b, notes);
        if (mb) content.push(mb);
      }
      // thinking / redacted_thinking of an earlier turn: not sent back.
      if (hasCacheMark(b)) addCachePoint(content);
    }
    for (const n of notes) content.push({ text: n });
    // Converse wants a text block beside a document (Codex review).
    if (content.some((b) => b.document) && !content.some((b) => typeof b.text === "string")) content.push({ text: "(the attached document)" });
    push(role, content);
  }
  // A request-level cache_control (Anthropic's automatic caching): a point
  // after the last message's content (Codex review).
  if (req.cache_control && messages.length) {
    const last = messages[messages.length - 1].content as Json[];
    if (!last[last.length - 1]?.cachePoint) addCachePoint(last);
  }
  out.messages = messages;
  if (system.length) out.system = system;

  // Converse needs the tools declared whenever the history holds a tool
  // call or result, so "none" cannot drop them then (Codex review).
  const toolHistory = messages.some((m) => (m.content as Json[]).some((b) => b.toolUse || b.toolResult));
  if (tools.some((t) => t.toolSpec)) {
    const toolConfig: Json = { tools };
    const tc = req.tool_choice as Json | undefined;
    if (tc?.type === "any") toolConfig.toolChoice = { any: {} };
    else if (tc?.type === "tool" && tc.name) toolConfig.toolChoice = { tool: { name: String(tc.name) } };
    else if (tc?.type === "auto") toolConfig.toolChoice = { auto: {} };
    // tool_choice none: the tools are not offered — unless the history
    // needs them declared (then the model may still call one; said here).
    if (tc?.type !== "none" || toolHistory) out.toolConfig = toolConfig;
  }

  const inference: Json = {};
  if (typeof req.max_tokens === "number") inference.maxTokens = req.max_tokens;
  if (typeof req.temperature === "number") inference.temperature = req.temperature;
  if (typeof req.top_p === "number") inference.topP = req.top_p;
  if (Array.isArray(req.stop_sequences) && req.stop_sequences.length) inference.stopSequences = (req.stop_sequences as unknown[]).filter((s) => typeof s === "string");
  if (Object.keys(inference).length) out.inferenceConfig = inference;
  return out;
}

/** The output ceiling a Converse request was sent with, or null. */
export function converseMaxTokens(body: Json): number | null {
  const n = (body.inferenceConfig as Json | undefined)?.maxTokens;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

// ------------------------------------------------------------ event stream

/** CRC-32 (IEEE), as the event-stream frames carry it. */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();
export function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export interface StreamFrame {
  headers: Record<string, string | number | boolean>;
  payload: Buffer;
}

/** The most one frame may be (the encoding allows 16 MiB). */
const FRAME_MAX = 16 * 1024 * 1024;

/**
 * AWS event-stream frames from a byte stream cut anywhere. Each frame:
 * total length, headers length, prelude CRC, headers, payload, message CRC.
 * A frame whose CRC does not match, or that claims more than the encoding
 * allows, is an error: the stream cannot be trusted past it.
 */
export class EventStreamDecoder {
  private buf: Buffer = Buffer.alloc(0);
  /** Chunks not yet joined, and their length: a large frame arriving in
   *  many chunks is joined once it is whole, not on every chunk (Codex). */
  private parts: Buffer[] = [];
  private partsLen = 0;
  private need = 12;

  feed(chunk: Uint8Array): StreamFrame[] {
    this.parts.push(Buffer.from(chunk));
    this.partsLen += chunk.byteLength;
    if (this.buf.length + this.partsLen < this.need) return [];
    this.buf = Buffer.concat([this.buf, ...this.parts]);
    this.parts = [];
    this.partsLen = 0;
    const out: StreamFrame[] = [];
    while (this.buf.length >= 12) {
      const total = this.buf.readUInt32BE(0);
      const headersLen = this.buf.readUInt32BE(4);
      if (total < 16 || total > FRAME_MAX || headersLen > total - 16) throw new Error("the provider's event stream is malformed");
      if (crc32(this.buf.subarray(0, 8)) !== this.buf.readUInt32BE(8)) throw new Error("the provider's event stream failed its check");
      if (this.buf.length < total) {
        this.need = total;
        return out;
      }
      if (crc32(this.buf.subarray(0, total - 4)) !== this.buf.readUInt32BE(total - 4)) throw new Error("the provider's event stream failed its check");
      const headers = parseHeaders(this.buf.subarray(12, 12 + headersLen));
      const payload = Buffer.from(this.buf.subarray(12 + headersLen, total - 4));
      out.push({ headers, payload });
      this.buf = this.buf.subarray(total);
    }
    this.need = 12;
    return out;
  }

  /** Bytes left over that did not make a whole frame. */
  get pending(): number {
    return this.buf.length + this.partsLen;
  }
}

function parseHeaders(b: Buffer): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  let i = 0;
  while (i < b.length) {
    const nameLen = b.readUInt8(i);
    i += 1;
    const name = b.subarray(i, i + nameLen).toString("utf8");
    i += nameLen;
    const type = b.readUInt8(i);
    i += 1;
    switch (type) {
      case 0: out[name] = true; break;
      case 1: out[name] = false; break;
      case 2: out[name] = b.readInt8(i); i += 1; break;
      case 3: out[name] = b.readInt16BE(i); i += 2; break;
      case 4: out[name] = b.readInt32BE(i); i += 4; break;
      case 5: out[name] = Number(b.readBigInt64BE(i)); i += 8; break;
      case 6: { const n = b.readUInt16BE(i); i += 2 + n; break; }
      case 7: { const n = b.readUInt16BE(i); i += 2; out[name] = b.subarray(i, i + n).toString("utf8"); i += n; break; }
      case 8: out[name] = Number(b.readBigInt64BE(i)); i += 8; break;
      case 9: i += 16; break;
      default: throw new Error("the provider's event stream is malformed");
    }
  }
  return out;
}

/** One frame as a Converse event: `{ <event type>: payload }`, or
 *  `{ error: { type, message } }` for an exception or error frame. */
export function converseEventOf(f: StreamFrame): Json | null {
  const kind = f.headers[":message-type"];
  if (kind === "exception" || kind === "error") {
    let message = typeof f.headers[":error-message"] === "string" ? (f.headers[":error-message"] as string) : "";
    try {
      const j = JSON.parse(f.payload.toString("utf8")) as Json;
      if (typeof j.message === "string") message = j.message;
      else if (typeof j.Message === "string") message = j.Message;
    } catch {
      // the header says it, or nothing does
    }
    const type = String(f.headers[":exception-type"] ?? f.headers[":error-code"] ?? "error");
    return { error: { type, message: message || type } };
  }
  const type = f.headers[":event-type"];
  if (typeof type !== "string") return null;
  try {
    return { [type]: f.payload.length ? (JSON.parse(f.payload.toString("utf8")) as Json) : {} };
  } catch {
    // An event that cannot be read may have carried part of the answer: the
    // reply is not trusted past it (Codex review).
    return { error: { type: "streamError", message: `the provider sent a ${type} event that could not be read` } };
  }
}

/** A Converse event as the SSE line the gateway's meter and translator read. */
export function converseSseLine(ev: Json): string {
  return `data: ${JSON.stringify(ev)}\n\n`;
}

/** Whether one Converse event ends the reply: its usage (the last event),
 *  or an error. A messageStop alone is followed by its metadata. */
export function converseEnded(ev: Json): boolean {
  return "metadata" in ev || "error" in ev;
}

/** Converse's usage in the meter's terms. Converse counts input without
 *  the cached tokens, as Anthropic does. */
export function converseUsage(u: unknown): { input: number; output: number; cacheRead: number; cacheWrite: number } | null {
  if (!u || typeof u !== "object") return null;
  const x = u as Json;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  if (typeof x.inputTokens !== "number" && typeof x.outputTokens !== "number") return null;
  return { input: n(x.inputTokens), output: n(x.outputTokens), cacheRead: n(x.cacheReadInputTokens), cacheWrite: n(x.cacheWriteInputTokens) };
}

// ------------------------------------------------------------ the reply

/** Stop reasons that mean the provider failed the reply (Codex review). */
const FAILED_STOPS = new Set(["malformed_tool_use", "malformed_model_output"]);

const STOP_REASONS: Record<string, string> = {
  end_turn: "end_turn",
  tool_use: "tool_use",
  max_tokens: "max_tokens",
  stop_sequence: "stop_sequence",
  guardrail_intervened: "refusal",
  content_filtered: "refusal",
  model_context_window_exceeded: "model_context_window_exceeded",
};

/** Converse events in, Anthropic SSE events out. */
export class ConverseStreamTranslator {
  private started = false;
  private next = 0;
  /** Converse content block index → Anthropic block index and kind. */
  private blocks = new Map<number, { block: number; kind: "text" | "tool" | "thinking"; open: boolean }>();
  private stop: string | null = null;
  private usage: ReturnType<typeof converseUsage> = null;
  private failure: string | null = null;
  private done = false;
  /** The reply said it was over (its usage, or an error). */
  private ended = false;
  private readonly id = `msg_${crypto.randomBytes(8).toString("hex")}`;
  private readonly model: string;
  constructor(model: string) {
    this.model = model;
  }

  private event(name: string, data: Json): string {
    return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  private start(): string[] {
    if (this.started) return [];
    this.started = true;
    return [this.event("message_start", { type: "message_start", message: { id: this.id, type: "message", role: "assistant", model: this.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } })];
  }

  private open(index: number, kind: "text" | "tool" | "thinking", tool?: { id: string; name: string }): string[] {
    const have = this.blocks.get(index);
    if (have && have.kind === kind) return [];
    const out = have?.open ? this.close(index) : [];
    const block = this.next++;
    this.blocks.set(index, { block, kind, open: true });
    const content_block = kind === "text" ? { type: "text", text: "" } : kind === "thinking" ? { type: "thinking", thinking: "", signature: "" } : { type: "tool_use", id: tool!.id, name: tool!.name, input: {} };
    out.push(this.event("content_block_start", { type: "content_block_start", index: block, content_block }));
    return out;
  }

  private close(index: number): string[] {
    const b = this.blocks.get(index);
    if (!b || !b.open) return [];
    b.open = false;
    return [this.event("content_block_stop", { type: "content_block_stop", index: b.block })];
  }

  feed(ev: Json): string[] {
    if (this.done) return [];
    const out = this.start();
    if (ev.error) {
      const e = ev.error as Json;
      this.failure = String(e.message ?? e.type ?? "the provider could not answer");
      this.ended = true;
      return out;
    }
    if (ev.contentBlockStart) {
      const s = ev.contentBlockStart as Json;
      const idx = Number(s.contentBlockIndex ?? 0);
      const tu = (s.start as Json | undefined)?.toolUse as Json | undefined;
      if (tu) out.push(...this.open(idx, "tool", { id: String(tu.toolUseId ?? `toolu_${crypto.randomBytes(8).toString("hex")}`), name: String(tu.name ?? "") }));
    } else if (ev.contentBlockDelta) {
      const d = ev.contentBlockDelta as Json;
      const idx = Number(d.contentBlockIndex ?? 0);
      const delta = (d.delta as Json | undefined) ?? {};
      if (typeof delta.text === "string") {
        out.push(...this.open(idx, "text"));
        if (delta.text) out.push(this.event("content_block_delta", { type: "content_block_delta", index: this.blocks.get(idx)!.block, delta: { type: "text_delta", text: delta.text } }));
      } else if (delta.toolUse && typeof (delta.toolUse as Json).input === "string") {
        const b = this.blocks.get(idx);
        if (b?.kind === "tool") out.push(this.event("content_block_delta", { type: "content_block_delta", index: b.block, delta: { type: "input_json_delta", partial_json: (delta.toolUse as Json).input as string } }));
      } else if (delta.reasoningContent) {
        const r = delta.reasoningContent as Json;
        out.push(...this.open(idx, "thinking"));
        const block = this.blocks.get(idx)!.block;
        if (typeof r.text === "string" && r.text) out.push(this.event("content_block_delta", { type: "content_block_delta", index: block, delta: { type: "thinking_delta", thinking: r.text } }));
        if (typeof r.signature === "string" && r.signature) out.push(this.event("content_block_delta", { type: "content_block_delta", index: block, delta: { type: "signature_delta", signature: r.signature } }));
      }
    } else if (ev.contentBlockStop) {
      out.push(...this.close(Number((ev.contentBlockStop as Json).contentBlockIndex ?? 0)));
    } else if (ev.messageStop) {
      const r = String((ev.messageStop as Json).stopReason ?? "end_turn");
      if (FAILED_STOPS.has(r)) this.failure = `the model's reply was malformed (${r}) — retry`;
      this.stop = STOP_REASONS[r] ?? "end_turn";
    } else if (ev.metadata) {
      this.usage = converseUsage((ev.metadata as Json).usage);
      this.ended = true;
      out.push(...this.finish());
    }
    return out;
  }

  /** Why the reply failed, if the provider said it did. */
  get failed(): string | null {
    return this.failure;
  }

  private finish(): string[] {
    if (this.done) return [];
    this.done = true;
    const out = this.start();
    for (const idx of this.blocks.keys()) out.push(...this.close(idx));
    if (this.failure) {
      out.push(this.event("error", { type: "error", error: { type: "api_error", message: `the provider could not answer: ${this.failure}` } }));
      return out;
    }
    const u = this.usage;
    out.push(
      this.event("message_delta", {
        type: "message_delta",
        delta: { stop_reason: this.stop ?? "end_turn", stop_sequence: null },
        usage: { input_tokens: u?.input ?? 0, output_tokens: u?.output ?? 0, cache_read_input_tokens: u?.cacheRead ?? 0, cache_creation_input_tokens: u?.cacheWrite ?? 0 },
      }),
    );
    out.push(this.event("message_stop", { type: "message_stop" }));
    return out;
  }

  /** The stream is over: what is left to say. One that stopped before the
   *  reply said it was over is an error, never a finished answer (Codex). */
  finishStream(): string[] {
    if (!this.ended && !this.done) this.failure ??= "the provider's reply broke off before it ended — retry";
    return this.finish();
  }
}

/**
 * A whole Anthropic message from a reply's Converse events, or the
 * provider's reason it failed. `cut`: the events stopped before the reply
 * said it was over.
 */
export function fromConverseEvents(events: Json[], model: string): { message: Json } | { error: string; cut: boolean } {
  const content: Json[] = [];
  const at = new Map<number, Json>();
  const toolInput = new Map<number, string>();
  let stop: string | null = null;
  let usage: ReturnType<typeof converseUsage> = null;
  let ended = false;
  for (const ev of events) {
    if (ev.error) return { error: `the provider could not answer: ${String((ev.error as Json).message ?? "it failed")}`, cut: false };
    if (ev.contentBlockStart) {
      const s = ev.contentBlockStart as Json;
      const tu = (s.start as Json | undefined)?.toolUse as Json | undefined;
      if (tu) {
        const b = { type: "tool_use", id: String(tu.toolUseId ?? ""), name: String(tu.name ?? ""), input: {} };
        at.set(Number(s.contentBlockIndex ?? 0), b);
        content.push(b);
      }
    } else if (ev.contentBlockDelta) {
      const d = ev.contentBlockDelta as Json;
      const idx = Number(d.contentBlockIndex ?? 0);
      const delta = (d.delta as Json | undefined) ?? {};
      if (typeof delta.text === "string") {
        let b = at.get(idx);
        if (!b || b.type !== "text") {
          b = { type: "text", text: "" };
          at.set(idx, b);
          content.push(b);
        }
        b.text = String(b.text) + delta.text;
      } else if (delta.toolUse && typeof (delta.toolUse as Json).input === "string") {
        toolInput.set(idx, (toolInput.get(idx) ?? "") + String((delta.toolUse as Json).input));
      } else if (delta.reasoningContent) {
        const r = delta.reasoningContent as Json;
        let b = at.get(idx);
        if (!b || b.type !== "thinking") {
          b = { type: "thinking", thinking: "", signature: "" };
          at.set(idx, b);
          content.push(b);
        }
        if (typeof r.text === "string") b.thinking = String(b.thinking) + r.text;
        if (typeof r.signature === "string") b.signature = String(b.signature) + r.signature;
      }
    } else if (ev.messageStop) {
      const r = String((ev.messageStop as Json).stopReason ?? "end_turn");
      if (FAILED_STOPS.has(r)) return { error: `the model's reply was malformed (${r}) — retry`, cut: false };
      stop = STOP_REASONS[r] ?? "end_turn";
    } else if (ev.metadata) {
      usage = converseUsage((ev.metadata as Json).usage);
      ended = true;
    }
  }
  if (!ended) return { error: "the provider's reply broke off before it ended — retry", cut: true };
  for (const [idx, raw] of toolInput) {
    const b = at.get(idx);
    if (!b || b.type !== "tool_use") continue;
    try {
      b.input = raw ? JSON.parse(raw) : {};
    } catch {
      return { error: "the provider sent a tool call whose input is not JSON", cut: false };
    }
  }
  return {
    message: {
      id: `msg_${crypto.randomBytes(8).toString("hex")}`,
      type: "message",
      role: "assistant",
      model,
      content,
      stop_reason: stop ?? "end_turn",
      stop_sequence: null,
      usage: { input_tokens: usage?.input ?? 0, output_tokens: usage?.output ?? 0, cache_read_input_tokens: usage?.cacheRead ?? 0, cache_creation_input_tokens: usage?.cacheWrite ?? 0 },
    },
  };
}
