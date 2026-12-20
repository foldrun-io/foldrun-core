// A step's memory watchdog, inside its sandbox (Linux, a container with a memory limit). One command that grows
// without end used to fill the whole sandbox, and the kernel's OOM killer then chose its victim: often the model
// process, or, where the kubelet sets memory.oom.group (Kubernetes 1.28+ on cgroup v2), every process in the
// container at once. Either way the step was lost, with no word on why. Claude Code's own per-command limit
// (CLAUDE_CODE_TOOL_MEMORY_LIMIT) needs a writable cgroup, which a container does not have (command-limits.ts).
//
// So the step watches for itself: four times a second (twenty once past 80%) it reads the sandbox's working set (memory in use less the
// page cache the kernel can drop, as the kubelet counts it), and when that passes 90% of the limit it stops the
// largest command — the biggest tree of processes started below the loop, never the loop itself or the model
// process — with TERM, then KILL two seconds on. The command's own result then says it was killed, and the step
// goes on. Sampled, like koder's watchdog on a laptop: a burst between two samples is not caught.

import { closeSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { cgroupDirs, type Read } from "./command-limits.ts";

export interface ProcRow {
  pid: number;
  ppid: number;
  /** Resident memory, bytes. */
  rss: number;
  /** argv[0], to know the model process by. */
  argv0: string;
  /** The whole command line, to know a tool server by (`spare`). */
  args?: string[];
  /** The command line was longer than what was read (4 KiB, 16 arguments): `args` is only its beginning. */
  cut?: boolean;
  /** The real user id it runs as: only the step's own user's processes are its commands (Codex: the container's
   *  root-owned helpers are adopted by pid 1 too). Absent: not known, not checked. */
  uid?: number;
  /** When it started (clock ticks since boot, /proc/<pid>/stat field 22): with the pid, who it is — a pid freed
   *  and taken again by another process has another start. */
  start: number;
}

export interface WatchdogIo {
  /** A process's start now, to check it is still the one sampled before it is signalled (default: from /proc). */
  startOf?(pid: number): number | null;
  /** The sandbox's working set and its limit, bytes; null when either cannot be read. */
  memory(): { used: number; limit: number } | null;
  /** Every process this sandbox can see. */
  procs(): ProcRow[];
  kill(pid: number, signal: NodeJS.Signals): void;
}

/** The share of the limit at which the largest command is stopped. */
export const STOP_AT = 0.9;
/** While a command is given its TERM grace: past this share, KILL goes out at once (Codex: a command that keeps
 *  allocating after TERM would fill the rest before the grace ran out). */
export const KILL_AT = 0.97;
const KILL_AFTER_MS = 2000;
/** How often the memory is read: three small files, so four times a second costs nothing, and a command growing
 *  ~200 MB/s still meets a sample inside the last 10% of a 2 GiB sandbox. The process table is read only when over. */
const SAMPLE_MS = 250;
/** …and twenty times a second once it is past CLOSE_AT, or a command is in its TERM grace: in a small sandbox the
 *  last few percent go in a fraction of a second (measured: 512 MiB at ~200 MB/s, the kernel killed a command that
 *  ignored TERM between two 250 ms samples). */
const CLOSE_MS = 50;
export const CLOSE_AT = 0.8;

const readOr: Read = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

/**
 * The working set and the limit, at the cgroup nearest its limit — this process's own or one above it (Codex: the
 * leaf may say max where its parent holds the container's limit). Working set: v2 memory.current less
 * inactive_file, v1 usage less total_inactive_file. Null when no limit is found, or that cgroup's memory.stat cannot
 * say how much is cache: counting cache as used would stop commands the kernel would have made room for.
 */
// Observation can report raw usage even where memory.stat is unavailable.
// Only the working set is ever used to stop commands.
export function cgroupMemory(read: Read = readOr, measure: "working" | "raw" = "working"): { used: number; limit: number } | null {
  const v2 = read("/sys/fs/cgroup/cgroup.controllers") !== null;
  const base = v2 ? "/sys/fs/cgroup" : "/sys/fs/cgroup/memory";
  // Every level with a limit is read, and the one nearest its own limit is the one that counts (Codex: a 2 GiB
  // parent shared with others can be fuller than this step's 1 GiB leaf).
  let best: { used: number; limit: number } | null = null;
  for (const d of cgroupDirs(read, v2 ? null : "memory")) {
    const dir = `${base}${d}`;
    const limit = Number((read(`${dir}/${v2 ? "memory.max" : "memory.limit_in_bytes"}`) ?? "").trim());
    if (!(limit > 0 && limit < 2 ** 50)) continue;
    const usageRaw = read(`${dir}/${v2 ? "memory.current" : "memory.usage_in_bytes"}`)?.trim();
    // Unreadable is no sample, never zero (Codex): a level that cannot say is skipped, an ancestor may still.
    if (!usageRaw) continue;
    const usage = Number(usageRaw);
    const inactive = measure === "raw" ? "0" : new RegExp(`^${v2 ? "inactive_file" : "total_inactive_file"} (\\d+)$`, "m").exec(read(`${dir}/memory.stat`) ?? "")?.[1];
    if (!Number.isSafeInteger(usage) || usage < 0 || inactive === undefined) continue;
    const used = Math.max(0, usage - Number(inactive));
    if (!best || used / limit > best.used / best.limit) best = { used, limit };
  }
  return best;
}

/** The first `max` bytes of a file, or null (Codex: a full command line of every process, read when the sandbox is
 *  already nearly full, can be megabytes; the head names the program and its first arguments). */
function readHead(file: string, max = 4096): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(max);
    const n = readSync(fd, buf, 0, max, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** When a process started (stat field 22), to know it is still the one sampled; null when it is gone. */
export function startOf(pid: number, read: Read = readOr): number | null {
  const stat = read(`/proc/${pid}/stat`);
  if (!stat) return null;
  const n = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
  return Number.isFinite(n) ? n : null;
}

/** Every process in /proc: its parent, resident memory and argv[0]. A process gone mid-read is left out. */
export function procTable(read: Read = readOr, list: () => string[] = () => readdirSync("/proc"), head: Read = (f) => (read === readOr ? readHead(f) : read(f))): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const name of list()) {
    if (!/^\d+$/.test(name)) continue;
    const status = read(`/proc/${name}/status`);
    if (!status) continue;
    const ppid = Number(/^PPid:\s+(\d+)/m.exec(status)?.[1]);
    const rssKb = Number(/^VmRSS:\s+(\d+)\s+kB/m.exec(status)?.[1] ?? 0);
    const uid = Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]);
    // An exited child not yet reaped (Z) or a dying one (X) holds no memory to free (Codex): never a candidate.
    if (/^State:\s+[ZX]/m.test(status)) continue;
    const raw = head(`/proc/${name}/cmdline`) ?? "";
    const all = raw.split("\0").filter((x, i, a) => x !== "" || i < a.length - 1);
    const args = all.slice(0, 16);
    const cut = all.length > 16 || Buffer.byteLength(raw) >= 4096;
    const argv0 = args[0] ?? "";
    // stat's fields after the name in parentheses (which may hold spaces): state is field 3, starttime field 22.
    const stat = read(`/proc/${name}/stat`) ?? "";
    const start = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
    if (Number.isFinite(ppid)) rows.push({ pid: Number(name), ppid, rss: rssKb * 1024, argv0, args, ...(cut ? { cut: true } : {}), start: Number.isFinite(start) ? start : 0, ...(Number.isFinite(uid) ? { uid } : {}) });
  }
  return rows;
}

