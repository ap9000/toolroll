/**
 * The public tree names no real person's computer (docs/plans/public-release.md, slice 2). Every tracked text file is
 * read against a short rule table (scripts/public-names.mjs): home folders, macOS possessive computer names,
 * `-localdomain` worker names and real tailnet names. Git history keeps what it has; this guard holds the current tree.
 * A path a fixture needs uses one of the placeholder names there (or `~/`, `<you>`), never someone's real account.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { namesIn as findings } from "../scripts/public-names.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Tracked text files: git's index, minus anything with a NUL byte near the start (images, archives, fonts). */
function trackedText(): { path: string; text: string }[] {
  const paths = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
  return paths.flatMap(path => {
    let bytes: Buffer;
    try { bytes = readFileSync(join(ROOT, path)); } catch { return []; } // deleted in the working tree, not yet staged
    return bytes.subarray(0, 8000).includes(0) ? [] : [{ path, text: bytes.toString("utf8") }];
  });
}

test.each([
  ["/Users/jdoe/Developer/app", ["home folder: /Users/jdoe"]],
  ["HOME=/home/jdoe", ["home folder: /home/jdoe"]],
  ["C:\\\\Users\\\\jdoe\\\\app", ["home folder: C:\\\\Users\\\\jdoe"]],
  ["Janes-MacBook-Pro.local and janesmacstudio", ["computer name: Janes-MacBook", "computer name: janesmacstudio"]],
  ["Jane’s MacBook Pro and Jane's Mac Studio", ["computer name: Jane’s MacBook", "computer name: Jane's Mac Studio"]],
  ["worker janesmac-localdomain claimed it", ["worker name: janesmac-localdomain"]],
  ["https://box.tail9f3e2.ts.net", ["tailnet name: tail9f3e2.ts.net"]],
  // Placeholders, system accounts and fixture tailnets pass; so do a runner named after a product.
  ["/Users/someone/code /home/linuxbrew/.linuxbrew /Users/runner/work C:\\Users\\a ~/Projects <your-mac>", []],
  ["mac.tail1234.ts.net mac-studio studio-a.localdomain", []],
  // A person's Mac in prose is not a computer name.
  ["it runs on Alex's Mac, a Mac Studio", []],
])("the rule table on %j", (text, expected) => {
  expect(findings(text)).toEqual(expected);
});

test("no tracked text file names a real home folder, computer or tailnet", () => {
  const self = "src/public-hygiene.test.ts";
  const hits = trackedText().filter(file => file.path !== self).flatMap(file =>
    file.text.split("\n").flatMap((line, index) => findings(line).map(found => `${file.path}:${index + 1} ${found}`)));
  expect(hits).toEqual([]);
});
