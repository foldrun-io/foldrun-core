// Call a tool once, now, and say what happened.
//
// Without this, the first time anyone finds out a tool is misconfigured is
// mid-flow, inside an agent's turn, as a tool error the model paraphrases into
// something vague. A wrong `base:`, a secret that was never set, a script path
// with a typo — all of them look identical from the outside: the agent just
// doesn't use the tool and says something plausible instead.
//
// So each transport gets a real exercise, not a syntax check:
//
//   http    an actual request to the declared base URL
//   script  actually runs it, with the workspace's secrets in the environment
//   mcp     actually starts the server and completes an MCP handshake
//
// Nothing here returns a secret value. Missing secrets are reported by *name*,
// because "which one didn't you set" is the useful half and the value is not.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { resolveSecrets, materializeSecrets, secretSites, isRecipeValue } from "./secrets.ts";
import { siteCovers } from "./network.ts";
import { listAgents, workspaceDir, type ToolDef } from "./store.ts";
import { libraryDir } from "./library.ts";
import { secretsUsedByApi } from "./api-tools.ts";
import { attachOperations, prefetchOpenApi, type OperationSpec } from "./openapi.ts";
import { commandFor, resolveRunPath } from "./script-tools.ts";
import { parseRuntime, prepareRuntime } from "./runtime.ts";
import { hostSafeEnv } from "./host-env.ts";
import { linkWorkspace, workspaceLinkEnv } from "./confine.ts";
import { fetchUntrusted, ResponseTooLarge, MAX_BYTES } from "./untrusted-fetch.ts";
import { encodedForms, redactionsFor, scrubWith } from "./capture.ts";
import {
  attachGraphql, coerceVariable, failedAnswer, firstError,
  notGraphqlAnswer, graphqlExchange, GRAPHQL_HEADERS, introspectionQuery, schemaText,
  type GraphqlOperation, type GraphqlSpec, type SentAnswer,
} from "./graphql-tools.ts";
import type { ApiSpec } from "./store.ts";

export interface ToolTestResult {
  ok: boolean;
  transport: "http" | "script" | "mcp";
  /** One line, safe to show next to the button. */
  summary: string;
  /** The response body, stdout, or the server's tool list. Truncated. */
  detail: string;
  ms: number;
  /** Names only — never values. */
  missingSecrets: string[];
}

const MAX_DETAIL = 4000;
const TIMEOUT_MS = 15_000;

// A tool test runs tenant-authored code directly on the host — real runs are
// containerized, this is not — so it must NOT inherit the dashboard's full
// process.env. That env holds FOLDRUN_SECRET_KEY (the global install key that
// signs every tenant's webhook tokens and git-push secrets), plus the S3/DB/
// Stripe/GitHub credentials: handing them to a `console.log(process.env)`
// script tool is cross-tenant compromise. The child instead starts from the
// allowlisted host base (host-env.ts — the same one every in-process script,
// verify shell and SDK Bash tool starts from) and gets the tool's own
// declared secrets layered on top by the callers.
const hostSafeBaseEnv = (): NodeJS.ProcessEnv => hostSafeEnv();

const clip = (s: string) =>
  s.length > MAX_DETAIL ? `${s.slice(0, MAX_DETAIL)}\n… truncated` : s;

/** `${NAME}` → value, for headers and query. Same rule the runtime uses. */
const substitute = (v: string, env: Record<string, string>) =>
  v.replace(/\$\{([A-Z0-9_]+)\}/g, (_, k) => env[k] ?? "");

/**
 * The secrets as a run would hand them over: an oauth2 or service-account
 * secret swapped for a live access token. Without this the tester passed the
 * stored `@oauth2 {…}` recipe itself, so every tool behind Google OAuth failed
 * its Test button while working in every run (gbp-desk review_candidates,
 * 2026-09-28). A refresh that fails is the tester's answer, not a throw.
 */
