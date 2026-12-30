// One answer per opening, across every process (FOL-669, FOL-793).
//
// An opening — a budget gate, an approval gate — can be answered from several
// places at once: a person on the run page, the terminal, an emailed link,
// the approve_within: expiry sweep. Each reads the run, decides and writes,
// so two answers could both pass their checks and the last write won.
//
// The answer is therefore claimed first, in a place where only one claim can
// ever land: a row inserted only when absent (records port `stepClaim`, the
// run_step_state table), or, without a database, a file linked into place
// only when absent. The claim is the answer; the run record shows it.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { records } from "./records.ts";
import { workspaceDir } from "./places.ts";

const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

/** Where one kind of answer is kept: the records port's kind, and the
 *  folder under the run without a database. */
export interface ClaimPlace {
  kind: string;
  folder: string;
}

function claimFile(tenant: string, workspace: string, runId: string, place: ClaimPlace, key: string): string {
  if (!SAFE.test(runId) || !SAFE.test(key)) throw new Error(`${place.kind}: unsafe run or gate id`);
  return path.join(workspaceDir(tenant, workspace), "runs", runId, place.folder, `${key}.json`);
}

/**
 * Claim the one answer for `key`. Returns the answer that holds: `value`
 * itself when this call won, else the one already there (read through
 * `read`, which returns null for a value it cannot use). Never two.
 */
export async function claimOnce<T>(
  tenant: string,
  workspace: string,
  runId: string,
  place: ClaimPlace,
  key: string,
  value: T,
  read: (v: unknown) => T | null,
): Promise<T> {
  const port = records(tenant, workspace);
  // Claimed where it is read back: a port that cannot read a claim keeps
  // none, or a claim nobody could find would refuse every later answer.
  if (port?.async?.stepClaim && port.async.stepGet) {
    if (!SAFE.test(runId) || !SAFE.test(key)) throw new Error(`${place.kind}: unsafe run or gate id`);
    const held = read(await port.async.stepClaim(tenant, workspace, runId, place.kind, key, value));
    if (!held) throw new Error(`${place.kind}: the stored claim cannot be read`);
    return held;
  }
  const file = claimFile(tenant, workspace, runId, place, key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Written whole first, then linked into place: link() refuses an existing
  // name, so exactly one claim lands, and a reader never sees half of one.
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { flag: "wx" });
  try {
    fs.linkSync(tmp, file);
    return value;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const held = read(JSON.parse(fs.readFileSync(file, "utf8")));
    if (!held) throw new Error(`${place.kind}: the stored claim cannot be read`);
    return held;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** The answer claimed for `key`, or null: nobody has answered it. */
export async function storedOnce<T>(
  tenant: string,
  workspace: string,
  runId: string,
  place: ClaimPlace,
  key: string,
  read: (v: unknown) => T | null,
): Promise<T | null> {
  if (!SAFE.test(runId) || !SAFE.test(key)) return null;
  const port = records(tenant, workspace);
  if (port?.async?.stepClaim && port.async.stepGet) return read(await port.async.stepGet(tenant, workspace, runId, place.kind, key));
  try {
    return read(JSON.parse(fs.readFileSync(claimFile(tenant, workspace, runId, place, key), "utf8")));
  } catch {
    return null;
  }
}
