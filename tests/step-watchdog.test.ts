// A step's memory watchdog (src/step-watchdog.ts): the working set as the kubelet counts it, the commands that may
// be stopped (never the loop or the model process), and TERM then KILL to the largest one only over 90%.

import { test } from "node:test";
import assert from "node:assert/strict";
import { cgroupMemory, procTable, commandTrees, membersNow, isModelProcess, startStepWatchdog, startStepWatchdogThread, mcpSpare, isLanguageServer, type ProcRow } from "../src/step-watchdog.ts";

const files = (m: Record<string, string>) => (f: string) => (f in m ? m[f] : null);

test("cgroupMemory: v2 and v1 working set (usage less inactive file cache), null without a limit", () => {
  assert.deepEqual(
    cgroupMemory(files({
      "/sys/fs/cgroup/cgroup.controllers": "memory",
      "/proc/self/cgroup": "0::/\n",
      "/sys/fs/cgroup/memory.max": "1073741824\n",
      "/sys/fs/cgroup/memory.current": "900000000\n",
      "/sys/fs/cgroup/memory.stat": "anon 500000000\ninactive_file 300000000\nactive_file 1\n",
    })),
    { used: 600_000_000, limit: 1_073_741_824 },
  );
  assert.deepEqual(
    cgroupMemory(files({
      "/proc/self/cgroup": "4:memory:/pod/c1\n",
      "/sys/fs/cgroup/memory/pod/c1/memory.limit_in_bytes": "2147483648",
      "/sys/fs/cgroup/memory/pod/c1/memory.usage_in_bytes": "1000",
      "/sys/fs/cgroup/memory/pod/c1/memory.stat": "total_inactive_file 400\n",
    })),
    { used: 600, limit: 2_147_483_648 },
  );
  assert.equal(cgroupMemory(files({ "/sys/fs/cgroup/cgroup.controllers": "", "/proc/self/cgroup": "0::/", "/sys/fs/cgroup/memory.max": "max", "/sys/fs/cgroup/memory.current": "5" })), null);
  // No memory.stat to say what is cache: no sample, rather than counting cache as used (Codex).
  assert.equal(cgroupMemory(files({ "/sys/fs/cgroup/cgroup.controllers": "", "/proc/self/cgroup": "0::/", "/sys/fs/cgroup/memory.max": "100", "/sys/fs/cgroup/memory.current": "5" })), null);
  assert.equal(cgroupMemory(files({})), null);
});

test("cgroupMemory reads the cgroup that holds the tightest limit: the parent's, when the leaf says max (Codex)", () => {
  assert.deepEqual(
    cgroupMemory(files({
      "/sys/fs/cgroup/cgroup.controllers": "memory",
      "/proc/self/cgroup": "0::/pod/step\n",
      "/sys/fs/cgroup/pod/step/memory.max": "max",
      "/sys/fs/cgroup/pod/memory.max": "1000",
      "/sys/fs/cgroup/pod/memory.current": "950",
      "/sys/fs/cgroup/pod/memory.stat": "inactive_file 50\n",
    })),
    { used: 900, limit: 1000 },
  );
});

test("procTable reads parent, resident memory and argv[0] from /proc, skipping what is gone", () => {
  const rows = procTable(
    files({
      "/proc/7/status": "Name:\tnode\nPPid:\t1\nVmRSS:\t  2048 kB\n",
      "/proc/7/cmdline": "/usr/bin/node\0runner.js\0",
      "/proc/7/stat": "7 (no de) S 1 7 7 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 4242 1000 10",
      "/proc/9/status": "Name:\tkthread\nPPid:\t2\n",
    }),
    () => ["7", "9", "8", "self", "meminfo"],
  );
  assert.deepEqual(rows, [
    { pid: 7, ppid: 1, rss: 2048 * 1024, argv0: "/usr/bin/node", args: ["/usr/bin/node", "runner.js"], start: 4242 },
    { pid: 9, ppid: 2, rss: 0, argv0: "", args: [], start: 0 },
  ]);
});

const row = (pid: number, ppid: number, mb: number, argv0 = "/bin/sh", start = pid * 10): ProcRow => ({ pid, ppid, rss: mb * 2 ** 20, argv0, start });

