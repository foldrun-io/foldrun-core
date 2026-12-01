// FOL-498: a folder of many repositories must not make the macOS sandbox's
// profile too big to compile. compactDeny() leaves out what a listed parent
// already covers; nothing is left unprotected.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { compactDeny, realish } from "../src/local-sandbox.ts";

const under = (p: string, root: string) => p === root || p.startsWith(root + "/");

test("compactDeny leaves out an entry a listed parent covers only when no link is on either path", () => {
  const top = realish(fs.mkdtempSync(path.join(os.tmpdir(), "fol498-")));
  try {
    const git = path.join(top, "repo", ".git");
    fs.mkdirSync(path.join(git, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(git, "hooks", "pre-commit.sample"), "");
    fs.mkdirSync(path.join(top, "elsewhere"));
    // A hook that is a link out of .git: the deny on .git does not reach where it lands.
    fs.symlinkSync(path.join(top, "elsewhere"), path.join(git, "hooks", "pre-push"));
    const list = [
      git,
      path.join(git, "hooks"),
      path.join(git, "hooks", "pre-commit.sample"),
      path.join(git, "hooks", "pre-push"),
      path.join(git, "hooks", "pre-push", "x"),
      path.join(git, "config"),
      `${git}/hooks/../config`, // not a plain spelling: kept as given
      path.join(top, "repo", "delta"),
      path.join(top, "repo", ".GIT", "config"), // case kept: not covered by .git
      git, // a repeat
      // A listed folder that is a link, and a child of it that does not exist yet:
      // the runtime reads the two differently, so both stay (Codex P1).
      path.join(top, "repo", "linked"),
      path.join(top, "repo", "linked", "later"),
      // A dangling link under .git: it resolves nowhere yet, so it stays (Codex P2).
      path.join(git, "dangling"),
    ];
    fs.symlinkSync(path.join(top, "not-yet"), path.join(git, "dangling"));
    fs.symlinkSync(path.join(top, "elsewhere"), path.join(top, "repo", "linked"));
    const kept = compactDeny(list, "darwin");
    assert.deepEqual(kept, [
      git,
      path.join(git, "hooks", "pre-push"),
      path.join(git, "hooks", "pre-push", "x"), // behind a link: kept
      `${git}/hooks/../config`,
      path.join(top, "repo", "delta"),
      path.join(top, "repo", ".GIT", "config"),
      path.join(top, "repo", "linked"),
      path.join(top, "repo", "linked", "later"),
      path.join(git, "dangling"),
    ]);
    // Every path given is still covered by an entry kept, as written.
    for (const p of list) assert.ok(kept.some((k) => under(p, k)), p);
    // Other platforms get the list as given (less the repeat).
    assert.deepEqual(compactDeny(list, "linux"), [...new Set(list)]);
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("macOS: the deny list of a folder of 75 repositories compiles once compacted, and not before (FOL-498)", { skip: process.platform !== "darwin" ? "macOS only" : false, timeout: 120_000 }, async () => {
  // The shape measured on the owner's folder (30 Nov 2026): each repository
  // lists its .git, every hook in it, .githooks and its files, and the words of
  // its program settings both in the work tree and in .git.
  const top = realish(fs.mkdtempSync(path.join(os.tmpdir(), "fol498-")));
  const { SandboxManager: M } = await import("@anthropic-ai/sandbox-runtime");
  try {
    const words = ["delta", "--color-only", "delta --color-only", "less", "nano", "true", "osxkeychain", "git-credential-osxkeychain", "auth", "git-credential", "git-remote-https", "f", "{", "echo", "username=x-access-token", "password=$", "grep", "cut", "-d=", "-f2-", "$", "x-access-token", "gh auth git-credential", ".env | cut -d= -f2-); }; f", "^TOKEN="];
    const hooks = ["applypatch-msg", "commit-msg", "fsmonitor-watchman", "post-update", "pre-applypatch", "pre-commit", "pre-merge-commit", "pre-push", "pre-rebase", "pre-receive", "prepare-commit-msg", "push-to-checkout", "sendemail-validate", "update"].map((h) => `${h}.sample`);
    const list: string[] = [];
    // Not uniform, as real folders are not: worktrees one level down, and each
    // repository's settings name a slightly different set of programs.
    for (let i = 0; i < 75; i++) {
      const repo = path.join(top, i % 3 === 0 ? `.wt/work-${i}` : `foldrun-repo-${String(i).padStart(2, "0")}`);
      const git = path.join(repo, ".git");
      fs.mkdirSync(path.join(git, "hooks"), { recursive: true });
      fs.mkdirSync(path.join(repo, ".githooks"));
      list.push(git, path.join(git, "hooks"), path.join(git, "config"), path.join(git, "config.worktree"), path.join(repo, ".githooks"), path.join(git, ".githooks"));
      for (const h of hooks) list.push(path.join(git, "hooks", h));
      for (const h of ["checks.sh", "gitleaks.toml", "install.sh", "lib.sh", "pre-commit", "pre-push", "security.sh"]) list.push(path.join(repo, ".githooks", h));
      for (const w of words.filter((_, j) => (i + j) % 5 !== 0)) list.push(path.join(repo, w), path.join(git, w));
      list.push(path.join(repo, `own-helper-${i}`), path.join(git, `own-helper-${i}`));
    }
    const kept = compactDeny(list, "darwin");
    assert.ok(list.length > 5000 && kept.length < list.length / 2, `${list.length} → ${kept.length}`);
    for (const p of list) assert.ok(kept.some((k) => under(p, k)), p);

    const run = async (deny: string[]) => {
      await M.initialize({ network: { allowedDomains: [], deniedDomains: [] }, filesystem: { denyRead: [], allowWrite: [{ path: top, literal: true }], denyWrite: deny.map((p) => ({ path: p, literal: true as const })) } });
      try {
        const line = await M.wrapWithSandbox("echo walls-up");
        return spawnSync("/bin/bash", ["-c", line], { encoding: "utf8", timeout: 60_000 });
      } finally {
        await M.reset();
      }
    };
    // The control: the list as gitProtected gives it is too big for macOS.
    // A macOS that no longer has the limit (Darwin 25.6 compiles it) has nothing to
    // control for: the compacted list below is still held to compile and to keep its walls.
    const before = await run(list);
    if (before.status === 0) {
      console.log(`control: ${list.length} paths compiled as given on this macOS (no profile limit); compacted: ${kept.length}`);
    } else {
      assert.match(`${before.error?.message ?? ""} ${before.stderr ?? ""}`, /exceeds maximum \(65535\)|serialize\.c|E2BIG/, `the control failed for another reason: ${list.length} paths`);
      console.log(`control: ${list.length} paths → ${before.error?.message ?? before.stderr.trim()}; compacted: ${kept.length}`);
    }
    // Compacted, it compiles, and the walls hold: a protected file is not written.
    const after = await run(kept);
    assert.equal(after.status, 0, after.stderr);
    assert.match(after.stdout, /walls-up/);
    await M.initialize({ network: { allowedDomains: [], deniedDomains: [] }, filesystem: { denyRead: [], allowWrite: [{ path: top, literal: true }], denyWrite: kept.map((p) => ({ path: p, literal: true as const })) } });
    try {
      const hook = path.join(top, "foldrun-repo-07", ".git", "hooks", "pre-commit");
      const free = path.join(top, "foldrun-repo-07", "src.txt");
      const line = await M.wrapWithSandbox(`echo x > '${hook}'; echo x > '${free}'; exit 0`);
      spawnSync("/bin/bash", ["-c", line], { encoding: "utf8", timeout: 60_000 });
      assert.equal(fs.existsSync(hook), false, "a hook was written inside the walls");
      assert.equal(fs.existsSync(free), true, "an ordinary file in the project could not be written");
    } finally {
      await M.reset();
    }
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});
