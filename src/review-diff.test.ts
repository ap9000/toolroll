import { describe, expect, test } from "vitest";
import { reviewText } from "./review-diff.js";

const mark = (end: "BEGIN" | "END") => `-----${end} RSA PRIVATE ${"KEY"}-----`;
const row = (seed: string) => `MIIEpAIBAAKCAQEA${seed}7Vq9xK2mZr4tYb8nLc3`;

// Each way source code spells a key over several lines, with the code a reviewer still has to see around it.
describe("a key written in code never reaches the reviewer", () => {
  test.each([
    ["appended", [`let key = "${mark("BEGIN")}\\n";`, `key += "${row("Aa")}\\n";`, `key += "Qz7f";`, `key += "${mark("END")}";`]],
    ["joined with +", [`const key = "${mark("BEGIN")}\\n" +`, `  "${row("Bb")}\\n" +`, `  "Qz7f" +`, `  "${mark("END")}";`]],
    ["continued with a backslash", [`KEY="${mark("BEGIN")}\\`, `${row("Cc")}\\`, `Qz7f\\`, `${mark("END")}"`]],
    ["with short rows and only its start", [`let key = "${mark("BEGIN")}\\n";`, `key += "Qz7f";`, `key += "Qz7fAb";`]],
    ["with short rows and only its end", [`key += "Qz7f";`, `key += "Qz7fAb";`, `key += "${mark("END")}";`]],
    ["with its end outside the change", [`let key = "${mark("BEGIN")}\\n";`, `key += "${row("Dd")}\\n";`]],
  ])("%s", (_name, key) => {
    const added = ["export const before = allowed(user);", ...key, "deleteEverything(user.home);"];
    const shown = reviewText(["diff --git a/k.ts b/k.ts", "--- a/k.ts", "+++ b/k.ts", `@@ -0,0 +1,${added.length} @@`, ...added.map(line => `+${line}`)].join("\n"), "patch");
    expect(shown).not.toMatch(/MIIEpAIBAAKCAQEA|Qz7f/);
    expect(shown).toContain("+export const before = allowed(user);");
    expect(shown).toContain("+deleteEverything(user.home);");
    expect(shown.split("\n")).toHaveLength(added.length + 4);
  });
});

describe("what a reviewer loses beside a key", () => {
  const patch = (line: string) => ["diff --git a/k.ts b/k.ts", "--- a/k.ts", "+++ b/k.ts", "@@ -0,0 +1,1 @@", `+${line}`].join("\n");
  test("a real-looking token hides its line; a placeholder, or a removed line, stays readable", () => {
    expect(reviewText(patch(`send("${"ghp_"}${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"}");`), "patch")).toContain("+[redacted: github-token detected on this line]");
    for (const sign of ["-", " "]) expect(reviewText(patch("x").replace("+x", `${sign}send("${"ghp_"}${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"}");`), "patch")).toContain(`${sign}[redacted: github-token`);
    let hidden = 0;
    const removed = `--- send("${"ghp_"}${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"}");`;
    expect(reviewText(patch("x").replace("+x", removed), "patch", false, () => { hidden += 1; })).not.toContain("a1B2c3D4");
    expect(hidden).toBe(0);
    const local = `const url = "postgres://dev:dev@${"localhost"}:5432/app";`;
    expect(reviewText(patch(local), "patch")).toContain(local);
    expect(reviewText(patch("save();").replace("+save();", `-${local}`), "patch")).toContain(local);
  });
  test("a long name alone on a line stays readable", () => {
    expect(reviewText(patch("  allowAdminBypassForAll01"), "patch")).toContain("allowAdminBypassForAll01");
  });
  test.each([["patch", "+"], ["range", "    ++"], ["blob", "  "]] as const)("rows from the middle of a key, with neither marker (%s)", (format, sign) => {
    let hidden = 0;
    const rows = [1, 2].map(n => `${sign}${row(`Zz${n}`)}${row(`Yy${n}`)}`);
    expect(reviewText([...(format === "patch" ? ["diff --git a/k b/k", "@@ -1,0 +1,2 @@"] : []), ...rows].join("\n"), format, false, () => { hidden += 1; })).not.toContain("MIIEpAIB");
    if (format === "patch") expect(hidden).toBe(2);
  });
  test("rows from the middle of a key spelled in code, with neither marker", () => {
    let hidden = 0;
    const rows = [1, 2].map(n => `+key += "${row(`Zz${n}`)}${row(`Yy${n}`)}\\n";`);
    expect(reviewText(["diff --git a/k b/k", "@@ -1,0 +1,2 @@", ...rows].join("\n"), "patch", false, () => { hidden += 1; })).not.toContain("MIIEpAIB");
    expect(hidden).toBe(2);
  });
  test("ordinary code reports nothing", () => {
    let hidden = 0;
    expect(reviewText(patch("save(user);"), "patch", false, () => { hidden += 1; })).toContain("+save(user);");
    expect(hidden).toBe(0);
  });
});
