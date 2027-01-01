import { readFileSync, readdirSync } from "node:fs";
import { expect, test } from "vitest";
import { designFiles, checkContrast } from "../scripts/design-tokens.mjs";
import { retiredProperties } from "../scripts/design-rename.mjs";
import { HEADLINES, OPEN_RESULT } from "./task-status.js";

const root = new URL("../", import.meta.url);
test("all generated language files are in sync", () => {
  expect([...retiredProperties().keys()], "Run node scripts/design-rename.mjs").toEqual([]);
  const files = designFiles();
  const assets = "swift/ToolrollShared/Sources/ToolrollSharedUI/Colors.xcassets";
  const catalog = readdirSync(new URL(assets, root), { recursive: true, encoding: "utf8" })
    .filter(path => path.endsWith(".json")).map(path => assets + "/" + path.replaceAll("\\", "/"));
  expect(Object.keys(files).sort()).toEqual([
    ...catalog,
    "src/design/command-vocabulary.ts",
    "src/design/themes.css",
    "src/design/palettes.ts",
    "src/design/theme.css",
    "src/design/tokens.css",
    "src/design/vocabulary.ts",
    "swift/ToolrollShared/Sources/ToolrollSharedUI/DesignTokens.swift",
    "tui/crates/toolroll-tui/src/theme_defaults.rs",
  ].sort());
  for (const [path, content] of Object.entries(files)) {
    expect(readFileSync(new URL(path, root), "utf8").replace(/\r\n/g, "\n"), `${path} is stale. Run node scripts/design-tokens.mjs`).toBe(content);
  }
});

test("each task headline resolves to a mark on every target", async () => {
  const { VOCABULARY } = await import("./design/vocabulary.js");
  const { notInstalled, ...tasks } = VOCABULARY.status;
  expect(Object.values(tasks).map(status => status.word)).toEqual(HEADLINES);
  expect(notInstalled.tui).not.toBe(VOCABULARY.status.waiting.tui);
  expect(VOCABULARY.verbs.openResult).toBe(OPEN_RESULT);
  for (const status of Object.values(VOCABULARY.status)) {
    for (const mark of [status.sf, status.web, status.tui]) expect(mark.length).toBeGreaterThan(0);
  }
});

test("generation rejects illegible text in either appearance", () => {
  for (const mode of ["light", "dark"] as const) {
    const tokens = JSON.parse(readFileSync(new URL("design/tokens.json", root), "utf8"));
    const separator = tokens.colors.separator.web[mode];
    tokens.colors.separator.web[mode] = tokens.colors["surface.raised"].web[mode];
    expect(() => checkContrast(tokens)).toThrow(/separator/);
    tokens.colors.separator.web[mode] = separator;
    tokens.colors["text.primary"].web[mode] = tokens.colors["surface.field"].web[mode];
    expect(() => checkContrast(tokens)).toThrow(/text.primary/);
  }
});