/** The model process the SDK starts: Claude Code's binary, by its name. */
export function isModelProcess(argv0: string): boolean {
  const base = argv0.split("/").pop() ?? "";
  return base === "claude" || /claude-agent-sdk/.test(argv0);
}

export interface CommandTree {
  root: number;
  rootStart: number;
  members: ProcRow[];
  rss: number;
  argv0: string;
}

/** A process and everything below it, leaving out a spared process and all below it (a tool server and its own). */
function treeOf(root: ProcRow, kids: Map<number, ProcRow[]>, spare: (r: ProcRow) => boolean = () => false): ProcRow[] {
  const out: ProcRow[] = [];
  const seen = new Set<number>();
  const walk = (r: ProcRow) => {
    if (seen.has(r.pid) || spare(r)) return;
    seen.add(r.pid);
    out.push(r);
    for (const c of kids.get(r.pid) ?? []) walk(c);
  };
  walk(root);
  return out;
}

/** Who is in a command now: its root's tree as the table stands (a worker started during its TERM included), and
 *  every earlier member still there as the same process (same pid and start). Never a pid now someone else's. */
export function membersNow(tree: CommandTree, rows: ProcRow[], spare: (r: ProcRow) => boolean = () => false, uid?: number): number[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const kids = new Map<number, ProcRow[]>();
  for (const r of rows) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r]);
  const out = new Set<number>();
  const root = byPid.get(tree.root);
  if (root && root.start === tree.rootStart) for (const r of treeOf(root, kids, spare)) out.add(r.pid);
  for (const m of tree.members) {
    const now = byPid.get(m.pid);
    if (now && now.start === m.start) for (const r of treeOf(now, kids, spare)) out.add(r.pid);
  }
  // The same owner check as the TERM's (Codex): a helper of another user below the command is never killed.
  return [...out].filter((pid) => {
    const r = byPid.get(pid);
    return uid === undefined || r?.uid === undefined || r.uid === uid;
  });
}