test("commandTrees: commands below the loop or its model process, largest first; never the loop or the model", () => {
  assert.ok(isModelProcess("/app/node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64/claude"));
  assert.ok(!isModelProcess("/usr/bin/node"));
  const rows = [
    row(1, 0, 1, "/sbin/tini"),
    row(10, 1, 200, "/usr/bin/node"), // the loop
    row(11, 10, 300, "/opt/sdk/claude"), // the model process: kept, however large
    row(20, 11, 50, "/bin/bash"), // a command of the SDK's…
    row(21, 20, 900, "/usr/bin/cc1plus"), // …whose child holds the memory
    row(30, 10, 100, "/bin/bash"), // a command of foldrun's own loop
    row(40, 1, 5000, "/usr/bin/worker"), // a background worker whose shell exited, adopted by init (Codex)
  ];
  const trees = commandTrees(rows, 10);
  assert.deepEqual(trees.map((t) => [t.root, t.members.map((r) => r.pid), Math.round(t.rss / 2 ** 20)]), [
    [40, [40], 5000],
    [20, [20, 21], 950],
    [30, [30], 100],
  ]);
  // The loop's own parent chain is never a command, even under pid 1.
  const nested = commandTrees([row(1, 0, 1, "/sbin/tini"), row(5, 1, 900, "/bin/sh"), row(10, 5, 1, "node"), row(30, 10, 10)], 10);
  assert.deepEqual(nested.map((t) => t.root), [30]);
});

test("membersNow: a worker started during the grace is in; a pid now another process's is not (Codex)", () => {
  const [tree] = commandTrees([row(10, 1, 1, "node"), row(20, 10, 100), row(21, 20, 100)], 10);
  // 21 ended and its pid went to an unrelated process (another start); 22 is a new worker of the command.
  const now = [row(10, 1, 1, "node"), row(20, 10, 100), row(21, 1, 5, "/usr/bin/other", 999), row(22, 20, 300)];
  assert.deepEqual(membersNow(tree, now).sort(), [20, 22]);
  // The root gone and its pid reused: nothing of it is killed.
  assert.deepEqual(membersNow(tree, [row(20, 1, 1, "x", 1)]), []);
});

test("startStepWatchdog: a command that keeps growing after TERM gets its KILL at 97%, not after the grace (Codex)", async () => {
  let used = 950;
  const sent: string[] = [];
  const stop = startStepWatchdog({
    self: 10, everyMs: 20, killAfterMs: 60_000,
    io: { memory: () => ({ used, limit: 1000 }), procs: () => [row(10, 1, 1, "node"), row(20, 10, 600)].filter((r) => !sent.includes(`SIGKILL:${r.pid}`)), kill: (pid, sig) => void sent.push(`${sig}:${pid}`) },
    onStop: () => {},
  });
  try {
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sent.join(), "SIGTERM:20");
    used = 980;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sent.join(), "SIGTERM:20,SIGKILL:20");
  } finally {
    stop();
  }
});

test("startStepWatchdog: under 90% nothing; over it, TERM then KILL to the largest command once, and a note", async () => {
  let used = 800;
  const sent: string[] = [];
  const notes: string[] = [];
  const stop = startStepWatchdog({
    self: 10,
    everyMs: 20,
    io: {
      memory: () => ({ used, limit: 1000 }),
      // A killed process leaves the table, as it leaves /proc.
      procs: () => [row(10, 1, 1, "node"), row(11, 10, 1, "/x/claude"), row(20, 11, 600, "/usr/bin/python3"), row(30, 10, 10)].filter((r) => !sent.includes(`SIGKILL:${r.pid}`)),
      kill: (pid, sig) => void sent.push(`${sig}:${pid}`),
    },
    onStop: (n) => void notes.push(`${n.command} ${n.usedBytes}/${n.limitBytes}`),
  });
  try {
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sent.length, 0, "under 90%: nothing");
    used = 950;
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual([...sent], ["SIGTERM:20"], "the largest command, and no other while it is being stopped");
    assert.deepEqual(notes, ["python3 950/1000"]);
    await new Promise((r) => setTimeout(r, 2100));
    assert.ok(sent.includes("SIGKILL:20"));
    // Still over after the KILL (a sample later): the next largest is chosen then, not before.
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(sent.includes("SIGTERM:30"));
    assert.ok(!sent.some((s) => /:(10|11)$/.test(s)), "never the loop or the model process");
  } finally {
    stop();
  }
});

