import { release } from "./claim.js";
import { test, expect, vi } from "vitest";
import { fixture, peer } from "../test/computer-use.js";
import { computerUseEligibility } from "./computer-use/eligibility.js";
import * as native from "./computer-use/native.js";
import { validateToolSpec } from "./project-tools.js";
import { termSchema } from "./computer-use/term.js";

test("only a fenced build with the current approved scope and verified login is eligible", () => {
  const { store, db, launch } = fixture();
  expect(computerUseEligibility(store, launch)).toMatchObject({ allow: true });
  for (const phase of ["review","plan","scout","research","lead","flow","subagent","coordinator","autonomous","repair"]) {
    expect(computerUseEligibility(store, { ...launch, phase })).toEqual({ allow: false, reason: "phase" });
  }
  for (const change of [{ platform: "linux" }, { fence: "none" }]) {
    expect(computerUseEligibility(store, { ...launch, ...change })).toEqual({ allow: false, reason: "unfenced" });
  }
  vi.mocked(native.connectedPeer).mockReturnValueOnce({ ...peer, sessionId: "other" });
  expect(computerUseEligibility(store, launch)).toMatchObject({ reason: "session_mismatch" });
  vi.mocked(native.connectedPeer).mockReturnValueOnce(null);
  expect(computerUseEligibility(store, launch)).toMatchObject({ reason: "not_connected" });
  vi.mocked(native.hasRetentionWriter).mockReturnValueOnce(false);
  expect(computerUseEligibility(store, launch)).toMatchObject({ reason: "retention_unsupported" });
  vi.spyOn(store, "filedViaOf").mockReturnValueOnce("roadmap:external");
  expect(computerUseEligibility(store, launch)).toMatchObject({ reason: "quarantined" });
  vi.spyOn(store, "orgPolicy").mockReturnValueOnce({ ...store.orgPolicy(), tools: [] });
  expect(computerUseEligibility(store, launch)).toMatchObject({ reason: "policy" });
  db.exec("UPDATE computer_use_term SET terms_json='{}'");
  expect(computerUseEligibility(store, launch)).toMatchObject({ reason: "term_mismatch" });
  db.exec("DELETE FROM tool_seal");
  expect(computerUseEligibility(store, launch)).toMatchObject({ reason: "legacy_seal" });
});

test("a project cannot shadow the builtin or request excluded applications", () => {
  expect(() => validateToolSpec({ name: "computer-use", command: "fake" })).toThrow(/reserves/);
  for (const id of ["com.apple.systempreferences","com.1password.1password","com.apple.Terminal","com.google.Chrome","com.apple.Safari","org.mozilla.firefox","__proto__"]) {
    expect(termSchema.safeParse({ v: 1, apps: [id], ops: ["view"] }).success).toBe(false);
  }
});

test("reapproving without computer use changes the digest and removes the builtin from the current seal", () => {
  const { store, now, launch, digest, file } = fixture();
  store.finishRun(launch.runId, { outcome: "failed", now });
  release(store, "lease", now);
  expect(store.toolSealFor("t",digest)).toContainEqual({ name: "computer-use", digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const changed = file(null);
  expect(changed).not.toBe(digest);
  expect(store.toolSealFor("t",changed)).toEqual([]);
});