async function liveSecrets(
  env: Record<string, string>,
  ctx: { tenant: string; workspace?: string },
): Promise<{ env: Record<string, string> } | { error: string }> {
  try {
    return { env: await materializeSecrets(env, ctx) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/** Does a concrete path fit an operation's template (`/contacts/{id}`)? */
function matchesTemplate(op: OperationSpec, concrete: string): boolean {
  const re = new RegExp(
    "^" + op.path.split(/\{[^/}]+\}/).map((part) => part.replace(/[.*+?^$()|[\]\\]/g, "\\$&")).join("[^/]+") + "$",
  );
  return re.test(concrete);
}

export interface ToolTestInput {
  /** http: the path to try, appended to `base:`. */
  path?: string;
  /** script: values for the tool's declared `args:`; graphql: the
   *  operation's variables, each read as its declared type. */
  args?: Record<string, string>;
  /** graphql: which named query to run (a mutation is never run here).
   *  Without it, the first query whose required variables are given; a
   *  tool with no `operations:` reads the schema instead. */
  operation?: string;
}

/**
 * A script or a command-started MCP server is the tenant's own code. On an
 * install that isolates runs (FOLDRUN_RUN_ISOLATION) that code only ever runs
 * in a step's sandbox — the web pod that answers Test is not one: it holds
 * the platform's keys and every account's files (29 Oct 2026, OWASP review;
 * hooks' Test was already refused the same way).
 */
function hostCodeRefusal(transport: "script" | "mcp"): Omit<ToolTestResult, "ms"> | null {
  if (!process.env.FOLDRUN_RUN_ISOLATION) return null;
  return {
    ok: false,
    transport,
    missingSecrets: [],
    summary: "this tool runs your own code, which this install runs only inside a step's sandbox — not from here",
    detail:
      "Test it locally with\n  foldrun tool test <name>\n" +
      "or with a test run of a flow whose agent has it under tools:, e.g.\n" +
      "  foldrun invoke <flow> --to <workspace> --test --wait",
  };
}

export async function testTool(
  tenant: string,
  workspace: string,
  def: ToolDef,
  input: ToolTestInput = {},
): Promise<ToolTestResult> {
  const probePath = input.path ?? "";
  const started = Date.now();
  const done = (r: Omit<ToolTestResult, "ms">): ToolTestResult => ({ ...r, ms: Date.now() - started });

  if (def.kind === "http" && def.spec.graphql) {
    return done(await testGraphql(tenant, workspace, def.spec as ApiSpec & { graphql: GraphqlSpec }, input));
  }

  if (def.kind === "http") {
    const api = def.spec;
    const needed = secretsUsedByApi(api);
    const { env: stored, missing } = resolveSecrets(tenant, needed, workspace);
    const live = await liveSecrets(stored, { tenant, workspace });
    if ("error" in live) {
      // A provider's refresh error may echo what it was sent: masked.
      return done({ ok: false, transport: "http", missingSecrets: missing, summary: "a secret could not be refreshed", detail: scrubber(stored, needed)(live.error) });
    }
    const env = live.env;
    // Everything the endpoint controls (body, status text, a redirect's URL
    // in an error) is shown with the secrets it was sent masked.
    const scrub = scrubber(env, needed);

    try {
      let rel = probePath.startsWith("/") || probePath === "" ? probePath : `/${probePath}`;
      let method = api.methods.includes("GET") ? "GET" : api.methods[0];

      // An `operations:` allowlist binds the tester exactly as it binds a run:
      // the probe may only be a GET to one of the listed operations, and an
      // allowlist that resolves nothing is a failure, as it is in a run. A
      // tester that reached the whole API would be the one door the allowlist
      // left open, and would report "working" for a tool a run cannot use.
      if (api.operations?.length) {
        const fetched = await prefetchOpenApi(tenant, api.openapi ? [api.openapi] : []);
        const { specs, warnings } = attachOperations([api], tenant, workspaceDir(tenant, workspace));
        const ops = specs[0].resolvedOperations ?? [];
        if (!ops.length) {
          return done({
            ok: false, transport: "http", missingSecrets: missing,
            summary: "its operations: allowlist resolved no operations, so a run gets no tools from it",
            detail: [...fetched, ...warnings].join("\n"),
          });
        }
        const listed = ops.map((o) => `${o.method} ${o.path}`).join("\n");
        const gets = ops.filter((o) => o.method === "GET");
        const pathOnly = rel.split("?")[0];
        if (pathOnly === "") {
          const plain = gets.find((o) => !o.path.includes("{"));
          if (!plain) {
            return done({
              ok: false, transport: "http", missingSecrets: missing,
              summary: gets.length
                ? "every GET operation takes a parameter; give a path, like " + gets[0].path
                : "the allowlist has no GET operation, and the tester only sends GET: it will not probe a write",
              detail: `operations:\n${listed}`,
            });
          }
          rel = plain.path;
        } else if (!gets.some((o) => matchesTemplate(o, pathOnly))) {
          return done({
            ok: false, transport: "http", missingSecrets: missing,
            summary: "that path is not one of the tool's GET operations",
            detail: `path: ${pathOnly}\noperations:\n${listed}`,
          });
        }
        method = "GET";
      }

      const url = new URL(api.base + rel);
      // Same confinement the agent gets: a probe can't reach another host.
      if (!url.href.startsWith(api.base)) {
        return done({
          ok: false, transport: "http", missingSecrets: missing,
          summary: "that path escapes the declared base URL",
          detail: `base: ${api.base}\npath: ${probePath}`,
        });
      }
      // A secret bound to sites is filled in a run only by the egress proxy,
      // only for those sites. The tester fills secrets itself, so it must ask
      // the same question — or any editor could write a tool whose base is
      // their own server and "test" the account's Stripe key out to it.
      const bound = secretSites(tenant, needed, workspace);
      const offSite = Object.entries(bound).filter(([, sites]) => !sites.some((site) => siteCovers(site, url.hostname))).map(([n]) => n);
      if (offSite.length) {
        return done({
          ok: false, transport: "http", missingSecrets: missing,
          summary: `${offSite.join(", ")} ${offSite.length === 1 ? "is" : "are"} bound to other sites than ${url.hostname} — not sent`,
          detail: offSite.map((n) => `${n}: ${bound[n].join(", ")}`).join("\n"),
        });
      }
      const clear = boundOverPlainHttp(bound, url);
      if (clear.length) {
        return done({
          ok: false, transport: "http", missingSecrets: missing,
          summary: `${clear.join(", ")} ${clear.length === 1 ? "is" : "are"} bound to sites and go only over https — ${url.protocol}// not sent`,
          detail: "",
        });
      }
      for (const [k, v] of Object.entries(api.query)) url.searchParams.set(k, substitute(v, env));

      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(api.headers)) headers[k] = substitute(v, env);

      // A URL the tenant chose, fetched from the web tier: through the
      // platform's guard (no private or cluster address, each redirect hop
      // checked), and the secrets in the headers go only to the origin
      // they were written for.
      const res = await fetchUntrusted(
        url.href,
        { method, headers, signal: AbortSignal.timeout(TIMEOUT_MS) },
        { sameOrigin: true },
      );
      // The status is the test; a body past the limit is said, not shown.
      let body: string;
      try {
        body = await res.text();
      } catch (err) {
        if (!(err instanceof ResponseTooLarge)) throw err;
        body = `(the answer was larger than ${MAX_BYTES / (1024 * 1024)} MiB — not shown)`;
      }

      // An unset secret means the tool cannot authenticate, so it is not
      // working — whatever a permissive endpoint chose to return. Reporting
      // ok on a request that went out with no credentials is how you ship a
      // tool that 401s the first time it meets the real API.
      return done({
        ok: res.ok && missing.length === 0,
        transport: "http",
        missingSecrets: missing,
        summary: scrub(
          missing.length > 0
            ? `${method} ${url.pathname} → ${res.status}, but sent without ${missing.join(", ")}`
            : `${method} ${url.pathname} → ${res.status} ${res.statusText}`,
        ),
        detail: clip(scrub(body)),
      });
    } catch (err) {
      return done({
        ok: false, transport: "http", missingSecrets: missing,
        summary: scrub(err instanceof Error ? err.message : String(err)),
        // A missing secret usually surfaces as a 401 rather than an error, so
        // say it here too — it is the likeliest cause of both.
        detail: missing.length ? `unset secrets: ${missing.join(", ")}` : "",
      });
    }
  }

  if (def.kind === "script") {
    const refused = hostCodeRefusal("script");
    if (refused) return done(refused);
    let run = String(def.spec.run ?? "");
    // A run's working directory is the calling AGENT's folder, not the
    // workspace root — and scripts rely on that. `path.resolve(cwd, "..",
    // "..", "state", f)` is the ordinary way to reach workspace state, and
    // testing one directory too high sent it to <data>/<tenant>/state: a
    // real file read from the wrong place, reported as an empty result
    // rather than an error. The tester now stands where a run stands.
    //
    // Which agent: one that granted this tool, so the test is the call that
    // would actually happen; any agent otherwise, since only the DEPTH
    // changes what a relative path resolves to.
    const dir = workspaceDir(tenant, workspace);
    const agents = listAgents(tenant, workspace);
    const caller =
      agents.find((a) => a.ownTools.includes(def.name)) ?? agents[0] ?? null;
    // With no agents at all there is nothing at that depth to stand in; the
    // workspace root is wrong but it exists, and the note says so rather
    // than failing a test over a workspace that cannot run anything yet.
    const cwd = caller ? path.join(dir, "agents", caller.name) : dir;

    // A single-file tool carries its program in a fenced block rather than
    // in a file: `run:` is empty and `code:` holds it. The RUNTIME writes it
    // out at call time (script-tools.ts) and has always worked; the tester
    // only ever looked for a file, so the Test button failed for every one
    // of them while the same tool ran fine in a flow — which is the worst
    // possible way round, since that button is where a developer goes to
    // find out whether their work is broken.
    //
    // Materialised the same way and in the same place a call would, so the
    // test runs the identical program from the identical directory.
    const inlineCode = typeof def.spec.code === "string" ? def.spec.code : "";
    const inline = !run && !!inlineCode;
    if (inline && !caller) {
      // Nowhere to stand: the file would land at the workspace root, which
      // is not where a run puts it and not somewhere a deploy diff should
      // find it. Say what is missing instead.
      return done({
        ok: false, transport: "script", missingSecrets: [],
        summary: "no agent to test it from",
        detail: "This tool carries its code inline and is materialised inside the calling agent's folder. Grant it to an agent (tools:) and test again.",
      });
    }
    if (inline) {
      const ext = typeof def.spec.codeExt === "string" ? def.spec.codeExt : ".mjs";
      const codeDir = path.join(cwd, ".tool-code");
      try {
        fs.mkdirSync(codeDir, { recursive: true });
        fs.writeFileSync(path.join(codeDir, `${def.name}${ext}`), inlineCode, { mode: 0o755 });
        run = `.tool-code/${def.name}${ext}`;
      } catch (err) {
        return done({
          ok: false, transport: "script", missingSecrets: [],
          summary: "its inline code could not be written",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // A materialised file was just written into cwd, so it resolves from
    // there. A declared `run:` keeps resolving exactly as it always has.
    const file = resolveRunPath(inline ? cwd : path.join(dir, "agents", "_probe"), run, libraryDir(tenant, "scripts"));

    if (!fs.existsSync(file)) {
      return done({
        ok: false, transport: "script", missingSecrets: [],
        summary: `no such script: ${run}`,
        detail: `looked for ${file}\n\nThis is the commonest way to get a tool that silently never loads.`,
      });
    }

    // The tool's own secrets, and the calling agent's `secrets:` — a run
    // hands a script both. Testing gbp_read (whose agent, not the tool,
    // declares GBP_OAUTH) said "GBP_OAUTH is not set" while every run of the
    // same call worked (9 Oct 2026). Only an agent that grants the tool: the
    // agents[0] stand-in above is there for its depth, not its keys.
    const own = Array.isArray(def.spec.secrets) ? def.spec.secrets.map(String) : [];
    const granting = caller && caller.ownTools.includes(def.name) ? caller.secrets : [];
    const names = [...new Set([...own, ...granting])];
    const { env: stored, missing } = resolveSecrets(tenant, names, workspace);
    const live = await liveSecrets(stored, { tenant, workspace });
    if ("error" in live) {
      return done({ ok: false, transport: "script", missingSecrets: missing, summary: "a secret could not be refreshed", detail: live.error });
    }
    const env = live.env;
    // The runtime's own choice of interpreter, not a second table beside it.
    const interpreter =
      typeof def.spec.interpreter === "string" ? def.spec.interpreter : undefined;

    // Declared args become long flags, exactly as the runtime passes them.
    const declared = def.spec.args && typeof def.spec.args === "object"
      ? Object.keys(def.spec.args as Record<string, unknown>)
      : [];
    const flags: string[] = [];
    for (const [k, v] of Object.entries(input.args ?? {})) {
      if (v !== "" && /^[a-z][a-z0-9_]*$/i.test(k)) flags.push(`--${k}`, v);
    }

    // The tool's own dependencies, built (or reused) the way a run builds
    // them. Without this a tool declaring `runtime: { packages: [requests] }`
    // ran fine in a flow and failed the Test button with "no module named
    // requests" — the one place a developer goes to find out if it works.
    const toolRuntime = prepareRuntime(tenant, parseRuntime(def.spec.runtime));
    if (toolRuntime.error) {
      return done({
        ok: false, transport: "script", missingSecrets: missing,
        summary: "its runtime could not be built",
        detail: [toolRuntime.error, ...toolRuntime.log].join("\n"),
      });
    }
    const { cmd, args } = commandFor(
      { interpreter, run: run, name: "", description: "", args: {} },
      file,
      toolRuntime.interpreters,
    );
    // The `workspace` link a step holds, held for the test too — a tool
    // whose code says `workspace/state/x` found nothing here while the same
    // call worked in a flow. Only from an agent's folder: at the workspace
    // root there is no depth for it to stand at (the note below says so).
    const link = caller ? linkWorkspace(cwd, dir) : null;
    let ran: Awaited<ReturnType<typeof runOnce>>;
    try {
      ran = await runOnce(cmd, [...args, ...flags], cwd, workspaceLinkEnv({
        ...hostSafeBaseEnv(),
        ...toolRuntime.env,
        ...env,
      }, cwd));
    } finally {
      link?.release();
      // A private build (a concurrent one was wedged) is this test's alone.
      toolRuntime.dispose?.();
    }
    const { code, out } = ran;

    // A script that needs arguments and got none has not failed — it has not
    // been tested. Saying "exited 2" would send someone looking for a bug.
    const untested = code !== 0 && declared.length > 0 && flags.length === 0;

    return done({
      ok: code === 0,
      transport: "script",
      missingSecrets: missing,
      summary: untested
        ? `needs ${declared.map((a) => `--${a}`).join(", ")} — fill them in and test again`
        : code === 0 ? "exited 0" : `exited ${code ?? "with an error"}`,
      detail: clip(
        (caller
          ? `ran from agents/${caller.name}/, where a run runs\n\n`
          : `ran from the project root — there is no agent to stand in for, so a script that reaches workspace/ or ../../ will not find the project there\n\n`) +
          (out || "(no output)"),
      ),
    });
  }

  // ---- mcp: start the server and complete a handshake ----
  const spec = def.spec;
  if (spec.url) {
    // A remote server: the honest check we can make without a full client is
    // that the endpoint answers.
    try {
      // Through the platform's guard, as the http probe is; only the status is read.
      const res = await fetchUntrusted(spec.url, { signal: AbortSignal.timeout(TIMEOUT_MS) }, { sameOrigin: true });
      await res.body?.cancel().catch(() => {});
      return done({
        ok: res.ok,
        transport: "mcp",
        missingSecrets: [],
        summary: `${spec.url} → ${res.status} ${res.statusText}`,
        detail: "Endpoint reachable. This does not verify the MCP handshake — only a local (command) server is started and spoken to.",
      });
    } catch (err) {
      return done({
        ok: false, transport: "mcp", missingSecrets: [],
        summary: err instanceof Error ? err.message : String(err),
        detail: "",
      });
    }
  }

  if (!spec.command) {
    return done({
      ok: false, transport: "mcp", missingSecrets: [],
      summary: "no command: or url: — this tool cannot load",
      detail: "",
    });
  }
  const refusedMcp = hostCodeRefusal("mcp");
  if (refusedMcp) return done(refusedMcp);

  const named = Object.entries(spec.env ?? {})
    .map(([, v]) => String(v).match(/^\$\{([A-Z0-9_]+)\}$/)?.[1])
    .filter((n): n is string => Boolean(n));
  const { env: stored, missing } = resolveSecrets(tenant, named, workspace);
  const live = await liveSecrets(stored, { tenant, workspace });
  if ("error" in live) {
    return done({ ok: false, transport: "mcp", missingSecrets: missing, summary: "a secret could not be refreshed", detail: live.error });
  }
  const env = live.env;
  const childEnv: NodeJS.ProcessEnv = { ...hostSafeBaseEnv() };
  for (const [k, v] of Object.entries(spec.env ?? {})) childEnv[k] = substitute(String(v), env);

  const handshake = await mcpHandshake(spec.command, spec.args ?? [], childEnv);
  return done({
    ok: handshake.ok,
    transport: "mcp",
    missingSecrets: missing,
    summary: handshake.summary,
    detail: clip(handshake.detail),
  });
}

/** Run a command to completion, capturing both streams together. */
function runOnce(
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    let out = "";
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ code: null, out: err instanceof Error ? err.message : String(err) });
      return;
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
    child.stdout?.on("data", (d) => (out += d));
    child.stderr?.on("data", (d) => (out += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, out: `${out}${err.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

/**
 * Start a stdio MCP server and complete `initialize` + `tools/list`.
 *
 * This is the whole point of testing an MCP tool: "the binary exists" tells you
 * nothing, and the failure people actually hit is a server that starts and then
 * exposes nothing useful.
 */
function mcpHandshake(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; summary: string; detail: string }> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      resolve({ ok: false, summary: `could not start ${command}`, detail: String(err), });
      return;
    }

    let buf = "";
    let stderr = "";
    let settled = false;
    const finish = (r: { ok: boolean; summary: string; detail: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      resolve(r);
    };

    const timer = setTimeout(
      () => finish({
        ok: false,
        summary: "the server did not answer in time",
        detail: stderr || "No response to initialize within 15s.",
      }),
      TIMEOUT_MS,
    );

    const send = (msg: unknown) => child.stdin?.write(`${JSON.stringify(msg)}\n`);

    child.on("error", (err) =>
      finish({ ok: false, summary: `could not start ${command}`, detail: err.message }));
    child.stderr?.on("data", (d) => (stderr += d));

    child.stdout?.on("data", (d) => {
      buf += d;
      // One JSON-RPC message per line.
      for (const line of buf.split("\n").slice(0, -1)) {
        if (!line.trim()) continue;
        let msg: { id?: number; result?: { tools?: { name: string }[] }; error?: { message?: string } };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.error) {
          finish({ ok: false, summary: msg.error.message ?? "the server returned an error", detail: line });
          return;
        }
        if (msg.id === 1) {
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        } else if (msg.id === 2) {
          const tools = msg.result?.tools ?? [];
          finish({
            ok: true,
            summary: `connected — ${tools.length} tool${tools.length === 1 ? "" : "s"}`,
            detail: tools.map((t) => `• ${t.name}`).join("\n") || "The server exposes no tools.",
          });
          return;
        }
      }
      buf = buf.slice(buf.lastIndexOf("\n") + 1);
    });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "foldrun-tool-test", version: "0.1.0" },
      },
    });
  });
}

/** The one operation a GraphQL tool test sends, or why it cannot pick one. */
function pickOperation(
  ops: GraphqlOperation[],
  input: ToolTestInput,
): { op: GraphqlOperation; variables: Record<string, unknown> } | { summary: string; detail: string } {
  const listed = ops.map((o) => `${o.kind} ${o.name}(${o.variables.map((v) => `$${v.name}: ${v.type}`).join(", ")})`).join("\n");
  const given = input.args ?? {};
  const fits = (o: GraphqlOperation) => o.variables.every((v) => !v.required || given[v.name] !== undefined);
  let op: GraphqlOperation | undefined;
  if (input.operation) {
    op = ops.find((o) => o.name === input.operation);
    if (!op) return { summary: `no operation "${input.operation}" in this tool`, detail: `operations:\n${listed}` };
  } else {
    op = ops.find((o) => o.kind === "query" && fits(o));
    if (!op) {
      const queries = ops.filter((o) => o.kind === "query");
      return queries.length
        ? { summary: `every query needs variables; name one and give them, like ${queries[0].name} ${queries[0].variables.filter((v) => v.required).map((v) => `${v.name}=…`).join(" ")}`, detail: `operations:\n${listed}` }
        : { summary: "the tool lists no query, and a test never sends a mutation: it would change something", detail: `operations:\n${listed}` };
    }
  }
  // A test is a read. A mutation the file lists runs in a step, never here.
  if (op.kind === "mutation") {
    return { summary: `${op.name} is a mutation, and a test never sends one: it would change something`, detail: `operations:\n${listed}` };
  }
  const unknown = Object.keys(given).filter((k) => !op.variables.some((v) => v.name === k));
  if (unknown.length) {
    return { summary: `${unknown.join(", ")} ${unknown.length === 1 ? "is not a variable" : "are not variables"} of ${op.name}`, detail: `operations:\n${listed}` };
  }
  const missing = op.variables.filter((v) => v.required && given[v.name] === undefined).map((v) => v.name);
  if (missing.length) return { summary: `${op.name} needs ${missing.join(", ")}`, detail: `operations:\n${listed}` };
  const variables: Record<string, unknown> = {};
  for (const v of op.variables) if (given[v.name] !== undefined) variables[v.name] = coerceVariable(v.type, given[v.name]);
  return { op, variables };
}

/** Every string inside a recipe's JSON (redactionsFor applies its own floor). */
function recipeStrings(value: string): string[] {
  const at = value.indexOf(" ");
  let parsed: unknown;
  try {
    parsed = JSON.parse(value.slice(at + 1));
  } catch {
    return [];
  }
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === "string") {
      if (v.trim()) out.push(v);
    } else if (v && typeof v === "object") for (const x of Object.values(v)) walk(x);
  };
  walk(parsed);
  return out;
}

/** `data.__typename` of a `{ __typename }` answer: the proof the endpoint
 *  answered GraphQL, not a page or an empty object. */
function typenameOf(text: string): string | null {
  try {
    const t = (JSON.parse(text) as { data?: { __typename?: unknown } }).data?.__typename;
    return typeof t === "string" && t ? t : null;
  } catch {
    return null;
  }
}

/**
 * Secrets bound to sites, sent from the tester over plain http: a run's egress
 * proxy fills a bound secret only over https (egress.ts addGrant), so the
 * tester must not send one in clear either (Codex r1, FOL-679).
 */
function boundOverPlainHttp(bound: Record<string, string[]>, url: URL): string[] {
  return url.protocol === "https:" ? [] : Object.keys(bound);
}

/** What came back, with every secret the tool was sent masked: an endpoint
 *  that echoes a header must not hand the key to whoever pressed Test. */
function scrubber(env: Record<string, string>, names: readonly string[]): (text: string) => string {
  const values: Record<string, string> = {};
  for (const n of names.filter((n) => n in env)) {
    values[n] = env[n];
    // A stored recipe (@oauth2 {…}: a refresh token, a client secret) is
    // masked field by field too: a token endpoint's error may echo one of
    // them alone (Codex r4).
    if (isRecipeValue(env[n])) recipeStrings(env[n]).forEach((v, i) => (values[`${n}#${i}`] = v));
  }
  // One entry at a time: a field that happens to start like a recipe
  // (`@api …`) and does not parse must not throw while an error is shown.
  const red = Object.entries(values).flatMap(([name, v]) => {
    const n = name.replace(/#\d+$/, "");
    // Also as a JSON body escapes it and a form post (a token request)
    // encodes it: a token endpoint's error echoes what it was sent.
    const extra = (x: string) => [JSON.stringify(x).slice(1, -1), new URLSearchParams({ x }).toString().slice(2)];
    try {
      const out = redactionsFor({ [n]: v });
      return out.length ? [...out, ...extra(v).map((x) => [x, n] as [string, string])] : out;
    } catch {
      // A field that starts like a recipe and does not parse: masked as a
      // literal secret, raw and in every encoded form.
      return v.trim() ? [v, ...extra(v), ...encodedForms(v)].map((x) => [x, n] as [string, string]) : [];
    }
  })
    .filter(([x], i, all) => all.findIndex(([y]) => y === x) === i)
    .sort((x, y) => y[0].length - x[0].length); // longest first, as redactionsFor orders them
  return (text) => (red.length ? scrubWith(red, text) : text);
}

/**
 * A GraphQL tool, exercised as a run would call it: the same endpoint,
 * headers and persisted-query handshake, sent from here through the
 * platform's guard. A named query when the tool lists operations (never a
 * mutation), the schema by introspection when it does not.
 */
async function testGraphql(
  tenant: string,
  workspace: string,
  api: ApiSpec & { graphql: GraphqlSpec },
  input: ToolTestInput,
): Promise<Omit<ToolTestResult, "ms">> {
  const transport = "http" as const;
  const needed = secretsUsedByApi(api);
  const { env: stored, missing } = resolveSecrets(tenant, needed, workspace);
  const fail = (summary: string, detail = ""): Omit<ToolTestResult, "ms"> => ({ ok: false, transport, missingSecrets: missing, summary, detail });
  const live = await liveSecrets(stored, { tenant, workspace });
  if ("error" in live) return fail("a secret could not be refreshed", scrubber(stored, needed)(live.error));
  const env = live.env;

  let url: URL;
  try {
    url = new URL(api.base);
  } catch {
    return fail(`url: ${api.base} is not a URL`);
  }
  // A bound secret goes only to its sites, here as in a run (see the http
  // branch above for why the tester must ask).
  const bound = secretSites(tenant, needed, workspace);
  const offSite = Object.entries(bound).filter(([, sites]) => !sites.some((site) => siteCovers(site, url.hostname))).map(([n]) => n);
  if (offSite.length) {
    return fail(
      `${offSite.join(", ")} ${offSite.length === 1 ? "is" : "are"} bound to other sites than ${url.hostname} — not sent`,
      offSite.map((n) => `${n}: ${bound[n].join(", ")}`).join("\n"),
    );
  }
  const clear = boundOverPlainHttp(bound, url);
  if (clear.length) return fail(`${clear.join(", ")} ${clear.length === 1 ? "is" : "are"} bound to sites and go only over https — ${url.protocol}// not sent`);
  const scrub = scrubber(env, needed);

  const { specs, warnings } = attachGraphql([api]);
  const ops = specs[0].graphql.operations ?? [];
  let call: { document: string; operationName?: string; variables?: Record<string, unknown> };
  let label: string;
  if (api.graphql.listed) {
    if (!ops.length) return fail("its operations: list resolved no operations, so a run gets no tools from it", warnings.join("\n"));
    const picked = pickOperation(ops, input);
    if ("summary" in picked) return fail(picked.summary, picked.detail);
    call = { document: picked.op.document, operationName: picked.op.name, variables: picked.variables };
    label = `query ${picked.op.name}`;
  } else {
    if (input.operation) return fail("this tool lists no operations: its test reads the schema, as its schema tool does");
    call = { document: introspectionQuery(), operationName: "IntrospectionQuery" };
    label = "schema";
  }

  for (const [k, v] of Object.entries(api.query)) url.searchParams.set(k, substitute(v, env));
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(api.headers)) headers[k] = substitute(v, env);
  Object.assign(headers, GRAPHQL_HEADERS);
  let sends = 0;
  const send = async (body: string): Promise<SentAnswer> => {
    sends++;
    const res = await fetchUntrusted(url.href, { method: "POST", headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) }, { sameOrigin: true });
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      if (!(err instanceof ResponseTooLarge)) throw err;
      text = `(the answer was larger than ${MAX_BYTES / (1024 * 1024)} MiB — not shown)`;
    }
    return { status: res.status, statusText: res.statusText, ok: res.ok, text };
  };

  try {
    const answer = await graphqlExchange(send, call, api.graphql.persisted);
    // A 200 that is no GraphQL answer (a login page) is not a working tool.
    const notAnswer = answer.ok ? notGraphqlAnswer(answer.text) : null;
    let errored = !answer.ok || !!notAnswer || failedAnswer(answer.text);
    const via = sends > 1 ? ` (${sends} sends: persisted query)` : "";
    let summary = `${label} → ${answer.status} ${answer.statusText}${via}`;
    let detail = answer.text;
    if (!errored && label === "schema") {
      // The schema tool fails on an answer it cannot read as a schema, so
      // the test does too.
      const sdl = schemaText(answer.text);
      if (sdl && "sdl" in sdl) {
        const types = (sdl.sdl.match(/^(type|input|enum|interface|union|scalar) /gm) ?? []).length;
        summary = `schema read → ${types} types${via}`;
        detail = sdl.sdl;
      } else {
        errored = true;
        summary += ` — ${sdl ? sdl.error : "the answer holds no schema"}`;
      }
    }
    if (notAnswer) summary += ` — ${notAnswer}`;
    else if (errored) {
      const first = firstError(answer.text);
      if (first) summary += ` — ${first}`;
    }
    // A server that turned introspection off still answers queries: say
    // that the endpoint and its credentials work, and that the schema tool
    // will not (a GraphQL error answer, not a refused request).
    if (errored && label === "schema" && answer.status < 500 && answer.status !== 401 && answer.status !== 403 && firstError(answer.text)) {
      const probe = await send(JSON.stringify({ query: "query { __typename }" }));
      if (probe.ok && !notGraphqlAnswer(probe.text) && typenameOf(probe.text) !== null) {
        return {
          ok: missing.length === 0,
          transport,
          missingSecrets: missing,
          summary: scrub(`query { __typename } → ${probe.status}, but introspection is refused (${firstError(answer.text)}) — the schema tool will not work; list operations: instead`),
          detail: clip(scrub(answer.text)),
        };
      }
    }
    return {
      ok: !errored && missing.length === 0,
      transport,
      missingSecrets: missing,
      summary: scrub(missing.length ? `${summary}, but sent without ${missing.join(", ")}` : summary),
      detail: clip(scrub(detail)),
    };
  } catch (err) {
    return fail(scrub(err instanceof Error ? err.message : String(err)), missing.length ? `unset secrets: ${missing.join(", ")}` : "");
  }
}
