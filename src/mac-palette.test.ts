/** The Mac's platform colors and the web's light and dark variants share one semantic role. */
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const { colors } = JSON.parse(read("design/tokens.json"));
const swift = read("mac/Sources/ToolrollApp/Theme.swift");
const generated = read("swift/ToolrollShared/Sources/ToolrollSharedUI/DesignTokens.swift");
const css = read("src/design/tokens.css");

test.each([
  ["ground", "surface.window"], ["paper", "surface.cell"], ["raised", "surface.raised"], ["field", "surface.field"],
  ["ink", "text.primary"], ["muted", "text.secondary"], ["line", "separator"],
  ["live", "status.working"], ["success", "status.done"], ["danger", "status.failed"],
  ["warning", "status.needs"], ["composer", "surface.raised"],
])("Mac %s and web use %s", (name, role) => {
  const token = role.replace(/\.([a-z])/g, (_, letter: string) => letter.toUpperCase());
  // The token is the default; a workspace theme's own colour for the same key wins over it (Theme.swift pick).
  // A named palette may supply its own surface; the System palette must still resolve to the shared token.
  const line = swift.split("\n").find((l) => l.includes(`public static var ${name}: Color {`)) ?? "";
  const direct = line.includes(`DesignTokens.${token}`);
  const viaPalette = line.includes(`colors.${token} }`) && new RegExp(`${token}: DesignTokens\\.${token}\\b`).test(generated);
  expect(direct || viaPalette, `${name} reads DesignTokens.${token} under the System theme`).toBe(true);
  const { apple, web } = colors[role];
  const expression = apple === "asset" ? `asset("${token}", light: 0x${web.light.slice(1)}, dark: 0x${web.dark.slice(1)})`
    : typeof apple === "string" ? `Color.${apple}`
    : typeof apple.mac === "object" ? `ToolrollColor.dynamic(light: 0x${apple.mac.light.slice(1)}, dark: 0x${apple.mac.dark.slice(1)})`
    : `Color(nsColor: .${apple.mac})`;
  expect(generated).toContain(`public static let ${token} = ${expression}`);
  const variable = "--tr-" + role.replace(".", "-");
  const light = css.split(":root {")[1]!.split("}")[0];
  const dark = css.split(':root[data-theme="dark"]')[1]!.split("}")[0];
  expect(light).toContain(`${variable}: ${web.light};`);
  expect(dark).toContain(`${variable}: ${web.dark};`);
});
