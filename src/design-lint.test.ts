import { expect, test } from "vitest";
import { designIssues } from "../scripts/design-lint.mjs";

test.each([
  ['const x = <KButton variant={busy ? "ghost" : "outline"}/>', "tsx", ["outline-button"]],
  ['const x = <a href="/settings#add"/>', "tsx", []],
  ['const flow = {zone:{color: "blue"}}', "ts", []],
  ['.x { color: rebeccapurple; background: white; }', "css", ["raw-color", "raw-color"]],
  ['.x { color: inherit; fill: currentColor; background: transparent; }', "css", []],
  ['const x = <p style={{color: "red"}} />', "tsx", ["raw-color"]],
  ['const order = "Order #1042"', "ts", []],
  ['.x { color: #abcdef; background: rgb(1 2 3); }', "css", ["raw-color", "raw-color"]],
  ['/* color: #fff */ .x { color: var(--tr-text-primary); }', "css", []],
  ['const x = <p style={{color: "#aaa"}} />', "tsx", ["raw-color"]],
  ['Color(red: 0, green: 1, blue: 0); Color(hex: 0xabc123)', "swift", ["raw-color", "raw-color"]],
  ['let key = EventHotKeyID(signature: 0x54524D42, id: 2)', "swift", []],
  ['let ink = "#abc123"; Color(hex: 0x54524D42)', "swift", ["raw-color", "raw-color"]],
  ['let c = Color.accentColor // 0xff0000', "swift", []],
  ['fn color() { Color::Rgb(1, 2, 3); }', "rs", ["raw-color"]],
  ['import { KButton as B } from "../ui/kit/k-button.js"', "tsx", ["kit-import"]],
  ['import { KButton } from "../ui/kit/index.js"', "tsx", []],
  ['function KChip() {return null}', "tsx", ["kit-import"]],
  ['const A = () => <><KButton variant="primary"/><KLinkButton variant={"primary"}/></>', "tsx", ["multiple-primary"]],
  ['const A = () => ok ? <KButton variant="primary"/> : <KButton variant="primary"/>', "tsx", []],
  ['const A = () => <KButton variant="primary"/>; const B = () => <KButton variant="primary"/>', "tsx", []],
] as const)("design lint checks %s", (source, ext, expected) => {
  expect(designIssues(`src/browser/views/example.${ext}`, source).map(issue => issue.rule)).toEqual(expected);
});

test("project names and imports from outside the kit stay independent of the kit", () => {
  const path = "src/browser/views/custom.tsx";
  expect(designIssues(path, 'import { KSettingsRecord } from "./settings-form.js"')).toEqual([]);
  expect(designIssues(path, 'import { KButton } from "./unowned.js"').map(hit => hit.rule)).toEqual(["kit-import"]);
});