/**
 * The commands that may be stopped, largest first: each a tree of processes whose root is a child of the loop
 * (`self`) or of a model process that is the loop's child — never the loop, a model process, or anything above them.
 */
export function commandTrees(rows: ProcRow[], self: number, spare: (r: ProcRow) => boolean = () => false, uid?: number): CommandTree[] {
  const kids = new Map<number, ProcRow[]>();
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  for (const r of rows) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r]);
  const keepers = new Set([self, ...(kids.get(self) ?? []).filter((r) => isModelProcess(r.argv0)).map((r) => r.pid)]);
  // The loop and everything above it: never a command.
  const above = new Set<number>();
  for (let p = byPid.get(self)?.ppid; p !== undefined && p > 0 && !above.has(p); p = byPid.get(p)?.ppid) above.add(p);
  // A background worker whose shell has exited is adopted by the container's init (pid 1) — still a command of the
  // step's (Codex). Inside a run container nothing else runs beside the loop, so pid 1's other children count.
  const parents = [...keepers, ...(self !== 1 ? [1] : [])];
  const trees: CommandTree[] = [];
  for (const k of parents) {
    for (const root of kids.get(k) ?? []) {
      if (keepers.has(root.pid) || above.has(root.pid) || root.pid === self || spare(root)) continue;
      if (uid !== undefined && root.uid !== undefined && root.uid !== uid) continue;
      const members = treeOf(root, kids, spare).filter((r) => uid === undefined || r.uid === undefined || r.uid === uid);
      trees.push({ root: root.pid, rootStart: root.start, members, rss: members.reduce((n, r) => n + r.rss, 0), argv0: root.argv0 });
    }
  }
  return trees.filter((t) => t.rss > 0).sort((a, b) => b.rss - a.rss);
}

export interface StopNote {
  command: string;
  usedBytes: number;
  limitBytes: number;
}

