/** A hands-off mode approves work without anyone reading it, so it stands only for the access its signer was told about. */
import { afterEach, expect, test } from "vitest";
import { modeDigestOf, modeStands, modeTermsJson, modeWords, presetTerms, type ModeTerms } from "./modes.js";
import { addApprover } from "./scope.js";
import { openStore, type Store } from "./store.js";

const NOW = new Date("2026-12-26T12:00:00.000Z"), EXPIRY = "2026-12-30T12:00:00.000Z";
let store: Store | null = null;
afterEach(() => { store?.close(); store = null; });

test.skipIf(process.platform === "win32")("a mode signed when builds were sandboxed no longer approves anything; one signed now does", () => {
  store = openStore(":memory:");
  addApprover(store, "alex", NOW);
  const sign = (terms: ModeTerms) => store!.signMode({ repo: "/r", name: terms.name, termsJson: modeTermsJson(terms), digest: modeDigestOf(terms), signedBy: "alex", absoluteExpiry: EXPIRY, publication: "notify" }, NOW);
  const { access: _none, ...before } = presetTerms("hands-off", EXPIRY);
  sign(before);
  expect(store.activeMode("/r", NOW)).toBeNull();
  sign(presetTerms("hands-off", EXPIRY));
  expect(store.activeMode("/r", NOW)?.name).toBe("hands-off");
  expect(modeWords(presetTerms("hands-off", EXPIRY)).join("\n")).toContain("can use this computer and the network");
});

test("a mode that approves nothing by itself stands as signed, and Windows keeps its sandbox", () => {
  const { access: _none, ...standard } = presetTerms("standard", EXPIRY);
  expect(modeStands(modeTermsJson(standard), "linux")).toBe(true);
  const { access: _also, ...handsOff } = presetTerms("hands-off", EXPIRY);
  expect(modeStands(modeTermsJson(handsOff), "linux")).toBe(false);
  expect(modeStands(modeTermsJson(handsOff), "win32")).toBe(true);
});
