/** One keymap (docs/plans/plain-toolroll.md P1.7): one table for the console and the terminal UI. */
import { describe, expect, test } from "vitest";
import { HELP_LINES, SHORTCUTS, keyWords } from "./keymap.js";

describe("one table", () => {
  test("the plan's keys, each with a console act and a terminal act or a named gap", () => {
    expect(SHORTCUTS.map(one => one.keys)).toEqual(["n", "a", "b", "r", "p", "/", "g h", "g t", "?"]);
    for (const one of SHORTCUTS) {
      expect(one.web.kind, one.keys).toMatch(/^(go|press|search|help)$/);
      if (typeof one.tui !== "string") expect(one.tui.none, one.keys).not.toBe("");
    }
  });

  test("the terminal's keys are read from the shared shortcut table", () => {
    for (const one of SHORTCUTS.filter(row => typeof row.tui === "string")) {
      expect(HELP_LINES.some(line => line.split(/\s{2,}/)[0]!.split(", ").includes(keyWords(one.keys))), one.keys).toBe(true);
    }
    const says = HELP_LINES.map(line => line.split(/\s{2,}/).slice(1).join(" "));
    expect(new Set(says).size).toBe(says.length);
  });
});
