import { fstatSync, lstatSync, mkdirSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { onRollback, requireAnswers } from "./asked-first.js";

/** Only undo a new entry we still own. Never remove a replacement or somebody else's contents. */
export function createdInSave(path: string, fd: number): void {
  const created = fstatSync(fd);
  onRollback(() => {
    const now = lstatSync(path, { throwIfNoEntry: false });
    if (now?.ino === created.ino && now.dev === created.dev) unlinkSync(path);
  });
}

export function makeSaveFolder(path: string): void {
  requireAnswers();
  path = resolve(path);
  const first = mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!first) return;
  const folders = [];
  for (let at = path; ; at = dirname(at)) {
    folders.push(at);
    if (at === first || dirname(at) === at) break;
  }
  for (const folder of folders.reverse()) {
    const created = lstatSync(folder);
    onRollback(() => {
      const now = lstatSync(folder, { throwIfNoEntry: false });
      if (now?.ino !== created.ino || now.dev !== created.dev) return;
      try { rmdirSync(folder); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error; }
    });
  }
}
