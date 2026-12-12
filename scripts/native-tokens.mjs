// Run after syncing the System. Use --check to verify the committed Swift source.
import { readFileSync, writeFileSync } from "node:fs";

const css = readFileSync(new URL("../src/design/tokens.css", import.meta.url), "utf8");
const output = new URL("../swift/ToolrollShared/Sources/ToolrollSharedUI/NativeTokens.swift", import.meta.url);
const colors = ["ground", "paper", "raised", "ink", "on-signal", "muted", "line", "input-line",
  "neutral-ink", "neutral-soft", "live", "success", "danger", "composer", "code-bg", "selection"];
const radii = ["sm", "md", "card", "sheet", "badge", "full"];

function values(selector) {
  const block = css.split(selector)[1]?.split("}")[0];
  if (!block) throw new Error(`Missing token block ${selector}`);
  return new Map([...block.matchAll(/--so-([\w-]+):\s*([^;]+);/g)].map(([, key, value]) => [key, value.trim()]));
}

const light = values(":root {");
const dark = values(':root[data-theme="dark"] {');
function color(theme, key) {
  const value = theme.get(key);
  if (!/^#[\da-f]{6}$/i.test(value)) throw new Error(`Expected an sRGB color for --so-${key}`);
  return "0x" + value.slice(1).toUpperCase();
}
function radius(key) {
  const name = "radius-" + key;
  const value = light.get(name);
  if (!/^\d+(\.\d+)?px$/.test(value) || (dark.has(name) && dark.get(name) !== value)) {
    throw new Error(`Expected one pixel radius for --so-${name}`);
  }
  return value.slice(0, -2);
}
const camel = (key) => key.replace(/-(\w)/g, (_, char) => char.toUpperCase());
const swift = [
  "// Generated from src/design/tokens.css by node scripts/native-tokens.mjs.",
  "import SwiftUI",
  "",
  "public enum NativeTokens {",
  ...colors.map((key) => `    public static let ${camel(key)} = ToolrollColor.dynamic(light: ${color(light, key)}, dark: ${color(dark, key)})`),
  "",
  "    public enum Radius {",
  ...radii.map((key) => `        public static let ${key}: CGFloat = ${radius(key)}`),
  "    }",
  "}",
  "",
].join("\n");

if (process.argv.includes("--check")) {
  if (readFileSync(output, "utf8") !== swift) throw new Error("Run node scripts/native-tokens.mjs to update SwiftUI.");
} else {
  writeFileSync(output, swift);
}
