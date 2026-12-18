import path from "node:path";
import { toolSort } from "./tool-sort.ts";

export function retiredToolPath(file: string, data: Record<string, unknown>, content: string): string | undefined {
  const definition = /^(?:library\/)?tools\/(?:[^/]+\.md|([^/]+)\/tool\.md)$/.exec(file);
  const run = data.run;
  if (!definition) return;
  const sort = toolSort(data, content)?.sort;
  if (sort === "mcp") return retiredMcpPath(data);
  if (typeof run !== "string" || sort !== "code") return;
  const base = definition[1] ? "tools/" + definition[1] : "agents/agent";
  const qualified = /^\/?(?:project|workspace|organization|account|library)\/(.*)$/.exec(run);
  const rel = path.posix.normalize(qualified ? qualified[1]! : base + "/" + run);
  if (/^(?:shared|library)\//.test(run) || /^(?:agents\/[^/]+\/|library\/)?scripts(?:\/|$)/.test(rel)) {
    return `run: ${run} targets a retired scripts directory. Put the program beside tool.md and use its relative path.`;
  }
}

function interpreterProgram(command: string, args: unknown[]): string | undefined {
  const name = path.posix.basename(command);
  if (!/^(?:node|bun|deno|ruby|python(?:[23](?:\.\d+)?)?|bash|sh)$/.test(name)) return;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg !== "string") return;
    if (arg === "--") {
      const next = args[i + 1];
      return typeof next === "string" ? next : undefined;
    }
    if (arg === "-") return;
    if (name.startsWith("python")) {
      if (/^-[cm]/.test(arg)) return;
      if (arg === "-W" || arg === "-X") { i++; continue; }
    } else if (name === "sh" || name === "bash") {
      if (/^-[a-zA-Z]*c/.test(arg)) return;
      if (/^(?:[-+]o|[-+]O|--rcfile|--init-file)$/.test(arg)) { i++; continue; }
    } else {
      if (/^(?:--eval|--print|--run)(?:=|$)/.test(arg) || /^-e/.test(arg) || (name === "node" && /^-p/.test(arg))) return;
      if (/^(?:-r|--require|--import|--loader|--env-file|--conditions|-C|-I)$/.test(arg)) { i++; continue; }
      if ((name === "deno" || name === "bun") && arg === "run") continue;
    }
    if (!arg.startsWith("-")) return arg;
  }
}

function retiredMcpPath(data: Record<string, unknown>) {
  if (typeof data.command === "string" && !data.url) {
    const args = Array.isArray(data.args) ? data.args : [];
    const program = interpreterProgram(data.command, args);
    const retired = [data.command, program].find(arg => {
      if (typeof arg !== "string") return false;
      const target = /^\/?(?:project|workspace|library|organization|account)\//.test(arg) ? path.posix.normalize(arg) :
        path.posix.resolve("/workspace/agents/agent", arg);
      return /^\/?(?:project|workspace|library|organization|account)\/(?:agents\/[^/]+\/)?scripts(?:\/|$)/.test(target);
    });
    if (retired) return `The MCP server references ${retired}. Move the program and update its command or arguments.`;
  }
}

export function retiredInlineMcpPaths(servers: unknown): string[] {
  if (!servers || typeof servers !== "object") return [];
  return Object.entries(servers).flatMap(([name, value]) => {
    const issue = value && typeof value === "object" ? retiredMcpPath(value) : undefined;
    return issue ? [name + ": " + issue] : [];
  });
}

export function assertCurrentToolPath(file: string, data: Record<string, unknown>, content: string) {
  const message = retiredToolPath(file, data, content);
  if (message) throw Object.assign(new Error(file + ": tool/scripts-field — " + message), { status: 400 });
}

/** Literal command arguments for migration checks. Quoted words stay together;
 * reply assertions and text printed by echo or printf aren't file references. */
