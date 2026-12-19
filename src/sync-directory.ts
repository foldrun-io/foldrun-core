import fs from "node:fs";

/** Persist a rename or link before publishing a dependent record. */
export function syncDirectory(directory: string): void {
  // Node on Windows cannot open a directory handle with fs.openSync.
  if (process.platform === "win32") return;
  const fd = fs.openSync(directory, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
