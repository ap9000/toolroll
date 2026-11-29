/**
 * The console stylesheet's rules for classes nothing draws any more were removed (phone speed, round 3). If code starts
 * drawing one of those classes again, its rules are gone: this fails, so the rule comes back with the markup instead of
 * the markup going unstyled. "Draws" is read the way the removal was decided: the class as a whole word anywhere in the
 * production source (templates, JSX, string tables), not as a `.class` selector reference.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

const REMOVED = ["ceremony-head", "chip-failed", "confirm-remove", "control-room-head", "next-pager", "pulse-stat", "put-away-cli", "resume-ceremony",
  "verdict-chip", "wb-group", "wb-meta", "wb-rail-head", "wb-reason", "wb-row", "wb-selected", "wb-title"];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(one => {
    const path = join(dir, one.name);
    if (one.isDirectory()) return sources(path);
    return /\.(ts|tsx|mjs|js)$/.test(one.name) && !one.name.includes(".test.") ? [path] : [];
  });
}

test("no removed console class is drawn by the production source again", () => {
  const root = join(import.meta.dirname, "..");
  const drawn: string[] = [];
  for (const file of sources(root)) {
    const text = readFileSync(file, "utf8");
    for (const name of REMOVED) {
      for (const match of text.matchAll(new RegExp(`(?<![A-Za-z0-9_-])${name}(?![A-Za-z0-9_-])`, "g"))) {
        if (text[match.index! - 1] === ".") continue;
        drawn.push(`${file.slice(root.length + 1)}: ${name}`);
      }
    }
  }
  expect(drawn, "a class whose console.css rules were removed is drawn again: restore its rules").toEqual([]);
  // And the sheet itself no longer carries them.
  const sheet = readFileSync(join(import.meta.dirname, "console.css"), "utf8");
  for (const name of REMOVED) expect(sheet, name).not.toMatch(new RegExp(`\\.${name}(?![A-Za-z0-9_-])`));
});
