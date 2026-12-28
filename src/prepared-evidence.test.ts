import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { PREPARED_EVIDENCE_FILE, readPreparedEvidence } from "./prepared-evidence.js";
import { png } from "../test/canvas-fixture.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("a picture is found only by the name its list gives it, and the refusal shows no key", () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "so-prepared-"))), git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).trim();
  dirs.push(repo);
  const key = ["AKIA", "Q7ZP".repeat(4)].join(""), half = "wJ4xQ7z7".repeat(5);
  const commit = (path: string) => {
    writeFileSync(join(repo, PREPARED_EVIDENCE_FILE), JSON.stringify({ version: 1, screenshots: [{ path, caption: `Signed in with ${key}` }] }));
    git("add", "-A"); git("commit", "-qm", "pictures");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  writeFileSync(join(repo, "[redacted: long-value].png"), png(640, 480, [40, 90, 200], true));
  const missing = commit(`${half}.png`);
  let said = "";
  try { readPreparedEvidence(repo, missing, true); } catch (error) { said = String(error); }
  expect(said).toContain("[redacted: long-value].png is not committed");
  expect(said).not.toContain(half);
  // The same long name is found once it is committed.
  writeFileSync(join(repo, `${half}.png`), png(640, 480, [40, 90, 200], true));
  expect(readPreparedEvidence(repo, commit(`${half}.png`), true)?.files.map(one => one.path)).toEqual([PREPARED_EVIDENCE_FILE, `${half}.png`]);
});