test("mcpSpare: the step's stdio MCP servers, by their exact command line, are never stopped (Codex)", () => {
  const spare = mcpSpare({ crm: { command: "node", args: ["/app/mcp/crm.js"] }, web: { type: "http", url: "https://x" } });
  const server: ProcRow = { pid: 30, ppid: 11, rss: 2 ** 30, argv0: "/usr/local/bin/node", args: ["/usr/local/bin/node", "/app/mcp/crm.js"], start: 1 };
  const command: ProcRow = { pid: 31, ppid: 11, rss: 2 ** 20, argv0: "/usr/local/bin/node", args: ["/usr/local/bin/node", "build.js"], start: 2 };
  assert.ok(spare(server));
  assert.ok(!spare(command));
  const trees = commandTrees([row(10, 1, 1, "node"), row(11, 10, 1, "/x/claude"), server, command], 10, spare);
  assert.deepEqual(trees.map((t) => t.root), [31]);
});

test("cgroupMemory: of two limited levels, the one nearest its own limit counts (Codex)", () => {
  assert.deepEqual(
    cgroupMemory(files({
      "/sys/fs/cgroup/cgroup.controllers": "memory",
      "/proc/self/cgroup": "0::/pod/step\n",
      "/sys/fs/cgroup/pod/step/memory.max": "1000", "/sys/fs/cgroup/pod/step/memory.current": "500", "/sys/fs/cgroup/pod/step/memory.stat": "inactive_file 0\n",
      "/sys/fs/cgroup/pod/memory.max": "2000", "/sys/fs/cgroup/pod/memory.current": "1950", "/sys/fs/cgroup/pod/memory.stat": "inactive_file 0\n",
    })),
    { used: 1950, limit: 2000 },
  );
});

test("startStepWatchdog: past 97% at the first sample over, KILL at once, no grace (Codex)", async () => {
  const sent: string[] = [];
  const stop = startStepWatchdog({
    self: 10, everyMs: 20,
    io: { memory: () => ({ used: 990, limit: 1000 }), procs: () => [row(10, 1, 1, "node"), row(20, 10, 600)].filter((r) => !sent.includes(`SIGKILL:${r.pid}`)), kill: (pid, sig) => void sent.push(`${sig}:${pid}`) },
    onStop: () => {},
  });
  try {
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sent[0], "SIGKILL:20");
    assert.ok(!sent.includes("SIGTERM:20"));
  } finally {
    stop();
  }
});

test("commandTrees: only the step's own user's processes — not a root helper adopted by pid 1 (Codex)", () => {
  const rows: ProcRow[] = [
    { ...row(1, 0, 1, "/sbin/tini"), uid: 0 },
    { ...row(10, 1, 1, "node"), uid: 1000 },
    { ...row(40, 1, 3000, "/usr/bin/apt-get"), uid: 0 },
    { ...row(41, 1, 500, "/usr/bin/worker"), uid: 1000 },
  ];
  assert.deepEqual(commandTrees(rows, 10, undefined, 1000).map((t) => t.root), [41]);
});

test("mcpSpare: a server started through npx or a shebang is known by its arguments, its subtree spared too (Codex)", () => {
  const spare = mcpSpare({ x: { command: "npx", args: ["-y", "@acme/server-x"] }, y: { command: "/app/tools/y.py", args: ["--port", "0"] } });
  const npm: ProcRow = { pid: 30, ppid: 11, rss: 1, argv0: "npm exec @acme/server-x", args: ["npm exec @acme/server-x"], start: 1 };
  const shebang: ProcRow = { pid: 32, ppid: 11, rss: 1, argv0: "/usr/bin/python3", args: ["/usr/bin/python3", "/app/tools/y.py", "--port", "0"], start: 3 };
  assert.ok(spare(npm));
  assert.ok(spare(shebang));
  // An install of the same package is a command, not the server (Codex).
  assert.ok(!spare({ pid: 42, ppid: 11, rss: 1, argv0: "npm install @acme/server-x", args: ["npm install @acme/server-x"], start: 6 }));
  assert.ok(!spare({ pid: 43, ppid: 11, rss: 1, argv0: "/usr/bin/npm", args: ["/usr/bin/npm", "install", "@acme/server-x"], start: 7 }));
  assert.ok(spare({ pid: 44, ppid: 11, rss: 1, argv0: "/usr/bin/npx", args: ["/usr/bin/npx", "-y", "@acme/server-x"], start: 8 }));
  // Never by an incidental argument (Codex): a command with a "0" in it is not the server.
  assert.ok(!spare({ pid: 40, ppid: 11, rss: 1, argv0: "/usr/bin/python3", args: ["/usr/bin/python3", "train.py", "--port", "0"], start: 4 }));
  // A script server with no arguments, run by its interpreter.
  assert.ok(mcpSpare({ z: { command: "/app/tools/z.py" } })({ pid: 41, ppid: 11, rss: 1, argv0: "/usr/bin/python3", args: ["/usr/bin/python3", "/app/tools/z.py"], start: 5 }));
  // The server npx started below its wrapper, and a command beside them.
  const inner: ProcRow = { pid: 31, ppid: 30, rss: 2 ** 30, argv0: "node", args: ["node", "/root/.npm/_npx/1/index.js"], start: 2 };
  const cmd = row(33, 11, 5);
  const rows = [row(10, 1, 1, "node"), row(11, 10, 1, "/x/claude"), npm, inner, shebang, cmd];
  assert.deepEqual(commandTrees(rows, 10, spare).map((t) => t.root), [33]);
  // A wrapper command that survives TERM with a server below it: KILL leaves the server alone.
  const wrap = row(50, 10, 100);
  const server: ProcRow = { ...npm, pid: 51, ppid: 50, start: 9 };
  const [tree] = commandTrees([row(10, 1, 1, "node"), wrap, server], 10, spare);
  assert.deepEqual(membersNow(tree, [row(10, 1, 1, "node"), wrap, server], spare), [50]);
});

