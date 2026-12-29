import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { PREPARED_EVIDENCE_FILE, preparedWords, readInCheckout, readPreparedEvidence, writePreparedEvidence } from "./prepared-evidence.js";
import { parseProofAsWritten, proofKeeper, serializeProof } from "./proof.js";
import { answerOf } from "./structured-json.js";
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
  const path = `${half}.png`, bytes = png(640, 480, [40, 90, 200], true);
  writeFileSync(join(repo, path), bytes);
  const inventory = readPreparedEvidence(repo, commit(path), true)!;
  expect(inventory.files.map(one => one.path)).toEqual([PREPARED_EVIDENCE_FILE, path]);
  for (const platform of ["win32", "freebsd"] as const) {
    const problem = writePreparedEvidence(repo, "proof.json", inventory, platform);
    expect(problem).toMatch(/screenshots.*run.*Mac.*Linux/i);
    expect(readInCheckout(repo, path, bytes.length, platform)).toEqual({ ok: false, missing: false, problem });
    expect(existsSync(join(repo, "proof.json"))).toBe(false);
  }
  // The rest reads real files, which only these two systems can do safely.
  if (process.platform !== "darwin" && process.platform !== "linux") return;
  const link = join(repo, "linked");
  symlinkSync(repo, link, "junction");
  expect.soft(readInCheckout(link, path, bytes.length).ok).toBe(true);
  expect(readInCheckout(link, `linked/${path}`, bytes.length).ok).toBe(false);
  bytes.writeUInt8(0, 0);
  writeFileSync(join(repo, path), bytes);
  expect(() => writePreparedEvidence(link, "proof.json", inventory)).toThrow(`${path} no longer matches`);
  expect(existsSync(join(repo, "proof.json"))).toBe(false);
});

test("a key in a part of the list that reading drops still takes its other half out of what is kept", () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "so-prepared-"))), git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).trim();
  dirs.push(repo);
  const key = ["AKIA", "Q7ZP".repeat(4)].join(""), half = "wJ4xQ7z7".repeat(5);
  git("init", "-q");
  writeFileSync(join(repo, "a.png"), png(640, 480, [40, 90, 200], true));
  writeFileSync(join(repo, PREPARED_EVIDENCE_FILE), `{"version":1,"screenshots":[{"path":"a.png","caption":"With ${key}","caption":"With ${half}"}]}`);
  git("add", "-A"); git("commit", "-qm", "pictures");
  const inventory = readPreparedEvidence(repo, git("rev-parse", "HEAD"), true)!;
  // Settlement reads the list again from the file this computer wrote, as builder.ts does.
  const again = parseProofAsWritten(answerOf(serializeProof(inventory.proof), inventory.held));
  if (!again.ok) throw new Error("not a proof");
  expect(proofKeeper(again, new Set())(again.proof).screenshots[0]).toMatchObject({ path: "a.png", caption: "With [redacted: long-value]" });
  expect(preparedWords(inventory, `${half}.png has a linked or missing parent directory.`)).not.toContain(half);
});