/** Start watching; the returned function stops it. Nothing happens where the memory cannot be read. */
export function startStepWatchdog(o: {
  onStop: (n: StopNote) => void;
  io?: WatchdogIo;
  self?: number;
  everyMs?: number;
  killAfterMs?: number;
  /** Processes never stopped: the step's own stdio MCP servers, its tools' transport (Codex). */
  spare?: (r: ProcRow) => boolean;
  /** Whose processes may be stopped (default this process's real uid). */
  uid?: number;
  /** Hold the event loop open (the watchdog's own thread); on the step's loop it never holds the step. */
  keepAlive?: boolean;
}): () => void {
  const io: WatchdogIo = o.io ?? { memory: () => cgroupMemory(), procs: () => procTable(), startOf: (pid) => startOf(pid), kill: (pid, sig) => process.kill(pid, sig) };
  const self = o.self ?? process.pid;
  const uid = o.uid !== undefined ? o.uid : typeof process.getuid === "function" ? process.getuid() : undefined;
  // The command being stopped, one at a time: memory it held takes a moment to come back, and the next sample would
  // otherwise stop the next command too. Another is chosen only once this one's KILL has gone out.
  // A KILLed one is waited for too, until its processes have left /proc (review: tearing down GBs is not instant, and
  // the next sample would otherwise pick a second command while the first one's memory is still coming back).
  let victim: { tree: CommandTree; killAt: number; killed?: boolean } | null = null;
  // Each process is checked again right before its signal (Codex): a pid freed and taken while /proc was read is
  // left alone. Where the io cannot say (a test's), the sampled pid is used.
  const sendRows = (rows: ProcRow[], sig: NodeJS.Signals) => send(rows.filter((x) => (io.startOf ? io.startOf(x.pid) === x.start : true)).map((x) => x.pid), sig);
  const send = (pids: number[], sig: NodeJS.Signals) => {
    for (const pid of pids) {
      try {
        io.kill(pid, sig);
      } catch {
        /* gone already */
      }
    }
  };
  /** One sample; says whether the next should come soon (close to the limit, or a command in its grace). */
  const tick = (): boolean => {
    const m = io.memory();
    if (victim) {
      const left = membersNow(victim.tree, io.procs(), o.spare, uid);
      // Gone already on its TERM: no grace to wait out (Codex); another may be chosen in this same sample.
      if (!left.length) victim = null;
      // Still sampled through the grace (Codex): KILL at once past KILL_AT, else when the grace is over.
      else if (!victim.killed && Date.now() < victim.killAt && !(m && m.used >= m.limit * KILL_AT)) return true;
      else {
        send(left, "SIGKILL");
        victim.killed = true;
        return true;
      }
    }
    if (!m) return false;
    if (m.used < m.limit * STOP_AT) return m.used >= m.limit * CLOSE_AT;
    const tree = commandTrees(io.procs(), self, o.spare, uid)[0];
    if (!tree) return true;
    // Already past KILL_AT at the first sample over: no grace (Codex), the rest may go before the next sample.
    if (m.used >= m.limit * KILL_AT) {
      sendRows(tree.members, "SIGKILL");
      victim = { tree, killAt: 0, killed: true };
      o.onStop({ command: tree.argv0.split("/").pop() || String(tree.root), usedBytes: m.used, limitBytes: m.limit });
      return true;
    }
    sendRows(tree.members, "SIGTERM");
    victim = { tree, killAt: Date.now() + (o.killAfterMs ?? KILL_AFTER_MS) };
    o.onStop({ command: tree.argv0.split("/").pop() || String(tree.root), usedBytes: m.used, limitBytes: m.limit });
    return true;
  };
  const every = o.everyMs ?? SAMPLE_MS;
  let timer: NodeJS.Timeout | null = null;
  let ended = false;
  const loop = () => {
    let soon = false;
    try {
      soon = tick();
    } catch {
      /* a sample that fails is skipped, never the step */
    }
    if (ended) return;
    timer = setTimeout(loop, soon ? Math.min(CLOSE_MS, every) : every);
    if (!o.keepAlive) timer.unref();
  };
  timer = setTimeout(loop, every);
  if (!o.keepAlive) timer.unref();
  return () => {
    ended = true;
    if (timer) clearTimeout(timer);
    // A command already TERMed gets its KILL now: it was over the limit, and nothing watches it after this.
    if (victim) send(membersNow(victim.tree, io.procs(), o.spare, uid), "SIGKILL");
    victim = null;
  };
}

/** The step's stdio MCP servers as plain specs: only these can cross to the watchdog's thread (an in-process SDK
 *  server is an object, and is no process anyway). */
export function stdioSpecs(servers: Record<string, unknown>): { command: string; args: string[] }[] {
  const specs: { command: string; args: string[] }[] = [];
  for (const v of Object.values(servers ?? {})) {
    const c = (v ?? {}) as { type?: unknown; command?: unknown; args?: unknown };
    if ((c.type === undefined || c.type === "stdio") && typeof c.command === "string") specs.push({ command: c.command, args: Array.isArray(c.args) ? c.args.map(String) : [] });
  }
  return specs;
}

/**
 * A spare rule for the step's stdio MCP servers. /proc's command line need not repeat the config (Codex): a shebang
 * script runs as `<interpreter> <script> <args…>`, and `npx -y pkg` as `npm exec pkg`. So a process is a server when
 * - its file name is the command's and its args are exactly the config's; or
 * - the command is a script path (has a /) and comes second, after its interpreter, followed by exactly the args; or
 * - the command is a launcher (npx, npm, pnpm, bunx, uvx, pipx) and its package — the first argument that is not a
 *   flag — is an argument of its own, ends a path, or is a word of `npm exec …`.
 * Never by an incidental argument such as a port number. treeOf leaves a spared process's subtree out with it, so
 * the server a launcher starts below itself is spared too.
 */
