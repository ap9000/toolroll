/** The secret shapes the iPhone hides from widgets, the Lock Screen, Live Activities and Siri (CompanionSecretRedactor)
 * are the Mac's: both run test/fixtures/companion-secrets.json. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { privateKeys } from "../../test/key-formats.js";
import { scanForSecrets } from "../evidence.js";
import { SECRET_PATTERNS } from "../secret-shapes.js";

type Row = { name: string; text: string; secret: boolean; phoneOnly?: boolean };

const table = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "test", "fixtures", "companion-secrets.json"), "utf8")) as { cases: Row[] };

describe("the shared secret table (the phone runs the same one)", () => {
  test.each(table.cases.filter(row => !row.phoneOnly).map(row => [row.name, row.text, row.secret] as const))("%s", (_name, text, secret) => {
    expect(scanForSecrets(text).length > 0).toBe(secret);
  });

  test("the phone's list is the Mac's, and the table has every kind of private key", () => {
    const phone = readFileSync(join(import.meta.dirname, "../../swift/ToolrollShared/Sources/ToolrollShared/CompanionSecretRedactor.swift"), "utf8").split("macPatterns: [JSPattern] = [")[1]!.split("\n    ]")[0]!;
    expect([...phone.matchAll(/source: #"(.*)"#(?:, flags: "(\w+)")?\)/g)].map(([, source, flags = ""]) => ({ source, flags }))).toEqual(SECRET_PATTERNS.map(({ pattern: { source, flags } }) => ({ source, flags })));
    for (const make of Object.values(privateKeys)) {
      const first = make("table").text.split("\n")[0]!.replace(/: ssh-.*/, ":");
      expect(table.cases.some(row => row.secret && row.text.includes(first)), first).toBe(true);
    }
  });
});
