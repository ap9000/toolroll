/** One keymap (docs/plans/plain-toolroll.md P1.7 & Roadmap plan §6): one table for the console and the terminal UI,
 * with a frozen Linear parity assertion for all shared Roadmap shortcuts. */
import { describe, expect, test } from "vitest";
import { GLOBAL_SHORTCUTS, HELP_LINES, ROADMAP_SHORTCUTS, SHORTCUTS, keyWords } from "./keymap.js";

/** Frozen Linear parity table for every shared Roadmap action (plan-v4.md §6). */
const LINEAR_ROADMAP_PARITY: Readonly<Record<string, string>> = Object.freeze({
  "move-down": "j",
  "move-up": "k",
  open: "Enter",
  peek: "Space",
  escape: "Escape",
  "toggle-layout": "Cmd+B",
  "toggle-inspector": "Cmd+I",
  search: "/",
  "go-inbox": "g i",
  "go-mine": "g m",
  "go-next": "g b",
  "go-done": "g d",
  "go-project": "g p",
  "go-views": "g s",
  select: "x",
  create: "c",
  status: "s",
  priority: "p",
  "label-add": "l",
  "label-remove": "Shift+L",
  assign: "a",
  "assign-me": "i",
  edit: "e",
  rename: "r",
  due: "Cmd+D",
  project: "Shift+P",
  comment: "Cmd+M",
  submit: "Cmd+Enter",
  "copy-id": "Cmd+.",
  "copy-url": "Shift+Cmd+,",
  "dep-relates": "m r",
  "dep-blocks": "m x",
  "dep-blocked-by": "m b",
  promote: "t",
  filter: "f",
  "filter-clear-last": "Shift+F",
  "filter-clear-all": "Opt+Shift+F",
});

describe("one table", () => {
  test("global keys include c (alias of n) and g r (/roadmap), with no legacy c accept line", () => {
    expect(GLOBAL_SHORTCUTS.map(one => one.keys)).toEqual(["n", "c", "a", "b", "r", "p", "/", "g h", "g t", "g r", "g l", "g c", "g a", "g s", "g b", "g i", "t", "g j", "[", "]", "?"]);
    for (const one of SHORTCUTS) {
      expect(["global", "roadmap"]).toContain(one.scope);
      expect(one.web.kind, `${one.scope}:${one.keys}`).toMatch(/^(go|press|search|help|panel|roadmap)$/);
      if (typeof one.tui !== "string") expect(one.tui.none, `${one.scope}:${one.keys}`).not.toBe("");
    }
    expect(HELP_LINES.join("\n")).not.toContain("accept the result");
  });

  test("the terminal's global keys are read from the shared shortcut table", () => {
    for (const one of GLOBAL_SHORTCUTS.filter(row => typeof row.tui === "string")) {
      expect(HELP_LINES.some(line => line.split(/\s{2,}/)[0]!.split(", ").includes(keyWords(one.keys))), one.keys).toBe(true);
    }
    const says = HELP_LINES.map(line => line.split(/\s{2,}/).slice(1).join(" "));
    expect(new Set(says).size).toBe(says.length);
  });

  test("Roadmap scope matches the frozen Linear shortcut parity table exactly with zero duplicate keys", () => {
    const seenKeys = new Set<string>();
    const actual: Record<string, string> = {};
    for (const row of ROADMAP_SHORTCUTS) {
      expect(seenKeys.has(row.keys), `duplicate Roadmap key ${row.keys}`).toBe(false);
      seenKeys.add(row.keys);
      if (row.web.kind === "roadmap") {
        actual[row.web.action] = row.keys;
      }
    }
    expect(actual).toEqual(LINEAR_ROADMAP_PARITY);
    // Cmd+K and ? are also present on Roadmap scope
    expect(ROADMAP_SHORTCUTS.some(r => r.keys === "Cmd+K" && r.web.kind === "search")).toBe(true);
    expect(ROADMAP_SHORTCUTS.some(r => r.keys === "?" && r.web.kind === "help")).toBe(true);
  });
});