export function flowCommandPaths(step: { agent?: string; run?: string; verify?: string }, includeArguments = false): string[] {
  const paths: string[] = [];
  for (const [key, value] of Object.entries({ run: step.run, verify: step.verify })) {
    if (!value) continue;
    if (key === "verify" && /^(contains|not-contains|matches|judge):/.test(value)) continue;
    if (key === "verify" && value.startsWith("file:")) {
      paths.push(value.slice(5).trim().replace(/^(["'])([\s\S]*)\1$/, "$2"));
      continue;
    }
    let start = true;
    let command = "";
    let cwd = "";
    const operandPath = (file: string) => !cwd || path.posix.isAbsolute(file) ? file : path.posix.join(cwd, file);
    const parentDirs: string[] = [];
    const pushedDirs: string[] = [];
    let fileOperand = false;
    let wantProgram = false;
    let optionValue: "module" | "path" | "value" | undefined;
    let grepPatternSeen = false;
    const moduleFile = (arg: string) => /^(?:\.{1,2}\/|\/)/.test(arg);
    let comment = false;
    let hereString = false;
    const tokens = value.match(/(?:\\.|"(?:(?:\\.)|[^"\\])*"|'[^']*'|[^\s'"\\;&|()<>])+|<<<|[<>]|[;&|()\n]+/g) ?? [];
    for (const token of tokens) {
      if (token.startsWith("#")) comment = true;
      if (comment && !token.includes("\n")) continue;
      if (token === "<<<") {
        hereString = true;
        continue;
      }
      if (/^[;&|()<>\n]+$/.test(token)) {
        for (const op of token) {
          if (op === "(") parentDirs.push(cwd);
          if (op === ")") cwd = parentDirs.pop() ?? cwd;
        }
        comment = false;
        start = true;
        continue;
      }
      if (hereString) {
        hereString = false;
        continue;
      }
      const word = token.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g,
        (_, single, double, escaped) => single ?? double?.replace(/\\(["\\$`])/g, "$1") ?? escaped);
      const first = start;
      if (start) {
        if (/^(?:env|exec|command|if|then|else|elif|do|while|until|!)$/.test(word) || /^[A-Za-z_][A-Za-z_0-9]*=/.test(word)) continue;
        command = word;
        grepPatternSeen = false;
        optionValue = undefined;
        fileOperand = false;
        if (command === "popd") cwd = pushedDirs.pop() ?? cwd;
        wantProgram = /^(?:node|python(?:[23](?:\.\d+)?)?|bash|sh|ruby|bun|deno|source|\.)$/.test(path.posix.basename(word));
        start = false;
      } else if (command === "cd" || command === "pushd") {
        if (command === "pushd") pushedDirs.push(cwd);
        cwd = path.posix.isAbsolute(word) || /^(project|workspace|organization|account)(?:\/|$)/.test(word) ? word : path.posix.join(cwd || "workspace/agents/" + (step.agent ?? "agent"), word);
        command = "";
        continue;
      }
      if (optionValue) {
        if (optionValue === "path" || (optionValue === "module" && moduleFile(word))) paths.push(operandPath(word));
        optionValue = undefined;
        continue;
      }
      if (!first && wantProgram && /^(?:-r|--require|--import|--loader|--env-file)(?:=|$)/.test(word)) {
        const split = word.indexOf("=");
        const envFile = word.split("=")[0] === "--env-file";
        if (split < 0) optionValue = envFile ? "path" : "module";
        else {
          const optionPath = word.slice(split + 1);
          if (envFile || moduleFile(optionPath)) paths.push(operandPath(optionPath));
        }
        continue;
      }
      if (!first && wantProgram && /^(?:--run|--eval)=/.test(word)) {
        wantProgram = false;
        continue;
      }
      if (!first && wantProgram && /^(?:--conditions|-C|-W|-X|-o|\+o|-O|\+O|--run|-e|--eval|-c)$/.test(word)) {
        optionValue = "value";
        if (["--run", "-e", "--eval", "-c"].includes(word)) wantProgram = false;
        continue;
      }
      if ((command === "test" || command === "[") && /^-[abcdefgGhLprsSuwx]$/.test(word)) {
        fileOperand = true;
        continue;
      }
      if (!first && command === "grep" && !includeArguments) {
        const pattern = /^(?:-[qivEFnxlsHh]*([fe])(.*)|--(file|regexp)(?:=(.*))?)$/.exec(word);
        if (pattern) {
          grepPatternSeen = true;
          const isFile = pattern[1] === "f" || pattern[3] === "file";
          const attached = pattern[1] ? pattern[2] || undefined : pattern[4];
          if (attached === undefined) optionValue = isFile ? "path" : "value";
          else if (isFile) paths.push(operandPath(attached));
          continue;
        }
        if (/^-[qivEFnxlsHh]+$/.test(word) || word === "--") continue;
        if (word.startsWith("-")) command = "";
        else if (grepPatternSeen) paths.push(operandPath(word));
        else grepPatternSeen = true;
        continue;
      }
      const program = !first && wantProgram && !word.startsWith("-") && !(command === "deno" && word === "run");
      if (program) wantProgram = false;
      if ((first || program || fileOperand || includeArguments || ["cat", "cp", "mv", "rm", "chmod", "stat", "ls"].includes(command)) && !["echo", "printf", "cd"].includes(command)) {
        paths.push(operandPath(word));
      }
      fileOperand = false;
    }
  }
  return paths;
}

export function retiredFlowPaths(step: { agent?: string; run?: string; verify?: string }): string[] {
  return flowCommandPaths(step).filter(target => {
    const norm = path.posix.normalize(target);
    if (norm.startsWith("/") && !/^\/(?:project|workspace|library|organization|account)(?:\/|$)/.test(norm)) return false;
    const rel = /^\/?(?:project|workspace|library|organization|account)(?:\/|$)/.test(norm) ? norm.replace(/^\//, "") :
      path.posix.join("workspace/agents", step.agent ?? "agent", norm);
    return /^(?:(?:project|workspace)\/(?:agents\/[^/]+\/)?|library\/|organization\/|account\/)scripts(?:\/|$)/.test(rel);
  });
}