test("procTable leaves out zombies; cgroupMemory skips a level whose usage cannot be read (Codex)", () => {
  const rows = procTable(files({ "/proc/7/status": "State:\tZ (zombie)\nPPid:\t1\n", "/proc/8/status": "State:\tS (sleeping)\nPPid:\t1\nVmRSS:\t4 kB\n" }), () => ["7", "8"]);
  assert.deepEqual(rows.map((r) => r.pid), [8]);
  assert.equal(commandTrees([row(10, 1, 1, "node"), { ...row(20, 10, 0), rss: 0 }], 10).length, 0, "a tree holding nothing is no candidate");
  assert.equal(cgroupMemory(files({ "/sys/fs/cgroup/cgroup.controllers": "", "/proc/self/cgroup": "0::/", "/sys/fs/cgroup/memory.max": "100", "/sys/fs/cgroup/memory.stat": "inactive_file 0\n" })), null);
});

test("startStepWatchdogThread starts on a thread of its own and ends cleanly (idle: it reads and signals nothing)", async () => {
  let stop = () => {};
  // An SDK server is an object and cannot cross to the thread: only stdio specs go.
  await new Promise<void>((ready) => {
    stop = startStepWatchdogThread({ idle: true, onReady: ready, onStop: () => {}, mcpServers: { a: { command: "node", args: ["x.js"] }, sdk: { type: "sdk", instance: { f() {} } } } });
  });
  stop();
});

test("startStepWatchdog: a command gone on its TERM frees the watchdog for the next at once (Codex)", async () => {
  const sent: string[] = [];
  const stop = startStepWatchdog({
    self: 10, everyMs: 20, killAfterMs: 60_000,
    // 20 exits on TERM; memory stays high, so 30 is next.
    io: { memory: () => ({ used: 950, limit: 1000 }), procs: () => [row(10, 1, 1, "node"), row(20, 10, 600), row(30, 10, 300)].filter((r) => !sent.includes(`SIGTERM:20`) || r.pid !== 20).filter((r) => !sent.includes(`SIGKILL:${r.pid}`)), kill: (pid, sig) => void sent.push(`${sig}:${pid}`) },
    onStop: () => {},
  });
  try {
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(sent.slice(0, 2), ["SIGTERM:20", "SIGTERM:30"]);
  } finally {
    stop();
  }
});

test("membersNow keeps the owner check; mcpSpare knows a console script PATH resolved (Codex)", () => {
  const [tree] = commandTrees([{ ...row(10, 1, 1, "node"), uid: 1 }, { ...row(20, 10, 100), uid: 1 }, { ...row(21, 20, 5), uid: 0 }], 10, undefined, 1);
  assert.deepEqual(membersNow(tree, [{ ...row(10, 1, 1, "node"), uid: 1 }, { ...row(20, 10, 100), uid: 1 }, { ...row(21, 20, 5), uid: 0 }], undefined, 1), [20]);
  const spare = mcpSpare({ x: { command: "mcp-server-git", args: ["--repo", "."] } });
  assert.ok(spare({ pid: 5, ppid: 1, rss: 1, argv0: "/usr/bin/python3", args: ["/usr/bin/python3", "/usr/local/bin/mcp-server-git", "--repo", "."], start: 1 }));
});

