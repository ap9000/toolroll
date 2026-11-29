/** The secret shapes the iPhone hides from widgets, the Lock Screen, Live Activities and Siri (CompanionSecretRedactor)
 * are the Mac's: both run test/fixtures/companion-secrets.json. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { scanForSecrets } from "../evidence.js";

type Row = { name: string; text: string; secret: boolean; phoneOnly?: boolean };

const table = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "test", "fixtures", "companion-secrets.json"), "utf8")) as { cases: Row[] };

describe("the shared secret table (the phone runs the same one)", () => {
  test.each(table.cases.filter(row => !row.phoneOnly).map(row => [row.name, row.text, row.secret] as const))("%s", (_name, text, secret) => {
    expect(scanForSecrets(text).length > 0).toBe(secret);
  });
});
