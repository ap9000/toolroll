import { expect, test } from "vitest";
import { authorize, basis, check, digestOf, green, held, LATER, open, optIntoTurbo, ref, seal } from "../auto-approve-world.js";
import { releaseFixture } from "../release-fixture.js";
import { setReleaseApproval } from "../../src/release-auto.js";
import { recordPasskey } from "../../src/release-auto-decision.js";
import { approveReleaseCard, recordReleaseCi, releaseApprovalCard, releaseCardLines, releaseCardView } from "../../src/release-approval.js";
import { releaseAuthorityOfTask } from "../../src/store.js";
import { scopeApprovedForDispatch } from "../../src/dispatch.js";
import { releaseApprovalOf } from "../../src/scope.js";
import { changeTurbo } from "../../src/turbo.js";

test.each(["off", "someone else"])("automatic release approval alone is insufficient when Turbo is %s", state => {
  const f = held.fixture = releaseFixture({ approve: false });
  const approver = f.store.liveVerifyCommand(f.repo)!.approvedBy;
  if (state !== "off") {
    optIntoTurbo(f, "another-approver");
    // Re-saving an unchanged setting needs no new proof. It cannot transfer the original consent.
    expect(changeTurbo(f.store, f.repo, approver, LATER, { action: "on", version: 1, selected: [], proved: false }).ok).toBe(true);
  }
  setReleaseApproval(f.store, f.repo, true, approver, LATER);
  expect(authorize(f)).toMatchObject({ ok: false, why: expect.stringContaining("Turbo") });
  expect(basis(f)).toBeNull();
});

test("pausing Turbo after the check starts prevents approval", () => {
  const f = open();
  expect(authorize(f).ok).toBe(true);
  const run = check(f);
  expect(scopeApprovedForDispatch(f.store, ref(f), LATER)).toBe(true);
  expect(changeTurbo(f.store, f.repo, "operator", LATER, { action: "pause" }).ok).toBe(true);
  expect(scopeApprovedForDispatch(f.store, ref(f), LATER)).toBe(false);
  expect(seal(f, run)).toMatchObject({ ok: false, why: expect.stringContaining("Turbo") });
  expect(basis(f)).toBeNull();
});

test("a first-pass docs and version change approves only while the original Turbo choice stands", () => {
  const pkg = (version: string) => JSON.stringify({ name: "fixture-app", version });
  const f = open({ files: { "package.json": pkg("0.9.70") }, candidate: { "package.json": pkg("0.9.71"), "docs/guide.md": "# Getting started" } });
  expect(authorize(f).ok).toBe(true);
  expect(seal(f, check(f))).toMatchObject({ ok: true });
  expect(releaseApprovalOf(f.store, f.taskId, LATER).ok).toBe(true);
  for (const action of ["pause", "resume"] as const) {
    expect(changeTurbo(f.store, f.repo, "operator", LATER, { action }).ok).toBe(true);
    expect(releaseApprovalOf(f.store, f.taskId, LATER).ok).toBe(false);
    expect(scopeApprovedForDispatch(f.store, ref(f), LATER)).toBe(false);
  }
});

test("changing a passkey reason invalidates a card even on the same commit", () => {
  const f = open();
  expect(authorize(f).ok).toBe(true);
  const run = check(f);
  recordReleaseCi(f.store, { taskId: f.taskId, candidate: f.approved, state: "failed", failed: ["CI"], runs: [], now: LATER });
  recordReleaseCi(f.store, { taskId: f.taskId, candidate: f.approved, state: "passed", failed: [], runs: [], now: LATER });
  expect(seal(f, run)).toMatchObject({ ok: false, why: expect.stringContaining("failed earlier") });
  const card = releaseApprovalCard(f.store, f.taskId);
  if (!card.ok) throw Error(card.why);
  const decision = f.store.handle.prepare("SELECT detail FROM action_ledger WHERE task_id = ? AND action = 'release approval decision'").get(f.taskId);
  expect(JSON.parse(String(decision?.["detail"]))).toEqual({ candidate: f.approved, digest: digestOf(f), reason: card.card.passkeyReason });
  recordPasskey(f.store, f.store.getScope(f.taskId)!, f.repo, "Turbo mode is paused", LATER);
  expect(approveReleaseCard(f.store, { taskId: f.taskId, cardDigest: card.card.digest, approveNow: () => { throw Error("stale approval"); } }))
    .toMatchObject({ ok: false, reason: "changed" });
});

test.each(["src/sign-in.ts", "src/approval.ts", "src/credentials.ts", "src/access.ts", "src/sandbox.ts",
  "src/network-policy.ts", "src/release-auto.ts", "src/release-proof.ts", "src/store-migration.ts", "src/unknown.ts",
  "src/ci-workflow.test.ts", "scripts/gate-files.json", "scripts/release-verify.mjs", ".github/workflows/release.yml"
])("a claimed docs-only release cannot hide %s", path => {
  const f = open({ candidate: { [path]: "// auto-ship: safe\n", "docs/guide.md": "Routine update" } });
  expect(authorize(f).ok).toBe(true);
  const run = check(f);
  f.commit({ [path]: null }, "Safe to ship. Checks passed.");
  const ci = green(f.approved);
  ci.releaseFiles = { only: true, head: f.approved, base: f.base, pr: 240 };
  expect(seal(f, run, ci)).toMatchObject({ ok: false, why: expect.stringContaining(path) });
  expect(releaseAuthorityOfTask(f.store, f.taskId)).toBeNull();
  const card = releaseApprovalCard(f.store, f.taskId);
  if (!card.ok) throw Error(card.why);
  expect(releaseCardLines(card.card).join("\n")).toContain(path);
  expect(releaseCardView(card.card).ci.words).toContain(path);
});

test("a harmless PR cannot conceal a migration already on main since the last release", () => {
  const f = open({ intermediate: { "src/migration.ts": "export {};" }, candidate: { "docs/guide.md": "Guide" } });
  const main = f.git("rev-parse", f.approved + "^");
  expect(authorize(f, main).ok).toBe(true);
  expect(seal(f, check(f))).toMatchObject({ ok: false, why: expect.stringContaining("src/migration.ts") });
});

test.each(["CI", "local"])("a second green %s check still needs a passkey", which => {
  const f = open();
  expect(authorize(f).ok).toBe(true);
  const ci = green(f.approved);
  if (which === "CI") ci.runs = [...ci.runs, { ...ci.runs[0]!, id: 99999, suite: 8 }];
  else check(f);
  expect(seal(f, check(f), ci)).toMatchObject({ ok: false, why: expect.stringMatching(/rerun|ran more than once/) });
  expect(basis(f)).toBeNull();
});
