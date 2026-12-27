// The environment a step's children start from, on the in-process path.
//
// Scripts, `verify:` shells and the SDK's own Bash tool used to inherit the
// whole of process.env — which on a platform holds FOLDRUN_SECRET_KEY (the
// key every tenant's vault and hook token derives from), the database URL,
// the object-store and mail credentials, the Stripe key. `console.log(
// process.env)` in a script tool was cross-tenant compromise. tool-test.ts
// built a stripped base for the Test button; this is that base, made the one
// definition, used everywhere a child is spawned host-side.
//
// A run container needs none of this: its process.env IS the boundary,
// assembled from an allowlist on the host before the container started.
//
// What passes is what an interpreter needs to be found and to run, the
// locale, the clock, the network's proxy settings, and the identifiers the
// runner stamps on a step (FOLDRUN_RUN_*, FOLDRUN_STEP_*) so a script can
// say which run made its records. The secrets an agent declares are layered
// on top by the caller — by name, from the vault, never from the host.

const EXACT = new Set([
  "PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LANGUAGE",
  "TZ", "TERM", "SHELL", "USER", "LOGNAME",
  // Where Claude Code / the Agent SDK keeps its config and session
  // transcripts — the same kind of thing as HOME (a path, not a secret), and
  // without it an operator cannot keep them out of the host user's
  // ~/.claude: the box's deploy tests set it to the job's temp (2026-10-02).
  "CLAUDE_CONFIG_DIR",
  // The host's way to the network is the child's way to the network.
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR",
  // Windows equivalents, harmless elsewhere.
  "SYSTEMROOT", "COMSPEC", "PATHEXT", "WINDIR",
]);

const PREFIXES = ["LC_", "NODE_", "FOLDRUN_RUN_", "FOLDRUN_STEP_"];

/** Does this name pass the allowlist? Exported so a test can pin the rule
 *  rather than the list. */
import path from "node:path";
import fs from "node:fs";
import { spawnSync, type ChildProcess } from "node:child_process";
export function hostEnvAllowed(name: string): boolean {
  return EXACT.has(name) || PREFIXES.some((p) => name.startsWith(p));
}

/**
 * process.env, reduced to the allowlist. A fresh object every call, so a
 * caller that layers secrets on top never writes into the host's own env.
 */
export function hostSafeEnv(from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(from)) {
    if (typeof v === "string" && hostEnvAllowed(k)) out[k] = v;
  }
  // Typed as ProcessEnv, not a string map: a host whose type augmentation
  // makes a key required (Next declares NODE_ENV so) refuses a plain map at
  // every spawn. The value is the same either way.
  return out as NodeJS.ProcessEnv;
}

/**
 * Where this install's own API answers, for a step to call: `FOLDRUN_API_URL`
 * when the operator set it, else the API host (`FOLDRUN_PUBLIC_API_URL`) or
 * the install's own address (`FOLDRUN_PUBLIC_URL`), + `/v1` (23 Nov 2026:
 * every route is /v1). Undefined on a laptop with none.
 *
 * A desk that reads its own run history used to write the host into its
 * files (an old dev address, since retired), so the same workspace pointed at the
 * wrong server the day it moved. Now a script reads `$FOLDRUN_API_URL` and an
 * `apis:` entry writes `base: ${FOLDRUN_API_URL}`.
 */
export function platformApiUrl(from: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = from.FOLDRUN_API_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const origin = from.FOLDRUN_PUBLIC_API_URL?.trim() || from.FOLDRUN_PUBLIC_URL?.trim();
  return origin ? `${origin.replace(/\/+$/, "")}/v1` : undefined;
}

/** The install's own addresses an `apis:` base may name. Not secrets: they
 *  are printed in the prompt as the tool's base URL. */
export function expandPlatformVars(value: string, from: NodeJS.ProcessEnv = process.env): string {
  const vars: Record<string, string | undefined> = {
    FOLDRUN_API_URL: platformApiUrl(from),
    FOLDRUN_PUBLIC_URL: from.FOLDRUN_PUBLIC_URL?.trim().replace(/\/+$/, "") || undefined,
  };
  return value.replace(/\$\{(FOLDRUN_API_URL|FOLDRUN_PUBLIC_URL)\}/g, (whole, name: string) => vars[name] ?? whole);
}

/** What a declared `runtime:` and the install tool set, beside PATH (runtime.ts: wire, stepInstallEnv). */
const RUNTIME_VARS = ["VIRTUAL_ENV", "NODE_PATH", "PYTHONPATH"];

/**
 * bash's arguments for an author's own command (`run:`, `verify:`, an eval's
 * `run:`), to be spawned with this same `env`.
 *
 * A login shell, because on a person's machine the profile may be the only
 * thing that puts node or python on PATH (nvm, Homebrew, a start from cron).
 * But a profile also sets PATH anew: Debian's /etc/profile, in every sandbox
 * image, drops the agent's venv and node_modules/.bin, and macOS's moves the
 * system's folders first, so `python3` was the system's, without the packages
 * `runtime:` declares. So the step's own values are put back once the profile
 * has run: its PATH first, as the agent's Bash tool has it, and what the
 * profile added after it.
 *
 * On the command's own first line, so bash's messages keep their line numbers.
 */
