// Which of a project's stored files a step is given (2 Jan 2027).
//
// Every step was handed a copy of the whole storage/, and the whole of it came
// back. A project holding 422 MB of video, with two flows that looked for work
// every five minutes, moved about 240 GB a day each way to answer "nothing to do".
//
// Two rules now. What comes back is only what the step changed: the sandbox is
// told the sha of every large file it was handed and leaves out the ones that
// still match (UNCHANGED_TAR_JS). What goes in is decided by the flow line's
// `inputs:`: with one, a large file it does not name stays behind. Small files
// always go, and a line without `inputs:` is given everything, as before.

import fs from "node:fs";
import path from "node:path";
import { globMatcher } from "./engine-tools.ts";
import { LARGE_FILE_BYTES, knownFileSha, largeFilesUnder } from "./file-sha.ts";

// Only the machine's own separator: a backslash is a letter of a name on Linux.
const posix = (rel: string) => rel.split(path.sep).join("/");

/** The large files under storage/ that `inputs:` does not name, by their
 *  project-relative path, and their size together. `inputs` undefined: none. */
export function storageLeftOut(root: string, inputs: string[] | undefined): { paths: Set<string>; bytes: number } {
  const paths = new Set<string>();
  let bytes = 0;
  if (!inputs) return { paths, bytes };
  let named: ((rel: string) => boolean)[];
  try {
    named = inputs.flatMap((g) => {
      const glob = g.replace(/\/+$/, "");
      // A folder named as one is all that is in it. A pattern is only itself:
      // storage/* is not the whole tree. `[` is a letter here, as in globMatcher.
      return /[*?{]/.test(glob) ? [globMatcher(glob)] : [(rel: string) => rel === glob || rel.startsWith(`${glob}/`)];
    });
  } catch {
    return { paths, bytes }; // a pattern that cannot be read leaves nothing out
  }
  const storage = path.join(root, "storage");
  for (const abs of largeFilesUnder(storage)) {
    const rel = posix(path.relative(root, abs));
    if (named.some((is) => is(rel))) continue;
    paths.add(rel);
    bytes += fs.lstatSync(abs, { throwIfNoEntry: false })?.size ?? 0;
  }
  return { paths, bytes };
}

/** What the trail says of it. */
export function leftOutLine(left: { paths: Set<string>; bytes: number }): string {
  const n = left.paths.size;
  return `storage: ${n} large file${n === 1 ? "" : "s"} (${Math.round(left.bytes / 1e6)} MB) not brought — inputs: does not name ${n === 1 ? "it" : "them"}`;
}

/** The large stored files a step was handed, path → sha256, for the sandbox to
 *  leave out of what it sends back. `baseline` is what applyContainerChanges
 *  takes: the folder handed in (hashed ahead by warmTree), or its record.
 *  `handedBack`: what a delegated job's reply put there mid-step. Those start
 *  from the job's bytes, not the first ones, so they always come back: a step
 *  that put the first ones back has changed the file. */
export function handedLargeFiles(baseline: string | Record<string, string> | undefined, handedBack: Record<string, unknown> = {}): [string, string][] {
  if (!baseline) return [];
  // A name with a line break could not be told to tar as one line.
  const usable = (rel: string) => rel.startsWith("storage/") && !Object.hasOwn(handedBack, rel) && !/[\r\n\\]/.test(rel);
  if (typeof baseline !== "string") return Object.entries(baseline).filter(([rel]) => usable(rel));
  const out: [string, string][] = [];
  for (const abs of largeFilesUnder(path.join(baseline, "storage"))) {
    const rel = posix(path.relative(baseline, abs));
    const sha = usable(rel) ? knownFileSha(abs) : null;
    if (sha) out.push([rel, sha]);
  }
  return out;
}

/**
 * The sandbox's half: packs the folder argv[1] as a tar on stdout, without the
 * large files that still hold the bytes stdin's `[[path, sha], …]` says they
 * were handed with. A file left out reads as unchanged to
 * applyContainerChanges, which never deletes, so a wrong answer here can only
 * cost the step its own change; anything that cannot be compared is packed.
 * --hard-dereference: see packArgs in the platform's run-k8s.ts.
 */
export const UNCHANGED_TAR_JS =
  `const fs=require("fs"),p=require("path"),c=require("crypto"),cp=require("child_process");` +
  `const root=process.argv[1];let list=[];try{list=JSON.parse(fs.readFileSync(0,"utf8"))}catch{}` +
  `const buf=Buffer.allocUnsafe(1048576);const skip=[];` +
  `for(const [rel,sha] of list){let fd;try{const f=p.join(root,rel);const st=fs.lstatSync(f);` +
  `if(!st.isFile()||st.size<${LARGE_FILE_BYTES})continue;fd=fs.openSync(f,"r");const h=c.createHash("sha256");` +
  `for(let n;(n=fs.readSync(fd,buf,0,buf.length,null))>0;)h.update(buf.subarray(0,n));` +
  `if(h.digest("hex")===sha)skip.push("./"+rel)}catch{}finally{if(fd!==undefined)fs.closeSync(fd)}}` +
  `const t=cp.spawn("tar",["-cf","-","--hard-dereference","--anchored","--no-wildcards","-X","-","-C",root,"."],{stdio:["pipe","inherit","inherit"]});` +
  `t.stdin.on("error",()=>{});t.stdin.end(skip.map(s=>s+"\\n").join(""));` +
  `t.on("error",e=>{console.error(e.message);process.exit(1)});t.on("close",s=>process.exit(s===null?1:s));`;