test("startStepWatchdog: a pid whose start changed since the sample is not signalled (Codex)", async () => {
  const sent: string[] = [];
  const stop = startStepWatchdog({
    self: 10, everyMs: 20,
    io: { memory: () => ({ used: 950, limit: 1000 }), procs: () => [row(10, 1, 1, "node"), row(20, 10, 600), row(21, 20, 100)], startOf: (pid) => (pid === 21 ? 12345 : pid * 10), kill: (pid, sig) => void sent.push(`${sig}:${pid}`) },
    onStop: () => {},
  });
  try {
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sent[0], "SIGTERM:20");
    assert.ok(!sent.includes("SIGTERM:21"));
  } finally {
    stop();
  }
});

test("mcpSpare: uvx runs as `uv tool uvx`, pipx under its interpreter — both spared (review)", () => {
  const spare = mcpSpare({ f: { command: "uvx", args: ["mcp-server-fetch"] }, g: { command: "pipx", args: ["run", "mcp-server-git"] } });
  assert.ok(spare({ pid: 5, ppid: 1, rss: 1, argv0: "/root/.local/bin/uv", args: ["/root/.local/bin/uv", "tool", "uvx", "mcp-server-fetch"], start: 1 }));
  assert.ok(spare({ pid: 6, ppid: 1, rss: 1, argv0: "/usr/bin/python3", args: ["/usr/bin/python3", "/usr/local/bin/pipx", "run", "mcp-server-git"], start: 2 }));
  // Not uv installing it, and not some other uv command.
  assert.ok(!spare({ pid: 7, ppid: 1, rss: 1, argv0: "uv", args: ["uv", "pip", "install", "mcp-server-fetch"], start: 3 }));
});

test("mcpSpare: a command line read only in part matches when it begins the config's (review)", () => {
  const long = "x".repeat(5000);
  const spare = mcpSpare({ a: { command: "node", args: ["/app/server.js", "--config", long] } });
  assert.ok(spare({ pid: 5, ppid: 1, rss: 1, argv0: "node", args: ["node", "/app/server.js", "--config", long.slice(0, 4000)], cut: true, start: 1 }));
  assert.ok(!spare({ pid: 6, ppid: 1, rss: 1, argv0: "node", args: ["node", "/app/other.js", "--config", long.slice(0, 4000)], cut: true, start: 2 }));
  // Read in full, the line must be the config exactly.
  assert.ok(!spare({ pid: 7, ppid: 1, rss: 1, argv0: "node", args: ["node", "/app/server.js", "--config", long.slice(0, 4000)], start: 3 }));
  const rows = procTable(
    (f) => ({ "/proc/9/status": "PPid:\t1\nVmRSS:\t4 kB\n", "/proc/9/stat": "9 (node) S 1" } as Record<string, string>)[f] ?? null,
    () => ["9"],
    () => ["node", ...Array.from({ length: 20 }, (_, i) => `a${i}`)].join("\0"),
  );
  assert.equal(rows[0].cut, true);
  assert.equal(rows[0].args?.length, 16);
});

test("startStepWatchdog: after a KILL, no second command is chosen until the first has left /proc (review)", async () => {
  const sent: string[] = [];
  let gone = false;
  const stop = startStepWatchdog({
    self: 10, everyMs: 20,
    io: {
      memory: () => ({ used: 990, limit: 1000 }),
      // 20 lingers for a while after its KILL, as a big process does; 30 is next in size.
      procs: () => [row(10, 1, 1, "node"), row(30, 10, 300), ...(gone ? [] : [row(20, 10, 600)])],
      kill: (pid, sig) => void sent.push(`${sig}:${pid}`),
    },
    onStop: () => {},
  });
  try {
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(sent.every((x) => x.endsWith(":20")), sent.join(" "));
    gone = true;
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(sent.includes("SIGKILL:30"), sent.join(" "));
  } finally {
    stop();
  }
});

test("isLanguageServer: the Symbols tool's servers are spared, also under their sh -c (review)", () => {
  assert.ok(isLanguageServer({ pid: 1, ppid: 0, rss: 1, argv0: "/bin/sh", args: ["/bin/sh", "-c", "exec node_modules/.bin/pyright-langserver --stdio"], start: 1 }));
  assert.ok(isLanguageServer({ pid: 2, ppid: 0, rss: 1, argv0: "node", args: ["node", "/x/node_modules/.bin/typescript-language-server", "--stdio"], start: 1 }));
  assert.ok(isLanguageServer({ pid: 3, ppid: 0, rss: 1, argv0: "/go/bin/gopls", args: ["/go/bin/gopls"], start: 1 }));
  assert.ok(!isLanguageServer({ pid: 4, ppid: 0, rss: 1, argv0: "node", args: ["node", "build.js"], start: 1 }));
});