export function mcpSpare(servers: Record<string, unknown> | { command: string; args: string[] }[]): (r: ProcRow) => boolean {
  const specs = Array.isArray(servers) ? servers : stdioSpecs(servers);
  if (!specs.length) return () => false;
  const base = (x: string) => x.split("/").pop() ?? x;
  const LAUNCHERS = new Set(["npx", "npm", "pnpm", "bunx", "uvx", "uv", "pipx", "yarn"]);
  return (r) => {
    const line = r.args ?? [r.argv0];
    // A command line read only in part (review: a long one) matches when what was read begins the config's.
    const same = (a: string[], b: string[]) =>
      r.cut ? a.length <= b.length && a.every((x, i) => x === b[i] || (i === a.length - 1 && b[i].startsWith(x))) : a.length === b.length && a.every((x, i) => x === b[i]);
    return specs.some((sp) => {
      if (base(line[0] ?? "") === base(sp.command) && same(line.slice(1), sp.args)) return true;
      // A script run by its interpreter: named by path, or by a bare name PATH resolved (a console script).
      if ((line[1] === sp.command || (!sp.command.includes("/") && base(line[1] ?? "") === sp.command)) && same(line.slice(2), sp.args)) return true;
      if (!LAUNCHERS.has(base(sp.command))) return false;
      const pkg = sp.args.find((a) => !a.startsWith("-") && !["exec", "dlx", "run", "tool", "x"].includes(a));
      if (!pkg) return false;
      // Only a launcher running it (Codex: never `npm install <pkg>`): npx itself, or npm's `npm exec <pkg>` title,
      // or node running npx's own script.
      const title = line[0] ?? "";
      if (/^(npm|pnpm|yarn) (exec|dlx)\b/.test(title)) return title.split(" ").includes(pkg);
      // uvx runs as `uv tool uvx <pkg>` and pipx as `python …/pipx run <pkg>` (review): the launcher may be second.
      const launcher =
        line.slice(0, 2).some((w) => base(w) === base(sp.command) || /\/npx-cli\.js$/.test(w)) ||
        (["uvx", "uv"].includes(base(sp.command)) && base(title) === "uv" && line[1] === "tool");
      return launcher && line.includes(pkg);
    });
  };
}

/**
 * The watchdog on a thread of its own, for the step (Codex): the step's loop can be blocked — the install tool runs
 * pip and npm with spawnSync — and a sampler on that loop would stop sampling exactly while an install grows. The
 * thread loads this same module, reads /proc and the cgroup itself and signals by pid; it only reports back.
 */
export function startStepWatchdogThread(o: {
  onStop: (n: StopNote) => void;
  mcpServers?: Record<string, unknown>;
  /** Told once the thread runs. */
  onReady?: () => void;
  /** Tests: the thread reads no memory, so it never signals anything. */
  idle?: boolean;
}): () => void {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  let worker: Worker;
  try {
    worker = new Worker(new URL(import.meta.url), { workerData: { foldrunStepWatchdog: { self: process.pid, uid, specs: stdioSpecs(o.mcpServers ?? {}), idle: o.idle === true } } });
  } catch {
    return () => {};
  }
  worker.unref();
  worker.on("message", (m: { stop?: StopNote; ready?: true }) => {
    if (m?.stop) o.onStop(m.stop);
    if (m?.ready) o.onReady?.();
  });
  worker.on("error", () => {});
  return () => {
    worker.postMessage("end");
    setTimeout(() => void worker.terminate(), 1000).unref();
  };
}

/** foldrun's own language servers (lsp.ts, for the Symbols tool): long-lived children of the loop, like its MCP
 *  servers, and as much a part of the step (review: tsserver can hold a GB). Known by the program in the first
 *  words of the command line, also inside the `sh -c` that starts them. */
const LANGUAGE_SERVERS = new Set(["typescript-language-server", "pyright-langserver", "gopls"]);
export function isLanguageServer(r: ProcRow): boolean {
  return (r.args ?? [r.argv0]).slice(0, 3).some((w) => w.split(/[\s/]+/).some((t) => LANGUAGE_SERVERS.has(t)));
}

if (!isMainThread && (workerData as { foldrunStepWatchdog?: unknown } | null)?.foldrunStepWatchdog) {
  const c = (workerData as { foldrunStepWatchdog: { self: number; uid?: number; specs: { command: string; args: string[] }[]; idle: boolean } }).foldrunStepWatchdog;
  const stop = startStepWatchdog({
    self: c.self,
    ...(c.uid !== undefined ? { uid: c.uid } : {}),
    spare: ((mcp) => (r: ProcRow) => mcp(r) || isLanguageServer(r))(mcpSpare(c.specs)),
    keepAlive: true,
    ...(c.idle ? { io: { memory: () => null, procs: () => [], kill: () => {} } } : {}),
    onStop: (n) => parentPort?.postMessage({ stop: n }),
  });
  parentPort?.postMessage({ ready: true });
  parentPort?.on("message", (m) => {
    if (m === "end") {
      stop();
      process.exit(0);
    }
  });
}