export function loginShellArgs(command: string, env: Record<string, string | undefined>): string[] {
  // Git Bash turns the Windows PATH into its own form itself, and its profile keeps it.
  if (process.platform === "win32") return ["-lc", command];
  const quote = (v: string) => `'${v.replaceAll("'", `'\\''`)}'`;
  const back = RUNTIME_VARS.flatMap((k) => (env[k] ? [`${k}=${quote(env[k])}`] : []));
  if (env.PATH) back.unshift(`PATH=${quote(env.PATH)}"\${PATH:+:$PATH}"`);
  return ["-lc", back.length ? `export ${back.join(" ")}; ${command}` : command];
}

// ------------------------------------------------------------ the shell on this computer

/** Where Git for Windows keeps bash, from its git.exe's folder (`cmd`, `bin` or `mingw64\\bin`). */
const GIT_BASH_FROM = [["..", "bin", "bash.exe"], ["..", "..", "bin", "bash.exe"], ["bash.exe"]];

/**
 * The bash a command runs in on this computer. Everywhere but Windows: "bash", found on PATH. On Windows Git's own:
 * its installer puts only git on PATH, so bash is looked for beside git, then where the installer puts it, then on
 * PATH — never System32's or WindowsApps' (WSL's: another computer, with other files). With none there, the place Git's
 * installer would put it: starting it fails (shellStartError says what to do), and no other bash is run instead.
 */
export function hostBash(o: { platform?: NodeJS.Platform; env?: Record<string, string | undefined>; exists?: (file: string) => boolean; named?: string } = {}): string {
  const { platform = process.platform, env = process.env, exists = fs.existsSync, named } = o;
  if (platform !== "win32") return named ?? "bash";
  const w = path.win32;
  const get = (name: string) => env[Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase()) ?? name];
  // The one the caller named (a POSIX path is none here), then the one the person named.
  for (const file of [named, get("CLAUDE_CODE_GIT_BASH_PATH")]) if (file && /^([a-z]:|\\\\)/i.test(file) && exists(file)) return file;
  const dirs = (get("PATH") ?? "").split(";").map((d) => d.replace(/^"|"$/g, "")).filter((d) => w.isAbsolute(d));
  const beside = dirs.filter((d) => exists(w.join(d, "git.exe"))).flatMap((d) => GIT_BASH_FROM.map((to) => w.join(d, ...to)));
  const local = get("LOCALAPPDATA");
  const installed = [get("ProgramFiles"), get("ProgramW6432"), local && w.join(local, "Programs")]
    .filter((d): d is string => Boolean(d))
    .map((d) => w.join(d, "Git", "bin", "bash.exe"));
  const wsl = /\\(system32|sysnative|windowsapps)\\/i;
  return [...beside, ...installed, ...dirs.map((d) => w.join(d, "bash.exe"))].find((file) => !wsl.test(file) && exists(file)) ?? w.join(get("ProgramFiles") ?? "C:\\Program Files", "Git", "bin", "bash.exe");
}

/** Why a command's shell did not start, with what to do where that is a missing bash on Windows. */
export function shellStartError(err: Error, cwd: string, platform: NodeJS.Platform = process.platform): string {
  // The same code is given for a folder that is gone: that is not a missing Git.
  return platform === "win32" && (err as NodeJS.ErrnoException).code === "ENOENT" && fs.existsSync(cwd)
    ? "commands on Windows need Git's bash, which is not on this computer. Install Git for Windows (https://git-scm.com/download/win), then start again"
    : err.message;
}

/** How a command's shell is started so that endShell can end all of it: a process group of its own; on Windows, which
 *  has none, no group and no console window of its own. */
export const shellSpawn = (platform: NodeJS.Platform = process.platform): { detached: boolean; windowsHide: boolean } => ({ detached: platform !== "win32", windowsHide: true });

/**
 * End a shell started with shellSpawn and what it started. Windows has no process groups and no SIGTERM: its own
 * taskkill ends the tree, and only while the shell itself lives — once it has ended, Windows may give its id to
 * another program, which is not ours to end. Never throws.
 */
export function endShell(child: Pick<ChildProcess, "pid" | "exitCode" | "signalCode" | "kill">, signal: NodeJS.Signals, platform: NodeJS.Platform = process.platform): void {
  if (!child.pid) return;
  try {
    if (platform !== "win32") return void process.kill(-child.pid, signal);
    if (child.exitCode === null && child.signalCode === null && !endWindowsTree(child.pid)) child.kill("SIGKILL");
  } catch {
    // already gone
  }
}

/** Windows' own way to end a process and all below it; false when it could not. */
export function endWindowsTree(pid: number): boolean {
  return spawnSync(path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 10_000 }).status === 0;
}
