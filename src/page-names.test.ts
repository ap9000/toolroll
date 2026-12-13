/** DESIGN.md and the shipping navigation name / Home. Keep the old page instructions out of the app. */
import { browserNavigationOf } from "./browser-workspace.js";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

/** Phrases that name the retired pages as places to go. */
const RETIRED = [/Home has what needs you/, /Tasks has every task/, /\bin Tasks[.\s]/, /Open in Tasks/, /more in Tasks/, /back in Tasks/];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

describe("page names", () => {
  test("Home opens the root and no copy sends a person to a retired page", () => {
    expect(browserNavigationOf("/").find(page => page.active)).toMatchObject({ label: "Home", href: "/" });
    const root = new URL(".", import.meta.url).pathname;
    const found: string[] = [];
    for (const file of sources(root)) {
      // Comments say how things came to be; only strings a person reads count.
      const strings = readFileSync(file, "utf8").split("\n").filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n").match(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g) ?? [];
      for (const one of strings) for (const phrase of RETIRED) if (phrase.test(one)) found.push(`${file.slice(root.length)}: ${one.slice(0, 120)}`);
    }
    expect(found).toEqual([]);
  });
});
