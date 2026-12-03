// The A2A streaming client (FOL-225): SendStreamingMessage and
// SubscribeToTask read as server-sent events, each event checked, the task
// they add up to, and a refusal answered as JSON before any stream.
//
//   node --test tests/a2a-stream-client.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { applyStreamEvent, streamMessage, subscribeTask, validateCard, A2AError, type A2AConnection, type A2ATask } from "../src/a2a-client.ts";

const ORIGIN = "https://agent.example.test";
const endpoint = validateCard(
  { name: "x", capabilities: { streaming: true }, supportedInterfaces: [{ url: `${ORIGIN}/rpc`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }] },
  ORIGIN,
);

function sse(frames: (string | ((id: unknown) => unknown))[], opts: { gapMs?: number } = {}): typeof fetch {
  return (async (_url: string, init?: RequestInit) => {
    const id = JSON.parse(String(init!.body)).id;
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      async start(c) {
        for (const f of frames) {
          if (opts.gapMs) await new Promise((r) => setTimeout(r, opts.gapMs));
          c.enqueue(enc.encode(typeof f === "string" ? f : `data: ${JSON.stringify({ jsonrpc: "2.0", id, result: f(id) })}\n\n`));
        }
        c.close();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
}
const conn = (f: typeof fetch): A2AConnection => ({ remote: "partner", card: `${ORIGIN}/card`, origin: ORIGIN, token: "k", fetch: f });

test("the card's capabilities.streaming is read; a card that does not say it does not stream", () => {
  assert.equal(endpoint.streaming, true);
  const plain = validateCard({ name: "x", supportedInterfaces: [{ url: `${ORIGIN}/rpc`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }] }, ORIGIN);
  assert.equal(plain.streaming, undefined);
});

test("SendStreamingMessage: the Task, a status, the artifact and the end, added up into the finished task", async () => {
  const f = sse([
    ": keepalive\n\n",
    () => ({ task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_SUBMITTED" } } }),
    () => ({ statusUpdate: { taskId: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING" } } }),
    () => ({ artifactUpdate: { taskId: "t1", contextId: "c1", artifact: { artifactId: "result", parts: [{ text: "Hello" }] }, append: false, lastChunk: false } }),
    () => ({ artifactUpdate: { taskId: "t1", contextId: "c1", artifact: { artifactId: "result", parts: [{ text: " world" }] }, append: true, lastChunk: true } }),
    () => ({ statusUpdate: { taskId: "t1", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" } } }),
  ]);
  let task: A2ATask | null = null;
  const states: string[] = [];
  for await (const e of streamMessage(conn(f), endpoint, { messageId: "m1", text: "hi" })) {
    task = applyStreamEvent(task, e);
    states.push(task!.status.state);
  }
  assert.deepEqual(states, ["TASK_STATE_SUBMITTED", "TASK_STATE_WORKING", "TASK_STATE_WORKING", "TASK_STATE_WORKING", "TASK_STATE_COMPLETED"]);
  assert.deepEqual(task!.artifacts![0]!.parts.map((p) => p.text), ["Hello", " world"]);
});

test("a refusal comes back as JSON before any stream, with its code", async () => {
  const f = (async (_u: string, init?: RequestInit) => new Response(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(String(init!.body)).id, error: { code: -32004, message: "the task has ended" } }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  await assert.rejects(
    (async () => {
      for await (const _ of subscribeTask(conn(f), endpoint, "t1")) void _;
    })(),
    (e: unknown) => e instanceof A2AError && e.code === -32004 && e.refused && e.remoteText === "the task has ended",
  );
});

test("an error event ends the stream; an event that is not A2A or answers another request is refused", async () => {
  const errored = sse([() => ({ task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING" } } }), `data: {"jsonrpc":"2.0","id":"__ID__","error":{"code":-32603,"message":"boom"}}\n\n`]);
  const fixId: typeof fetch = (async (u: string, init?: RequestInit) => {
    const id = JSON.parse(String(init!.body)).id;
    const res = await errored(u, init);
    const text = (await res.text()).replace("__ID__", id);
    return new Response(text, { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const seen: unknown[] = [];
  await assert.rejects(
    (async () => {
      for await (const e of streamMessage(conn(fixId), endpoint, { messageId: "m", text: "x" })) seen.push(e);
    })(),
    (e: unknown) => e instanceof A2AError && e.code === -32603 && !e.refused,
  );
  assert.equal(seen.length, 1, "the events before the error were handed over");

  const strange = sse([() => ({ task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING" } }, message: { messageId: "x", role: "ROLE_AGENT", parts: [] } })]);
  await assert.rejects(
    (async () => {
      for await (const _ of streamMessage(conn(strange), endpoint, { messageId: "m", text: "x" })) void _;
    })(),
    /one of task, message, statusUpdate, artifactUpdate/,
  );
  const other = sse([`data: {"jsonrpc":"2.0","id":"someone-else","result":{"task":{"id":"t","status":{"state":"TASK_STATE_WORKING"}}}}\n\n`]);
  await assert.rejects(
    (async () => {
      for await (const _ of streamMessage(conn(other), endpoint, { messageId: "m", text: "x" })) void _;
    })(),
    /answers another request/,
  );
});

test("a stream silent past its idle bound is given up, not hung on", async () => {
  const slow = sse([() => ({ task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING" } } }), () => ({ statusUpdate: { taskId: "t1", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" } } })], { gapMs: 300 });
  await assert.rejects(
    (async () => {
      for await (const _ of subscribeTask(conn(slow), endpoint, "t1", { idleMs: 100 })) void _;
    })(),
    /said nothing for/,
  );
});

test("SubscribeToTask is about the task asked for: the Task first, and no event about another (Codex review)", async () => {
  const other = sse([() => ({ task: { id: "t2", contextId: "c1", status: { state: "TASK_STATE_WORKING" } } })]);
  await assert.rejects(
    (async () => {
      for await (const _ of subscribeTask(conn(other), endpoint, "t1")) void _;
    })(),
    /about another task/,
  );
  const noTask = sse([() => ({ statusUpdate: { taskId: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING" } } })]);
  await assert.rejects(
    (async () => {
      for await (const _ of subscribeTask(conn(noTask), endpoint, "t1")) void _;
    })(),
    /must answer the Task first/,
  );
  const drift = sse([() => ({ task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING" } } }), () => ({ statusUpdate: { taskId: "t9", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" } } })]);
  await assert.rejects(
    (async () => {
      for await (const _ of streamMessage(conn(drift), endpoint, { messageId: "m", text: "x" })) void _;
    })(),
    /about another task/,
  );
});

test("a caller that already gave up sends nothing; a JSON answer that stalls is given up; one oversized event is refused (Codex review)", async () => {
  let sent = 0;
  const counting = (async () => {
    sent++;
    return new Response("", { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const gone = new AbortController();
  gone.abort();
  for await (const _ of streamMessage(conn(counting), endpoint, { messageId: "m", text: "x" }, { signal: gone.signal })) void _;
  assert.equal(sent, 0, "no request, so no run started on the remote");

  const stall = (async () => new Response(new ReadableStream({ start() {} }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  await assert.rejects(
    (async () => {
      for await (const _ of subscribeTask({ ...conn(stall), timeoutMs: 100 }, endpoint, "t1")) void _;
    })(),
    /did not finish its answer/,
  );

  const huge = sse([() => ({ task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING", message: { messageId: "x", role: "ROLE_AGENT", parts: [{ text: "é".repeat(600_000) }] } } } })]);
  await assert.rejects(
    (async () => {
      for await (const _ of streamMessage(conn(huge), endpoint, { messageId: "m", text: "x" })) void _;
    })(),
    /longer than 1 MiB/,
  );
});

test("round 2: a refusal for another request is not taken as ours; a follow-up's stream is bound to its task; shapes, artifacts and line ends are A2A's (Codex review)", async () => {
  const stranger = (async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: "someone-else", error: { code: -32004, message: "ended" } }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  await assert.rejects(
    (async () => {
      for await (const _ of subscribeTask(conn(stranger), endpoint, "t1")) void _;
    })(),
    (e: unknown) => e instanceof A2AError && e.code !== -32004 && /another request/.test(e.message),
  );
  const followUp = sse([() => ({ task: { id: "t2", contextId: "c1", status: { state: "TASK_STATE_WORKING" } } })]);
  await assert.rejects(
    (async () => {
      for await (const _ of streamMessage(conn(followUp), endpoint, { messageId: "m", text: "x", taskId: "t1" })) void _;
    })(),
    /about another task/,
  );
  const updateFirst = sse([() => ({ statusUpdate: { taskId: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING" } } })]);
  await assert.rejects(
    (async () => {
      for await (const _ of streamMessage(conn(updateFirst), endpoint, { messageId: "m", text: "x" })) void _;
    })(),
    /must answer the Task first/,
  );
  const messageThenMore = sse([() => ({ message: { messageId: "r", role: "ROLE_AGENT", parts: [{ text: "hi" }] } }), () => ({ task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING" } } })]);
  const seen: unknown[] = [];
  await assert.rejects(
    (async () => {
      for await (const e of streamMessage(conn(messageThenMore), endpoint, { messageId: "m", text: "x" })) seen.push(e);
    })(),
    /must end there/,
  );
  assert.equal(seen.length, 1, "a lone message is a whole answer");
  const empty = sse([() => ({ task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING" } } }), () => ({ artifactUpdate: { taskId: "t1", contextId: "c1", artifact: {} } })]);
  await assert.rejects(
    (async () => {
      for await (const _ of streamMessage(conn(empty), endpoint, { messageId: "m", text: "x" })) void _;
    })(),
    /artifactId and at least one part/,
  );
  // Bare CR and CRLF line ends, a CRLF cut across two reads.
  const crlf: typeof fetch = (async (_u: string, init?: RequestInit) => {
    const id = JSON.parse(String(init!.body)).id;
    const one = `data: ${JSON.stringify({ jsonrpc: "2.0", id, result: { task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING" } } } })}\r\n\r`;
    const two = `\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: { statusUpdate: { taskId: "t1", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" } } } })}\r\r`;
    const enc = new TextEncoder();
    return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(one)); c.enqueue(enc.encode(two)); c.close(); } }), { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const got: string[] = [];
  let task: A2ATask | null = null;
  for await (const e of streamMessage(conn(crlf), endpoint, { messageId: "m", text: "x" })) {
    task = applyStreamEvent(task, e);
    got.push(task!.status.state);
  }
  assert.deepEqual(got, ["TASK_STATE_WORKING", "TASK_STATE_COMPLETED"]);
});

test("a stalled JSON answer is cancelled at its source when given up (Codex review)", async () => {
  let cancelled = false;
  const stall = (async () => new Response(new ReadableStream({ start() {}, cancel() { cancelled = true; } }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  await assert.rejects(
    (async () => {
      for await (const _ of subscribeTask({ ...conn(stall), timeoutMs: 100 }, endpoint, "t1")) void _;
    })(),
    /did not finish its answer/,
  );
  assert.equal(cancelled, true, "the body's source was told to stop");
});

test("round 3: a bare-CR event is delivered at once; a second Task, a bad part, another context, events after the end and a malformed error are refused (Codex review)", async () => {
  // A complete event ending in CR CR, the connection left open: delivered, no idle wait.
  const open: typeof fetch = (async (_u: string, init?: RequestInit) => {
    const id = JSON.parse(String(init!.body)).id;
    const enc = new TextEncoder();
    return new Response(
      new ReadableStream({ start(c) { c.enqueue(enc.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id, result: { task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING" } } } })}\r\r`)); } }),
      { headers: { "content-type": "text/event-stream" } },
    );
  }) as unknown as typeof fetch;
  const it = subscribeTask(conn(open), endpoint, "t1", { idleMs: 200 });
  const firstEvent = await it.next();
  assert.equal((firstEvent.value as { task: A2ATask }).task.id, "t1");
  await it.return(undefined);

  const refuse = async (frames: Parameters<typeof sse>[0], re: RegExp) =>
    assert.rejects(
      (async () => {
        for await (const _ of streamMessage(conn(sse(frames)), endpoint, { messageId: "m", text: "x" })) void _;
      })(),
      re,
    );
  const T = () => ({ task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING" } } });
  await refuse([T, T], /sent the Task again/);
  await refuse([T, () => ({ artifactUpdate: { taskId: "t1", contextId: "c1", artifact: { artifactId: "a", parts: [{}] } } })], /not an A2A part/);
  await refuse([T, () => ({ statusUpdate: { taskId: "t1", contextId: "c2", status: { state: "TASK_STATE_WORKING" } } })], /another context/);
  await refuse([T, () => ({ statusUpdate: { taskId: "t1", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" } } }), () => ({ statusUpdate: { taskId: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING" } } })], /went on after the task ended/);
  await assert.rejects(
    (async () => {
      for await (const _ of streamMessage(conn(sse([() => ({ message: { messageId: "r", role: "ROLE_AGENT", taskId: "t2", parts: [{ text: "hi" }] } })])), endpoint, { messageId: "m", text: "x", taskId: "t1" })) void _;
    })(),
    /names another task/,
  );

  const badError = (async (_u: string, init?: RequestInit) => new Response(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(String(init!.body)).id, error: {} }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  await assert.rejects(
    (async () => {
      for await (const _ of subscribeTask(conn(badError), endpoint, "t1")) void _;
    })(),
    (e: unknown) => e instanceof A2AError && !e.refused && /not a JSON-RPC error object/.test(e.message),
  );
});

test("round 4: a CR, LF, LF split across three reads still dispatches; bad parts, malformed error frames, another context and a non-200 stream are refused (Codex review)", async () => {
  const split: typeof fetch = (async (_u: string, init?: RequestInit) => {
    const id = JSON.parse(String(init!.body)).id;
    const enc = new TextEncoder();
    const head = `data: ${JSON.stringify({ jsonrpc: "2.0", id, result: { task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" } } } })}\r`;
    return new Response(new ReadableStream({ start(c) { for (const x of [head, "\n", "\n"]) c.enqueue(enc.encode(x)); c.close(); } }), { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const got = [];
  for await (const e of subscribeTask(conn(split), endpoint, "t1")) got.push(e);
  assert.equal(got.length, 1, "the event is dispatched");

  const refuse = async (f: typeof fetch, re: RegExp, m: Parameters<typeof streamMessage>[2] = { messageId: "m", text: "x" }) =>
    assert.rejects(
      (async () => {
        for await (const _ of streamMessage(conn(f), endpoint, m)) void _;
      })(),
      re,
    );
  await refuse(sse([() => ({ message: { messageId: "r", role: "ROLE_AGENT", parts: [{}] } })]), /not an A2A part/);
  await refuse(sse([() => ({ task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING", message: { messageId: "s", role: "ROLE_AGENT", parts: [{}] } } } })]), /not an A2A part/);
  await refuse(sse([() => ({ task: { id: "t1", contextId: "c9", status: { state: "TASK_STATE_WORKING" } } })]), /another context than the one asked for/, { messageId: "m", text: "x", contextId: "c1" });
  const errFrame: typeof fetch = (async (_u: string, init?: RequestInit) => {
    const id = JSON.parse(String(init!.body)).id;
    return new Response(`data: ${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32004 } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  await assert.rejects(
    (async () => {
      for await (const _ of subscribeTask(conn(errFrame), endpoint, "t1")) void _;
    })(),
    (e: unknown) => e instanceof A2AError && e.code !== -32004 && /not a JSON-RPC error object/.test(e.message),
  );
  const unavailable: typeof fetch = (async (u: string, init?: RequestInit) => {
    const ok = await sse([() => ({ task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" } } })])(u, init);
    return new Response(ok.body, { status: 503, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  await refuse(unavailable, /HTTP 503/);
});

test("round 5: the first Task must name its context; its artifacts are checked as an update's are (Codex review)", async () => {
  const refuse = async (frames: Parameters<typeof sse>[0], re: RegExp) =>
    assert.rejects(
      (async () => {
        for await (const _ of streamMessage(conn(sse(frames)), endpoint, { messageId: "m", text: "x" })) void _;
      })(),
      re,
    );
  await refuse([() => ({ task: { id: "t1", status: { state: "TASK_STATE_WORKING" } } })], /names no context/);
  await refuse([() => ({ task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a", parts: {} }] } })], /artifactId and at least one A2A part/);
  await refuse([() => ({ task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ parts: [{ text: "x" }] }] } })], /artifactId and at least one A2A part/);
});
