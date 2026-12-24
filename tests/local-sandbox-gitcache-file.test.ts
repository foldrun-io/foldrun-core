// FOL-619: git's per-repository answers kept on disk between processes (policy.gitCacheFile). A later process starts
// from the file and asks git only about what changed; every answer read passes the same checks as one kept in memory,
// and a file that is not safe to trust is ignored — the same answer as with no file at all.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileRules, gitProtected, gitCacheFileProblem, readGitCacheFile, writeGitCacheFile, isRefusal, openLocalSandbox, realish, type GitCache } from "../src/local-sandbox.ts";

/** The account's home from the user database, or null where the uid has none (a container run with a bare uid). */
const accountHome = (): string | null => {
  try {
    return os.userInfo().homedir;
  } catch {
    return null;
  }
};
const wait = () => new Promise((r) => setTimeout(r, 1100)); // past the "racy" second
const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin" } }).stdout.trim();

/** A folder of two repositories, a git that counts its runs, and a safe folder for the cache file. */
function setup() {
  const base = realish(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-gitfile-")));
  const proj = path.join(base, "proj");
  const bin = path.join(base, "bin");
  const keep = path.join(base, "keep");
  const log = path.join(base, "git.log");
  fs.mkdirSync(proj);
  fs.mkdirSync(bin);
  fs.mkdirSync(keep, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho x >> '${log}'\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  const git = (...a: string[]) => assert.equal(spawnSync(realGit, a, { encoding: "utf8" }).status, 0, a.join(" "));
  git("init", "-q", proj);
  git("init", "-q", path.join(proj, "sub"));
  git("-C", path.join(proj, "sub"), "config", "core.hooksPath", "tools/hooks");
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(base, "global"), GIT_CONFIG_NOSYSTEM: "1" };
  const pathVar = `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`;
  const file = path.join(keep, "sandbox-git-cache.json");
  const runs = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0);
  /** One "process": a fresh cache, started from the file when asked, written back after. */
  const launch = (o: { from?: string | null; env?: NodeJS.ProcessEnv; roots?: string[]; pathVar?: string } = {}) => {
    const cache: GitCache = new Map();
    const from = o.from === undefined ? file : o.from;
    if (from) for (const [k, v] of readGitCacheFile(from) ?? []) cache.set(k, v);
    const before = runs();
    const out = gitProtected(proj, o.pathVar ?? pathVar, o.env ?? env, o.roots ?? [proj], cache).sort();
    const asked = runs() - before;
    if (from) writeGitCacheFile(from, cache);
    return { out, asked, cache };
  };
  /** The answer with no cache at all: what every launch must equal. */
  const fresh = (o: { env?: NodeJS.ProcessEnv; roots?: string[] } = {}) => gitProtected(proj, pathVar, o.env ?? env, o.roots ?? [proj]).sort();
  return { base, proj, bin, keep, file, env, git, launch, fresh, done: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test("a second process started from the file asks git far less and gets exactly the same paths", async () => {
  const s = setup();
  try {
    await wait();
    const first = s.launch();
    assert.ok(fs.existsSync(s.file), "the file is written");
    const st = fs.statSync(s.file);
    assert.equal(st.mode & 0o777, 0o600, "this person's alone");
    assert.deepEqual(fs.readdirSync(s.keep), ["sandbox-git-cache.json"], "no temp file left");
    assert.equal(first.cache.size, 2, "both repositories kept");
    const second = s.launch();
    assert.deepEqual(second.out, first.out, "the same answer");
    assert.deepEqual(second.out, s.fresh(), "the same as asking git afresh");
    assert.ok(first.out.includes(path.join(s.proj, "sub", "tools", "hooks")), "the hooks path is protected");
    // Only which repository each folder is (two programs a repository) and what git is (two), not ~20 a repository.
    assert.ok(second.asked <= 2 * 2 + 2, `asked ${second.asked} programs (first: ${first.asked})`);
    assert.ok(second.asked * 3 < first.asked, `asked ${second.asked} programs, the first ${first.asked}`);
    // With no file the same process asks everything again (the file is what made it fast).
    assert.ok(s.launch({ from: null }).asked >= first.asked - 2);
    // The walls hand git a new helper folder every process, a link in it to the same git (helperFolder): still kept.
    const helpers = [1, 2].map((n) => {
      const d = path.join(s.base, `helpers-${n}`);
      fs.mkdirSync(d);
      fs.symlinkSync(path.join(s.bin, "git"), path.join(d, "git"));
      return d;
    });
    s.launch({ pathVar: helpers[0] });
    const viaOther = s.launch({ pathVar: helpers[1] });
    assert.ok(viaOther.asked <= 2 * 2 + 2, `another helper folder: asked ${viaOther.asked} programs`);
    assert.deepEqual(viaOther.out, first.out);
  } finally {
    s.done();
  }
});

test("a kept answer is asked again when a hooks path, a config, the global config or the repositories change", async () => {
  const s = setup();
  try {
    await wait();
    s.launch();
    // A hooks path changed in a nested repository's config.
    s.git("-C", path.join(s.proj, "sub"), "config", "core.hooksPath", "other/hooks");
    let got = s.launch();
    assert.ok(got.out.includes(path.join(s.proj, "sub", "other", "hooks")), "the new hooks path");
    assert.deepEqual(got.out, s.fresh());
    await wait();
    s.launch();
    // A program named in the top repository's config, in the project.
    fs.appendFileSync(path.join(s.proj, ".git", "config"), "[core]\n\tfsmonitor = ./monitor-in-project\n");
    got = s.launch();
    assert.ok(got.out.includes(path.join(s.proj, "monitor-in-project")), "a config edit is seen");
    assert.deepEqual(got.out, s.fresh());
    await wait();
    s.launch();
    // The global config, every repository's.
    fs.writeFileSync(s.env.GIT_CONFIG_GLOBAL!, "[core]\n\tpager = ./pager-in-project\n");
    got = s.launch();
    assert.ok(got.out.includes(path.join(s.proj, "sub", "pager-in-project")), "a global config change is seen");
    assert.deepEqual(got.out, s.fresh());
    await wait();
    s.launch();
    // A new repository.
    s.git("init", "-q", path.join(s.proj, "made"));
    got = s.launch();
    assert.ok(got.out.includes(path.join(s.proj, "made", ".git", "hooks")), "a new repository is found");
    assert.deepEqual(got.out, s.fresh());
    await wait();
    s.launch();
    // A repository removed: its answer is not used, and nothing is refused.
    fs.rmSync(path.join(s.proj, "sub"), { recursive: true, force: true });
    got = s.launch();
    assert.ok(!got.out.some((x) => x.includes(`${path.sep}tools${path.sep}hooks`) || x.includes(`${path.sep}other${path.sep}hooks`)), "the removed one's hooks path is gone");
    assert.deepEqual(got.out, s.fresh());
    // A .git swapped for another repository's.
    await wait();
    s.launch();
    fs.renameSync(path.join(s.proj, "made", ".git"), path.join(s.base, "old-made-git"));
    s.git("init", "-q", path.join(s.proj, "made"));
    s.git("-C", path.join(s.proj, "made"), "config", "core.hooksPath", "swapped");
    got = s.launch();
    assert.ok(got.out.includes(path.join(s.proj, "made", "swapped")), "a swapped .git is asked again");
    assert.deepEqual(got.out, s.fresh());
  } finally {
    s.done();
  }
});

test("a kept answer follows the variables it read, the writable folders it was judged against, and nothing else", async () => {
  const s = setup();
  try {
    // A setting that names a program through a variable: which path is protected depends on its value.
    s.git("-C", s.proj, "config", "core.pager", "$MY_PAGER");
    const a = { ...s.env, MY_PAGER: "./pager-a" };
    const b = { ...s.env, MY_PAGER: "./pager-b" };
    await wait();
    // A git that was too slow to answer (a busy machine) is not kept, and is asked again: rightly. So the pair is
    // tried again, each time from the first environment: a variable that mattered would be asked about every time.
    let same = { asked: Infinity, out: [] as string[] };
    for (let i = 0; i < 5 && same.asked > 6; i++) {
      s.launch({ env: a });
      same = s.launch({ env: { ...a, SHLVL: "7", TERM_SESSION_ID: "another-terminal" } });
    }
    assert.ok(same.asked <= 6, `a variable no answer read changes nothing (asked ${same.asked})`);
    assert.deepEqual(same.out, s.fresh({ env: a }));
    const other = s.launch({ env: b });
    assert.ok(other.out.includes(path.join(s.proj, "pager-b")), "another value of a variable it read is asked again");
    assert.ok(!other.out.includes(path.join(s.proj, "pager-a")));
    assert.deepEqual(other.out, s.fresh({ env: b }));
    // Other writable folders: a program path protected because a command could write it is judged again.
    const none = s.launch({ env: b, roots: [path.join(s.base, "elsewhere")] });
    assert.deepEqual(none.out, s.fresh({ env: b, roots: [path.join(s.base, "elsewhere")] }), "judged against the folders of now");
    assert.ok(!none.out.includes(path.join(s.proj, "pager-b")));
    const back = s.launch({ env: b });
    assert.deepEqual(back.out, s.fresh({ env: b }));
    // A path setting with another person's ~: their home comes from the account database, which no file shows
    // changing — never kept.
    s.git("-C", path.join(s.proj, "sub"), "config", "core.hooksPath", "~nobody/hooks");
    await wait();
    const tilde = s.launch({ env: b });
    assert.equal(tilde.cache.has(path.join(s.proj, "sub")), false, "an answer with ~name is not kept");
    assert.equal(tilde.cache.has(s.proj), true, "the others still are");
    // The values read are kept hashed, never as written (a variable may hold a secret).
    s.launch({ env: { ...b, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: "Authorization: Bearer sekret-value" } });
    assert.ok(!fs.readFileSync(s.file, "utf8").includes("sekret-value"), "no variable's value in the file");
  } finally {
    s.done();
  }
});

test("an answer kept when a folder was the project is not used for it as a nested repository that answers for elsewhere (Codex)", async () => {
  const s = setup();
  try {
    // sub's work tree is its parent: allowed when sub is the project, refused when it is found nested. (The parent, not
    // a folder beside it: a top that is not above the folder makes every folder up to / count, the shared temp folder
    // too, which other programs change all the time, and nothing is kept.)
    s.git("-C", path.join(s.proj, "sub"), "config", "core.worktree", s.proj);
    const cache: GitCache = new Map();
    for (let i = 0; i < 5 && cache.size === 0; i++) {
      await wait();
      // The same writable folder as the later search, so only the identity check can tell them apart.
      gitProtected(path.join(s.proj, "sub"), undefined, s.env, [s.proj], cache);
    }
    assert.equal(cache.size, 1, "kept as the project");
    writeGitCacheFile(s.file, cache);
    assert.throws(() => gitProtected(s.proj, undefined, s.env, [s.proj]), /answered for/, "a fresh search refuses");
    const later: GitCache = new Map(readGitCacheFile(s.file) ?? []);
    assert.equal(later.size, 1);
    assert.throws(() => gitProtected(s.proj, undefined, s.env, [s.proj], later), /answered for/, "so does one started from the kept answer");
  } finally {
    s.done();
  }
});

test("a cache file that is not safe to trust is ignored: the same answer as no file", async (t) => {
  const s = setup();
  try {
    await wait();
    s.launch();
    const good = fs.readFileSync(s.file, "utf8");
    assert.ok(readGitCacheFile(s.file)?.size === 2, "the good file is read");
    const expected = gitProtected(s.proj, undefined, s.env, [s.proj]).sort();
    /** Puts `text` at the file's place in the given shape, and checks it is read as nothing and changes nothing. */
    const ignored = (what: string, make: () => void) => {
      fs.rmSync(s.file, { force: true });
      make();
      assert.equal(readGitCacheFile(s.file), null, `${what}: not read`);
      const cache: GitCache = new Map();
      for (const [k, v] of readGitCacheFile(s.file) ?? []) cache.set(k, v);
      assert.equal(cache.size, 0);
      assert.deepEqual(gitProtected(s.proj, undefined, s.env, [s.proj], cache).sort(), expected, `${what}: the same answer`);
    };
    const put = (text: string, mode = 0o600) => {
      fs.writeFileSync(s.file, text, { mode: 0o600 });
      fs.chmodSync(s.file, mode); // the umask would take the group's and others' bits off at creation
    };
    ignored("a link to a good file", () => {
      const real = path.join(s.keep, "real.json");
      fs.writeFileSync(real, good, { mode: 0o600 });
      fs.symlinkSync(real, s.file);
    });
    ignored("readable by others", () => put(good, 0o644));
    ignored("writable by the group", () => put(good, 0o620));
    ignored("a second name for the file (a hard link)", () => {
      put(good);
      fs.linkSync(s.file, path.join(s.keep, "other-name.json"));
    });
    fs.rmSync(path.join(s.keep, "other-name.json"), { force: true });
    fs.rmSync(path.join(s.keep, "real.json"), { force: true });
    ignored("past the size limit", () => put(good.slice(0, -1) + " ".repeat(16 * 1024 * 1024) + "}"));
    ignored("not JSON", () => put(good.slice(0, good.length / 2)));
    ignored("another format version", () => put(good.replace('"version":1', '"version":2')));
    ignored("kept by another build", () => put(good.replace(/"build":"[^"]*"/, '"build":"0.0.0+other"')));
    ignored("a folder, not a file", () => fs.mkdirSync(s.file));
    fs.rmSync(s.file, { recursive: true, force: true });
    ignored("a FIFO", () => spawnSync("mkfifo", [s.file]));
    fs.rmSync(s.file, { force: true });
    // Another person's file: the owner is read from the open file.
    put(good);
    const uid = process.getuid!;
    process.getuid = () => uid() + 4242;
    try {
      assert.equal(readGitCacheFile(s.file), null, "another user's: not read");
    } finally {
      process.getuid = uid;
    }
    // A malformed entry is dropped, the rest kept.
    const j = JSON.parse(good) as { entries: [string, Record<string, unknown>][] };
    j.entries[0]![1].out = [1, 2];
    j.entries.push(["relative/dir", j.entries[1]![1]] as never, ["/x", { ...j.entries[1]![1], extra: "x", kept: "no" }] as never);
    put(JSON.stringify(j));
    assert.equal(readGitCacheFile(s.file)?.size, 1, "only the well-formed entry is read");
    // Where it may be: never in a folder a command may write, never through a folder others can change.
    assert.match(gitCacheFileProblem(path.join(s.proj, "cache.json"), [s.proj], undefined, [s.proj]) ?? "", /a command may write/);
    fs.symlinkSync(s.keep, path.join(s.proj, "keep-link"));
    assert.match(gitCacheFileProblem(path.join(s.proj, "keep-link", "x.json"), [s.proj], undefined, [s.keep]) ?? "", /a command may write/);
    fs.symlinkSync(s.keep, path.join(s.base, "keep-link"));
    // A link on the way is taken where it leads (the file is then used by that path), and that is what is checked.
    assert.equal(gitCacheFileProblem(path.join(s.base, "keep-link", "x.json"), [s.proj], undefined, [s.keep]), null);
    assert.match(gitCacheFileProblem("relative.json", [s.proj], undefined, [s.keep]) ?? "", /absolute/);
    const open = path.join(s.base, "open");
    fs.mkdirSync(open);
    fs.chmodSync(open, 0o777);
    assert.match(gitCacheFileProblem(path.join(open, "x.json"), [s.proj], undefined, [open]) ?? "", /others can write/);
    assert.match(gitCacheFileProblem(s.file, [s.proj], undefined, []) ?? "", /keep commands from/, "only in a folder the walls deny");
    assert.match(gitCacheFileProblem(s.file, [s.proj]) ?? "", /keep commands from/, "by default only in a folder every sandbox denies (DENY_READ), not a policy's own");
    assert.match(gitCacheFileProblem(s.file, [s.proj], undefined, [path.join(s.base, "elsewhere")]) ?? "", /keep commands from/);
    if (process.platform === "darwin" || process.platform === "linux") assert.equal(gitCacheFileProblem(s.file, [s.proj], undefined, [s.keep]), null, "a private folder the walls deny is fine");
    else t.diagnostic("no platform check");
  } finally {
    s.done();
  }
});

test("the walls keep git's answers in policy.gitCacheFile, and a later open starts from them", async (t) => {
  if (process.platform !== "darwin" && process.platform !== "linux") return t.skip("no local sandbox on this OS");
  // Kept on disk only when HOME is the account's own home (gitCacheFileAt); otherwise in memory, as without a file.
  if (os.homedir() !== accountHome()) return t.skip("HOME is not the account's home: nothing is kept on disk");
  // In a folder every sandbox denies (~/.foldrun), as the CLI keeps it — only where it already is: making one would
  // switch a foldrun on this machine from the XDG folders to it (Codex).
  const fr = path.join(os.homedir(), ".foldrun");
  if (!fs.existsSync(fr)) return t.skip("no ~/.foldrun here");
  const s = setup();
  const keep = fs.mkdtempSync(path.join(fr, ".test-gitcache-"));
  const file = path.join(keep, "sandbox-git-cache.json");
  try {
    await wait();
    const open = () => openLocalSandbox({ cwd: s.proj, sites: [], gitCacheFile: file });
    const first = await open();
    if (isRefusal(first)) {
      if (process.env.FOLDRUN_REQUIRE_SANDBOX === "1") assert.fail(`the sandbox must start here: ${first.refused}`);
      return t.skip(`the sandbox cannot start here: ${first.refused}`);
    }
    const hooks = path.join(s.proj, "sub", "tools", "hooks", "pre-commit");
    try {
      assert.equal(first.canWrite(hooks), false);
    } finally {
      await first.close();
    }
    const kept = readGitCacheFile(file);
    assert.ok(kept && kept.size >= 2, "the answers are on disk");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const second = await open();
    assert.ok(!isRefusal(second));
    try {
      assert.equal(second.canWrite(hooks), false, "still protected when started from the file");
    } finally {
      await second.close();
    }
    // Inside the walls the file can be neither read nor written.
    const reopened = await open();
    assert.ok(!isRefusal(reopened));
    try {
      assert.equal(reopened.canRead(file), false, "commands cannot read it");
      assert.equal(reopened.canWrite(file), false, "commands cannot write it");
    } finally {
      await reopened.close();
    }
    // A file the walls do not keep commands from: neither read nor written, the walls open as without one.
    const loose = path.join(s.base, "loose", "cache.json");
    fs.mkdirSync(path.dirname(loose), { mode: 0o700 });
    const fourth = await openLocalSandbox({ cwd: s.proj, sites: [], gitCacheFile: loose });
    assert.ok(!isRefusal(fourth));
    try {
      assert.equal(fourth.canWrite(hooks), false);
    } finally {
      await fourth.close();
    }
    assert.equal(fs.existsSync(loose), false, "not written where commands could reach it");
    // A file a command could write is neither read nor written: the walls open as without one.
    const inside = path.join(s.proj, "cache.json");
    const third = await openLocalSandbox({ cwd: s.proj, sites: [], gitCacheFile: inside });
    assert.ok(!isRefusal(third));
    try {
      assert.equal(third.canWrite(hooks), false);
      assert.equal(fs.existsSync(inside), false, "not written inside the project");
    } finally {
      await third.close();
    }
  } finally {
    fs.rmSync(keep, { recursive: true, force: true });
    s.done();
  }
});

test("a session started with another HOME still keeps commands from the account's own ~/.foldrun (Codex)", (t) => {
  if (!accountHome()) return t.skip("this uid has no account home");
  const base = realish(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-otherhome-")));
  const was = process.env.HOME;
  try {
    process.env.HOME = path.join(base, "home");
    fs.mkdirSync(process.env.HOME);
    const proj = path.join(base, "proj");
    fs.mkdirSync(proj);
    const r = fileRules({ cwd: proj, sites: [] }, path.join(base, "tmp"));
    const account = accountHome()!;
    assert.notEqual(os.homedir(), account);
    // A project around the account's home (its rules only: nothing is written): writable but for what is denied.
    const around = fileRules({ cwd: account, sites: [] }, path.join(base, "tmp"));
    assert.equal(around.canWrite(path.join(account, "notes.txt")), true, "the project itself");
    assert.equal(around.canWrite(path.join(account, ".foldrun", "sandbox-git-cache.json")), false, "the account's ~/.foldrun");
    assert.equal(r.canRead(path.join(account, ".ssh", "id_ed25519")), false, "the account's ~/.ssh");
    assert.equal(r.canRead(path.join(process.env.HOME, ".ssh", "id_ed25519")), false, "and this HOME's");
    assert.equal(gitCacheFileProblem(path.join(account, ".foldrun", "x.json"), [proj])?.includes("keep commands from"), true, "nothing kept on disk with another HOME");
  } finally {
    process.env.HOME = was;
    fs.rmSync(base, { recursive: true, force: true });
  }
});