test("built-ins resolve both schemes, including a paired variant, and keep chrome intact", async () => {
  const { loadThemes } = await import("../scripts/design-tokens.mjs");
  const themes = loadThemes();
  expect(themes[0]!.id).toBe("system");
  expect(themes.length).toBeGreaterThanOrEqual(7);
  expect(themes.length).toBeLessThanOrEqual(11);
  expect(themes.some(t => t.id === "slate-glass")).toBe(true);
  expect(themes.some(t => t.id === "obsidian-ink")).toBe(true);
  for (const theme of themes) for (const scheme of ["light", "dark"] as const) {
    const colors = theme[scheme];
    expect(colors["terminal.ansi"]).toHaveLength(16);
    expect(new Set(colors["terminal.ansi"]).size).toBe(16);
    expect(colors).not.toHaveProperty("surface.window");
  }
  const night = themes.find(t => t.id === "night-ferry")!;
  expect(night.light).toEqual(themes.find(t => t.id === "salt-air")!.light);
  expect(night.dark).not.toEqual(themes.find(t => t.id === "salt-air")!.dark);
  const { derivedSurfaces } = await import("../scripts/design-tokens.mjs");
  for (const theme of themes.slice(1)) for (const scheme of ["light", "dark"] as const) {
    const derived = derivedSurfaces(theme[scheme], scheme);
    expect(derived["surface.window"]).not.toBe(derived["surface.cell"]);
    expect(derived["surface.cell"]).not.toBe(derived["surface.raised"]);
    expect(derived["surface.field"]).toMatch(/^#[0-9a-f]{6}$/);
  }
});

test("on the web every named theme repaints the window, cards, text, muted text and borders in both schemes; System leaves them be", async () => {
  const { loadThemes, derivedChrome } = await import("../scripts/design-tokens.mjs");
  const { paletteCSS } = await import("./design/palettes.js");
  expect(paletteCSS["system"]).toBe("");
  const roles = ["surface.window", "surface.cell", "surface.raised", "surface.field",
    "text.primary", "text.muted", "text.placeholder", "separator"];
  for (const theme of loadThemes().slice(1)) {
    const css = paletteCSS[theme.id]!;
    const day: Record<string, string> = derivedChrome(theme.light, "light"), night: Record<string, string> = derivedChrome(theme.dark, "dark");
    for (const role of roles) {
      const name = "--tr-" + role.replace(".", "-");
      expect(css, `${theme.id} ${name}`).toContain(`${name}: light-dark(${day[role]}, ${night[role]});`);
    }
    // The text is the theme's own foreground, never the shared one.
    expect(day["text.primary"]).toBe(theme.light["terminal.foreground"]);
    expect(night["text.primary"]).toBe(theme.dark["terminal.foreground"]);
  }
});

test("theme validation rejects chrome, incomplete palettes, broken pairs and low contrast", async () => {
  const { loadThemes } = await import("../scripts/design-tokens.mjs");
  const sample = JSON.parse(readFileSync(new URL("design/themes/salt-air.json", root), "utf8"));
  const withLight = (patch: object) => () => loadThemes([{ ...sample, light: { ...sample.light, ...patch } }]);
  for (const key of ["surface.window", "surface.cell", "status.needs", "separator", "surface.float"]) {
    expect(withLight({ [key]: "#ffffff" })).toThrow();
  }
  expect(withLight({ "terminal.ansi": ["#000000"] })).toThrow();
  expect(() => loadThemes([{ ...sample, dark: undefined, pair: "unknown" }])).toThrow(/pair/);
  expect(withLight({ "terminal.foreground": sample.light["terminal.background"] })).toThrow(/contrast/);
  expect(withLight({ "syntax.keyword": sample.light["surface.content"] })).toThrow(/contrast/);
});

test("the words that say how a thread stands read on every surface", async () => {
  const { checkContrast } = await import("../scripts/design-tokens.mjs");
  for (const key of ["text.needs", "text.working", "text.done", "text.failed"]) for (const mode of ["light", "dark"]) {
    const source = JSON.parse(readFileSync(new URL("design/tokens.json", root), "utf8"));
    expect(() => checkContrast(source)).not.toThrow();
    source.colors[key].web[mode] = "#808080";
    expect(() => checkContrast(source)).toThrow(`${mode} ${key} contrast`);
  }
});

test("the TUI resolves status roles from the source", () => {
  const { colors, tuiPalette } = JSON.parse(readFileSync(new URL("design/tokens.json", root), "utf8"));
  const { status } = JSON.parse(readFileSync(new URL("design/vocabulary.json", root), "utf8"));
  const rust = designFiles()["tui/crates/toolroll-tui/src/theme_defaults.rs"];
  for (const { role } of Object.values(status) as { role: string }[]) {
    const name = colors[role].tui;
    expect(tuiPalette[name]).toHaveProperty("highContrast");
    expect(rust).toContain(`role: super::Role::${name}`);
  }
});

test("build validation names stale targets without rewriting them", async () => {
  const { verifyDesignFiles } = await import("../scripts/design-tokens.mjs");
  expect(() => verifyDesignFiles()).not.toThrow();
  expect(() => verifyDesignFiles({ ...designFiles(), "src/design/themes.css": "outdated" })).toThrow(/themes.css.*design-tokens/);
});

test("shared type roles include a platform style and both web scales", () => {
  const { typography } = JSON.parse(readFileSync(new URL("design/tokens.json", root), "utf8"));
  for (const name of ["largeTitle", "title2", "headline", "body", "callout", "footnote", "caption", "mono", "libraryBody", "terminal"]) {
    expect(typography[name].apple).toBeTruthy();
    expect(typography[name].phone).toBeGreaterThanOrEqual(typography[name].desktop);
  }
});

test("optional button roles validate independently in either palette and preserve legacy themes", async () => {
  const { loadThemes } = await import("../scripts/design-tokens.mjs");
  const sample = JSON.parse(readFileSync(new URL("design/themes/salt-air.json", root), "utf8"));
  const load = (patch: object) => loadThemes([{ ...sample, ...patch }])[1]!;
  expect(load({})).toMatchObject({ ...sample, buttons: { shape: "capsule", style: "solid" } });
  for (const shape of ["capsule", "rounded", "square"]) for (const style of ["solid", "soft", "glass"]) {
    expect(load({ buttons: { shape, style } }).buttons).toEqual({ shape, style });
  }
  for (const buttons of [{ style: "clear" }, { shape: "circle" }, { opacity: 1 }, { shape: null }]) {
    expect(() => load({ buttons })).toThrow();
  }
  for (const mode of ["light", "dark"] as const) for (const role of ["primary", "secondary", "stop"]) for (const part of ["fill", "text"]) {
    const key = `button.${role}.${part}`;
    const withColor = (color: string) => load({ [mode]: { ...sample[mode], [key]: color } });
    expect(withColor("#123aBC")[mode][key]).toBe("#123aBC");
    for (const invalid of ["123456", "#abc", "#gggggg", "#12345678"]) expect(() => withColor(invalid)).toThrow();
  }
});
