/**
 * Settings → Models' one write path (docs/plans/spend-dashboard.md slice 3): the actor re-proved inside the
 * transaction, stale forms refused, a starter route all-or-nothing, every row and clear ledgered before → after, the result
 * validated with inheritance, and sealed work untouched.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { DERIVED_TABLES } from "./toolroll-update.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { openStore, BUILT_IN, type Store } from "./store.js";
import { addApprover, approve, propose } from "./scope.js";
import { INSTALLATION_SCOPE, resolveAgentAuthority, resolveRouteCandidates } from "./agentconfig.js";
import { recommendRoute, routeProblems } from "./phase-routing.js";
import { applyModelChoices, checkScope, fillDefaultRouting, FIRST_TASK_AGENT_FACT, HAIKU, OPUS, starterChange, previewModelChange, rowAt, SONNET, stateDigest, switchChange, type ApplyInput, type ModelAuthority, type ModelChange } from "./model-choices.js";
import { runOperate, writeModelRow } from "./operate.js";
import { setPasswordless } from "./passwordless.js";

const T0 = new Date("2026-10-31T12:00:00.000Z");
const REPO = "/repo/shop";
let store: Store;
let token: string;
let dir: string, file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "so-model-choices-"));
  file = join(dir, "orders.db");
  store = openStore(file);
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("alex");
  token = alex.token;
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

const allOpus = (): ModelChange[] => starterChange("claude").map(({ slot, to }) =>
  ({ slot, to: to === null ? null : { provider: "claude", model: OPUS } }));
const operator = (over: Partial<ModelAuthority> = {}): ModelAuthority => ({ actor: "alex", generation: store.accountOf("alex")!.generation, method: "password-now", live: () => true, ...over });
const input = (change: readonly ModelChange[], over: Partial<ApplyInput> = {}, scope = INSTALLATION_SCOPE): ApplyInput => {
  const preview = previewModelChange(store, scope, change);
  return { scope, change, expected: { state: preview.state, change: preview.change }, strict: true, knownProject: repo => repo === REPO, ...over };
};
const policyEntries = () => store.actionLedger({ repos: null, instance: true, limit: 100 }).filter(one => one.source === "policy").map(one => `${one.action}: ${one.detail}`).sort();
/** Every table but the editor's own rows, the ledger and SQLite's and the live view's counters, as stored. */
// The engine's derived tables (toolroll-update.ts DERIVED_TABLES) are written by triggers on every saved write: not sealed work.
const everythingElse = () => Object.fromEntries((store.raw().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('phase_config','phase_tier_config','models_generation','service_cursor','sqlite_sequence') AND name NOT LIKE '%ledger%' ORDER BY name").all() as { name: string }[])
  .filter(({ name }) => !DERIVED_TABLES.has(name))
  .map(({ name }) => [name, JSON.stringify(store.raw().prepare(`SELECT * FROM "${name}"`).all())]));

describe("who may write", () => {
  test("an effort-only save binds the preview, current generation, and operator authority", () => {
    store.setPhaseConfig(INSTALLATION_SCOPE, "build", "codex", "gpt-6-astra", "alex", T0);
    const change = (effort: "high" | "ultra" | null): ModelChange[] => [
      { slot: { phase: "build", tier: "routine" }, to: { provider: "codex", model: "gpt-6-astra", effort } },
    ];
    const reviewed = input(change("ultra"));
    expect(previewModelChange(store, INSTALLATION_SCOPE, reviewed.change).rows).toMatchObject([{ before: { effort: null }, after: { effort: "ultra" } }]);
    expect(applyModelChoices(store, reviewed, operator({ live: () => false }), T0)).toMatchObject({ ok: false, reason: "authority" });
    expect(applyModelChoices(store, { ...reviewed, change: change("high") }, operator(), T0)).toMatchObject({ ok: false, reason: "stale" });
    expect(applyModelChoices(store, reviewed, operator(), T0)).toMatchObject({ ok: true });
    expect(applyModelChoices(store, reviewed, operator(), T0)).toMatchObject({ ok: false, reason: "stale" });
    for (const [provider, effort] of [["gemini", "high"], ["openrouter", "low"], ["claude", "ultra"], ["pi", "max"], ["codex", "persistent"]]) {
      const bad = [{ slot: change(null)[0]!.slot, to: { provider, model: "test", effort } }] as ModelChange[];
      expect(applyModelChoices(store, input(bad), operator(), T0)).toMatchObject({ ok: false, reason: "invalid", problem: expect.stringMatching(/effort/i) });
    }
    expect(store.phaseConfig(INSTALLATION_SCOPE, "build")?.effort).toBe("ultra");
    expect(applyModelChoices(store, input(change(null)), operator(), T0)).toMatchObject({ ok: true });
    expect(store.phaseConfig(INSTALLATION_SCOPE, "build")?.effort).toBeNull();
  });

  test("only a live instance operator at the generation they proved; nothing is written otherwise", () => {
    const sam = addApprover(store, "sam", T0, { name: "alex", token });
    if (!sam.ok) throw new Error("sam");
    expect(store.setAccountProjects("sam", [REPO], "alex", T0)).toEqual({ ok: true });
    const change = starterChange("claude");
    const refused = [
      operator({ live: () => false }), // the session ended between the password and the write
      operator({ generation: store.accountOf("alex")!.generation - 1 }), // the credential rotated in between
      { actor: "sam", generation: store.accountOf("sam")!.generation, method: "password-now", live: () => true }, // a project approver, not an operator
      { actor: "nobody", generation: 0, method: "password-now", live: () => true },
      operator({ method: "lead-token" }), operator({ method: "remote-token" }), // machine credentials
      operator({ method: "session" }), operator({ method: "cli-login" }), // Passwordless proofs, with Passwordless off
    ];
    for (const authority of refused) expect(applyModelChoices(store, input(change), authority, T0)).toMatchObject({ ok: false, reason: "authority" });
    expect(store.listPhaseConfig(INSTALLATION_SCOPE)).toEqual([]);
    expect(policyEntries()).toEqual([]);
  });

  test("an unknown project is refused; a stale state or a different change than previewed writes nothing", () => {
    const change = starterChange("claude");
    expect(applyModelChoices(store, input(change, {}, "/elsewhere"), operator(), T0)).toMatchObject({ ok: false, reason: "unknown-project" });
    const seen = input(change);
    store.setPhaseConfig(INSTALLATION_SCOPE, "plan", "claude", "claude-opus-5-5", "alex", T0); // another tab saved first
    expect(applyModelChoices(store, seen, operator(), T0)).toMatchObject({ ok: false, reason: "stale" });
    expect(applyModelChoices(store, input(change, { expected: { state: stateDigest(store, INSTALLATION_SCOPE), change: previewModelChange(store, INSTALLATION_SCOPE, allOpus()).change } }), operator(), T0)).toMatchObject({ ok: false, reason: "stale" });
    expect(store.listPhaseConfig(INSTALLATION_SCOPE).map(one => one.phase)).toEqual(["plan"]);
    // A project's form is stale when the installation rows it inherits move, even with its own rows unchanged.
    const projectForm = input(change, {}, REPO);
    store.setPhaseTierConfig(INSTALLATION_SCOPE, "build", "light", "claude", HAIKU, "alex", T0);
    expect(applyModelChoices(store, projectForm, operator(), T0)).toMatchObject({ ok: false, reason: "stale" });
    expect(store.listPhaseConfig(REPO)).toEqual([]);
  });
});

describe("a starter route", () => {
  test("writes exactly its table as exact ids, ledgers every row and clear, and `config show --json` reads them back", async () => {
    store.setPhaseConfig(INSTALLATION_SCOPE, "repair", "claude", "sonnet", "alex", T0);
    const result = applyModelChoices(store, input(starterChange("claude")), operator(), T0);
    expect(result).toMatchObject({ ok: true, unresolved: null });
    expect(store.phaseConfig(INSTALLATION_SCOPE, "build")?.model).toBe(SONNET);
    expect(Object.fromEntries(store.listPhaseConfig(INSTALLATION_SCOPE).map(one => [one.phase, `${one.provider}:${one.model}`]))).toEqual({ plan: `claude:${OPUS}`, build: `claude:${SONNET}`, review: `claude:${OPUS}` });
    expect(store.listPhaseTierConfig(INSTALLATION_SCOPE).map(one => `${one.phase}-${one.tier}:${one.model}`)).toEqual([`build-light:${HAIKU}`, `build-strong:${OPUS}`, `plan-strong:${OPUS}`, `review-strong:${OPUS}`]);
    expect(policyEntries()).toEqual([
      `agent for build changed: not set → claude · ${SONNET}`,
      `agent for plan changed: not set → claude · ${OPUS}`,
      "agent for repair changed: claude · sonnet → not set",
      "agent for repair changed: not set → claude · sonnet", // the setup above
      `agent for review changed: not set → claude · ${OPUS}`,
      `light agent for build changed: not set → claude · ${HAIKU}`,
      `strong agent for build changed: not set → claude · ${OPUS}`,
      `strong agent for plan changed: not set → claude · ${OPUS}`,
      `strong agent for review changed: not set → claude · ${OPUS}`,
    ].sort());
    const lines: string[] = [];
    expect(await runOperate("config", ["show", "--json"], line => lines.push(line), { databaseFile: file, now: T0 })).toBe(0);
    const shown = JSON.parse(lines.join("\n")) as { resolved: { phase: string; model: string }[]; installationStrong: { phase: string; tier: string; model: string }[] };
    expect(shown.resolved.map(one => `${one.phase}:${one.model}`)).toEqual([`plan:${OPUS}`, `build:${SONNET}`, "repair:null", `review:${OPUS}`]);
    expect(shown.installationStrong.map(one => `${one.phase}-${one.tier}:${one.model}`)).toEqual([`build-light:${HAIKU}`, `build-strong:${OPUS}`, `plan-strong:${OPUS}`, `review-strong:${OPUS}`]);
    // Applied again, nothing moves and nothing more is ledgered.
    const again = applyModelChoices(store, input(starterChange("claude")), operator(), T0);
    expect(again).toMatchObject({ ok: true, diff: [] });
    expect(policyEntries()).toHaveLength(9);
  });

  test("is all or nothing: a bad last row writes none of the rows before it", () => {
    const change: ModelChange[] = [...allOpus().slice(0, -1), { slot: { phase: "review", tier: "routine" }, to: { provider: "gemini", model: "gemini-2.5-pro" } }];
    expect(applyModelChoices(store, input(change), operator(), T0)).toMatchObject({ ok: false, reason: "invalid" });
    expect(store.listPhaseConfig(INSTALLATION_SCOPE)).toEqual([]);
    expect(store.listPhaseTierConfig(INSTALLATION_SCOPE)).toEqual([]);
    expect(policyEntries()).toEqual([]);
  });

  test("the result is checked with inheritance: an installation change can't break a project that inherits from it", () => {
    expect(applyModelChoices(store, input(starterChange("claude")), operator(), T0)).toMatchObject({ ok: true });
    // The project keeps Claude repairs of its own; moving the installation's builder to Codex would orphan them.
    store.setPhaseConfig(REPO, "repair", "claude", SONNET, "alex", T0);
    const codex: ModelChange[] = [{ slot: { phase: "build", tier: "routine" }, to: { provider: "codex", model: "gpt-5-codex" } }];
    expect(applyModelChoices(store, input(codex), operator(), T0)).toMatchObject({ ok: false, reason: "invalid", problem: expect.stringContaining(REPO) });
    expect(rowAt(store, INSTALLATION_SCOPE, { phase: "build", tier: "routine" })).toEqual({ provider: "claude", model: SONNET, effort: null });
    // A project inherits the installation's light and strong builders until it sets its own.
    const resolved = resolveAgentAuthority(store, REPO, [], T0);
    expect(resolved.ok).toBe(true);
  });

  test("switch to a newer model rewrites only the rows that named the old one", () => {
    applyModelChoices(store, input(starterChange("claude")), operator(), T0);
    const change = switchChange(store, INSTALLATION_SCOPE, OPUS, "claude-opus-6");
    expect(change.map(one => `${one.slot.phase}-${one.slot.tier}`)).toEqual(["plan-routine", "plan-strong", "build-strong", "review-routine", "review-strong"]);
    expect(applyModelChoices(store, input(change), operator(), T0)).toMatchObject({ ok: true });
    expect(rowAt(store, INSTALLATION_SCOPE, { phase: "build", tier: "routine" })).toEqual({ provider: "claude", model: SONNET, effort: null });
    expect(rowAt(store, INSTALLATION_SCOPE, { phase: "plan", tier: "routine" })).toEqual({ provider: "claude", model: "claude-opus-6", effort: null });
  });
});

describe("sealed work stays sealed", () => {
  test("a starter route, a switch and a project override leave a filed and approved scope, its route and its next run's stamp byte-identical; a new filing gets the new choice", () => {
    for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig(INSTALLATION_SCOPE, phase, "claude", "sonnet", "alex", T0);
    store.setPhaseConfig(INSTALLATION_SCOPE, "repair", "claude", "haiku", "alex", T0);
    store.createTask({ id: "sealed", title: "sealed" }, T0);
    const ref = store.refFor(BUILT_IN, "sealed").id;
    store.placeTask(ref, REPO);
    propose(store, { taskId: "sealed", goal: "keep me", now: T0 });
    expect(approve(store, "sealed", "alex", T0, store.getScope("sealed")!.digest, token).ok).toBe(true);
    // A second task, filed and still waiting for approval: also untouched.
    store.createTask({ id: "waiting", title: "waiting" }, T0);
    store.placeTask(store.refFor(BUILT_IN, "waiting").id, REPO);
    propose(store, { taskId: "waiting", goal: "wait for me", now: T0 });
    const scope = store.getScope("sealed")!;
    const sealed = { profile: JSON.stringify(scope.approvedProfile), digest: scope.approvedDigest, repair: scope.approvedProfile?.repairModel, route: JSON.stringify(store.sealedRouteOf("sealed")),
      builder: JSON.stringify(store.routeAuthorityFor(ref, "builder")), repairStamp: JSON.stringify(store.routeAuthorityFor(ref, "repair")) };
    expect(sealed.repair).toBe("haiku");
    const before = everythingElse();

    expect(applyModelChoices(store, input(allOpus()), operator(), T0)).toMatchObject({ ok: true });
    expect(applyModelChoices(store, input(switchChange(store, INSTALLATION_SCOPE, OPUS, "claude-opus-6")), operator(), T0)).toMatchObject({ ok: true });
    expect(applyModelChoices(store, input([{ slot: { phase: "build", tier: "routine" }, to: { provider: "claude", model: HAIKU } }], {}, REPO), operator(), T0)).toMatchObject({ ok: true });

    const after = store.getScope("sealed")!;
    expect({ profile: JSON.stringify(after.approvedProfile), digest: after.approvedDigest, repair: after.approvedProfile?.repairModel, route: JSON.stringify(store.sealedRouteOf("sealed")),
      builder: JSON.stringify(store.routeAuthorityFor(ref, "builder")), repairStamp: JSON.stringify(store.routeAuthorityFor(ref, "repair")) }).toEqual(sealed);
    expect(everythingElse()).toEqual(before);
    // New filings use the new choice.
    const fresh = resolveAgentAuthority(store, REPO, [], T0);
    if (!fresh.ok) throw new Error(fresh.problem);
    expect(fresh.profile).toMatchObject({ provider: "claude", model: HAIKU });
  });
});

describe("the command line", () => {
  test("goes through the same write path: tier rows and clears are ledgered, and a project approver is refused", async () => {
    const lines: string[] = [];
    const cli = (args: string[]) => runOperate("config", args, line => lines.push(line), { databaseFile: file, now: T0 });
    expect(await cli(["set", "build", "--tier", "light", "--provider", "claude", "--model", HAIKU, "--as", "alex", "--token", token, "--json"])).toBe(0);
    expect(await cli(["clear", "build", "--tier", "light", "--as", "alex", "--token", token, "--json"])).toBe(0);
    expect(policyEntries()).toEqual([`light agent for build changed: claude · ${HAIKU} → not set`, `light agent for build changed: not set → claude · ${HAIKU}`]);
    const sam = addApprover(store, "sam", T0, { name: "alex", token });
    if (!sam.ok) throw new Error("sam");
    expect(store.setAccountProjects("sam", [REPO], "alex", T0)).toEqual({ ok: true });
    expect(await cli(["set", "build", "--provider", "claude", "--model", SONNET, "--repo", REPO, "--as", "sam", "--token", sam.token, "--json"])).not.toBe(0);
    expect(store.listPhaseConfig(REPO)).toEqual([]);
  });
});

describe("review round 1 (PR #270)", () => {
  const rotate = () => store.raw().prepare("UPDATE approver SET generation = generation + 1 WHERE name = 'alex'").run();
  const sized = () => expect(applyModelChoices(store, input(starterChange("claude")), operator(), T0)).toMatchObject({ ok: true });
  const routeOf = (repo: string | null, size: "small" | "medium" | "large", phase: string, strict = false) => {
    const candidates = resolveRouteCandidates(store, repo);
    if (!candidates.ok) throw new Error(candidates.problem);
    return recommendRoute({ qualityMode: strict ? "strict" : "default", evidence: [], publication: "none", candidates: candidates.candidates, overrides: [], size: { size, risky: false, source: "heuristic", reason: "" } })
      .legs.find(leg => leg.phase === phase)!;
  };

  test("1: the command line carries the generation it proved; a rotation after the proof refuses the write, with or without a model", () => {
    const proved = { actor: "alex", generation: store.accountOf("alex")!.generation, method: "password-now" };
    rotate();
    expect(writeModelRow(store, proved, INSTALLATION_SCOPE, () => false, { phase: "build", tier: "routine" }, { provider: "claude", model: SONNET }, T0)).toMatchObject({ ok: false, reason: "authority" });
    expect(writeModelRow(store, proved, INSTALLATION_SCOPE, () => false, { phase: "build", tier: "routine" }, { provider: "codex", model: null }, T0)).toMatchObject({ ok: false, reason: "authority" });
    expect(store.listPhaseConfig(INSTALLATION_SCOPE)).toEqual([]);
  });

  test("2: a Passwordless proof stands only while Passwordless is still on at the write", () => {
    setPasswordless(store, true, "alex", T0);
    const session = operator({ method: "session" });
    expect(applyModelChoices(store, input(starterChange("claude")), session, T0)).toMatchObject({ ok: true });
    setPasswordless(store, false, "alex", T0); // turned off between the handler's proof and the write
    expect(applyModelChoices(store, input(allOpus()), session, T0)).toMatchObject({ ok: false, reason: "authority" });
    expect(store.phaseConfig(INSTALLATION_SCOPE, "build")?.model).toBe(SONNET);
  });

  test("3: a preview's rows and digests come from one snapshot; a row moved after it, or a change it never showed, is refused", () => {
    const preview = previewModelChange(store, INSTALLATION_SCOPE, allOpus());
    store.setPhaseConfig(INSTALLATION_SCOPE, "plan", "codex", "gpt-5", "alex", T0);
    expect(applyModelChoices(store, { scope: INSTALLATION_SCOPE, change: allOpus(), expected: { state: preview.state, change: preview.change }, strict: true, knownProject: () => false }, operator(), T0)).toMatchObject({ ok: false, reason: "stale" });
    const again = previewModelChange(store, INSTALLATION_SCOPE, allOpus());
    const applied = applyModelChoices(store, { scope: INSTALLATION_SCOPE, change: allOpus(), expected: { state: again.state, change: again.change }, strict: true, knownProject: () => false }, operator(), T0);
    expect(applied.ok && applied.diff.map(row => row.slot)).toEqual(again.rows.map(row => row.slot));
  });

  test("4: every size's route is checked: a small-task builder on another provider than an explicit repair is refused", () => {
    sized();
    const change: ModelChange[] = [{ slot: { phase: "build", tier: "light" }, to: { provider: "codex", model: "gpt-5-codex" } }, { slot: { phase: "repair", tier: "routine" }, to: { provider: "claude", model: SONNET } }];
    expect(applyModelChoices(store, input(change), operator(), T0)).toMatchObject({ ok: false, reason: "invalid", problem: expect.stringContaining("small tasks") });
    expect(store.phaseConfig(INSTALLATION_SCOPE, "build")?.model).toBe(SONNET);
  });

  test("5: a project's Opus for everything builds small tasks on Opus too, and clearing its light row restores inheritance", () => {
    sized();
    expect(applyModelChoices(store, input(allOpus(), {}, REPO), operator(), T0)).toMatchObject({ ok: true });
    expect(routeOf(REPO, "small", "build").model).toBe(OPUS);
    expect(routeOf(REPO, "medium", "build").model).toBe(OPUS);
    // An installation-only change the project inherits makes it a custom set, read from what would run.
    store.clearPhaseTierConfig(REPO, "build", "light");
    expect(routeOf(REPO, "small", "build").model).toBe(HAIKU);
  });

  test("6: starter routes set the strong reviewer too, so strict reviews run on Opus", () => {
    store.setPhaseTierConfig(INSTALLATION_SCOPE, "review", "strong", "claude", HAIKU, "alex", T0);
    sized();
    expect(routeOf(null, "medium", "review", true).model).toBe(OPUS);
    expect(store.phaseConfig(INSTALLATION_SCOPE, "build")?.model).toBe(SONNET);
  });

  test("7: command-line writes face the same target and result checks; incomplete is said, invalid refused", async () => {
    expect(checkScope(store, null).kind).toBe("incomplete");
    sized();
    const lines: string[] = [];
    const cli = (args: string[]) => runOperate("config", args, line => lines.push(line), { databaseFile: file, now: T0 });
    expect(await cli(["set", "repair", "--provider", "codex", "--model", "gpt-5-codex", "--as", "alex", "--token", token, "--json"])).not.toBe(0);
    expect(store.phaseConfig(INSTALLATION_SCOPE, "repair")).toBeNull();
    expect(await cli(["set", "build", "--provider", "claude", "--model", SONNET, "--repo", "/not/a/project", "--as", "alex", "--token", token, "--json"])).not.toBe(0);
    expect(store.listPhaseConfig("/not/a/project")).toEqual([]);
    // Clearing the everyday planner while the strong planner may plan: the strong planner stands in (one candidate rule).
    expect(await cli(["clear", "plan", "--as", "alex", "--token", token, "--json"])).toBe(0);
    expect(checkScope(store, null).kind).toBe("ok");
    // Clearing every planner leaves setup incomplete: saved, and said.
    expect(await cli(["clear", "plan", "--tier", "strong", "--as", "alex", "--token", token, "--json"])).toBe(0);
    expect(checkScope(store, null).kind).toBe("incomplete");
  });
});

describe("review round 2 (PR #270)", () => {
  const cli = async (args: string[]) => {
    const lines: string[] = [];
    const code = await runOperate("config", args, line => lines.push(line), { databaseFile: file, now: T0 });
    return { code, out: lines.join("\n") };
  };
  const as = () => ["--as", "alex", "--token", token, "--json"];

  test("1: `--also` and a leftover light planner's removal carry the proved generation too: a rotation after the proof writes nothing", () => {
    // A light planner from before light became build-only (no setter writes one now).
    store.raw().prepare("INSERT INTO phase_tier_config (scope, phase, tier, provider, model, updated_at, updated_by) VALUES ('installation', 'plan', 'light', 'claude', ?, ?, 'alex')").run(HAIKU, T0.toISOString());
    store.setPhaseTierAlternate(INSTALLATION_SCOPE, "build", "routine", "codex", "gpt-5-codex", "alex", T0);
    const proved = { actor: "alex", generation: store.accountOf("alex")!.generation, method: "password-now" };
    store.raw().prepare("UPDATE approver SET generation = generation + 1 WHERE name = 'alex'").run();
    for (const extra of [
      [{ kind: "also-set" as const, phase: "build" as const, tier: "strong" as const, provider: "codex", model: "gpt-5-codex" }],
      [{ kind: "also-clear" as const, phase: "build" as const, tier: "routine" as const, provider: null }],
      [{ kind: "legacy-light-clear" as const, phase: "plan" as const }],
    ]) expect(writeModelRow(store, proved, INSTALLATION_SCOPE, () => false, null, null, T0, extra)).toMatchObject({ ok: false, reason: "authority" });
    expect(store.listPhaseTierAlternates(INSTALLATION_SCOPE).map(one => `${one.phase}-${one.tier}:${one.provider}`)).toEqual(["build-routine:codex"]);
    expect(store.phaseTierConfig(INSTALLATION_SCOPE, "plan", "light")).not.toBeNull();
  });

  test("7a: `--also` faces the target and result checks: an unknown project, and a Codex small-task builder against Claude repairs, write nothing", async () => {
    for (const phase of ["plan", "build", "review"]) expect((await cli(["set", phase, "--provider", "claude", "--model", SONNET, ...as()])).code).toBe(0);
    expect((await cli(["set", "repair", "--provider", "claude", "--model", HAIKU, ...as()])).code).toBe(0);
    expect((await cli(["set", "build", "--also", "--tier", "light", "--provider", "codex", "--model", "gpt-5-codex", ...as()])).code).not.toBe(0);
    expect((await cli(["set", "build", "--also", "--provider", "codex", "--model", "gpt-5-codex", "--repo", "/not/a/project", ...as()])).code).not.toBe(0);
    expect(store.listPhaseTierAlternates(INSTALLATION_SCOPE)).toEqual([]);
    expect(store.listPhaseTierAlternates("/not/a/project")).toEqual([]);
    // A valid one is written, and ledgered.
    expect((await cli(["set", "build", "--also", "--provider", "codex", "--model", "gpt-5-codex", ...as()])).code).toBe(0);
    expect(policyEntries()).toContain("other-provider routine agent for build changed: not set → codex · gpt-5-codex");
  });

  test("7b: a missing planner doesn't hide a repair that can't resume its builder; incomplete is said on the command line", async () => {
    applyModelChoices(store, input(starterChange("claude")), operator(), T0);
    expect((await cli(["clear", "plan", ...as()])).code).toBe(0);
    const cleared = await cli(["clear", "plan", "--tier", "strong", ...as()]);
    expect(cleared.code).toBe(0);
    expect(JSON.parse(cleared.out)).toMatchObject({ incomplete: expect.stringContaining("no exact model") });
    expect(checkScope(store, null).kind).toBe("incomplete");
    expect((await cli(["set", "repair", "--provider", "codex", "--model", "gpt-5-codex", ...as()])).code).not.toBe(0);
    expect(store.phaseConfig(INSTALLATION_SCOPE, "repair")).toBeNull();
    store.setPhaseConfig(INSTALLATION_SCOPE, "repair", "codex", "gpt-5-codex", "alex", T0); // written around the check
    expect(checkScope(store, null).kind).toBe("invalid");
  });
});

test("a Gemini builder and planner stay configurable from the command line, one row at a time, before any reviewer is set", async () => {
  const lines: string[] = [];
  const cli = (args: string[]) => runOperate("config", args, line => lines.push(line), { databaseFile: file, now: T0 });
  const as = ["--as", "alex", "--token", token, "--json"];
  expect(await cli(["set", "build", "--provider", "gemini", "--model", "gemini-2.5-pro", ...as])).toBe(0);
  // The unset reviewer follows a Gemini planner; routing never lets that stop a task, so this is not refused.
  expect(await cli(["set", "plan", "--provider", "gemini", "--model", "gemini-2.5-pro", ...as])).toBe(0);
  expect(await cli(["set", "review", "--provider", "claude", "--model", "sonnet", ...as])).toBe(0);
  expect(checkScope(store, null).kind).toBe("ok");
  expect(rowAt(store, INSTALLATION_SCOPE, { phase: "plan", tier: "routine" })).toEqual({ provider: "gemini", model: "gemini-2.5-pro", effort: null });
});

describe("the command line in separate processes (0.9.84 release check)", () => {
  const BIN = resolve("dist/bin.js");
  const cliProcess = (args: string[]) => new Promise<{ code: number; out: string }>(done => execFile(process.execPath, [BIN, "config", ...args, "--db", file, "--json"],
    { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" }, timeout: 120_000 }, (error, stdout, stderr) => done({ code: error === null ? 0 : Number((error as { code?: number }).code ?? 1), out: `${stdout}${stderr}` })));
  const as = () => ["--as", "alex", "--token", token];

  test("concurrent `config set` of different rows all succeed: there's no page to be stale against", async () => {
    store.close();
    const results = await Promise.all(["plan", "build", "repair", "review"].map(phase => cliProcess(["set", phase, "--provider", "claude", "--model", "sonnet", ...as()])));
    store = openStore(file);
    for (const one of results) {
      expect(one.out).not.toMatch(/page loaded/);
      expect(one.code, one.out).toBe(0);
    }
    expect(store.listPhaseConfig(INSTALLATION_SCOPE).map(one => `${one.phase}:${one.model}`)).toEqual(["build:sonnet", "plan:sonnet", "repair:sonnet", "review:sonnet"]);
  }, 120_000);

  test("concurrent writes that together would break repairs: whichever lands second is refused on the real result", async () => {
    applyModelChoices(store, input(starterChange("claude")), operator(), T0);
    store.close();
    const results = await Promise.all([
      cliProcess(["set", "build", "--tier", "light", "--provider", "codex", "--model", "gpt-5-codex", ...as()]),
      cliProcess(["set", "repair", "--provider", "claude", "--model", SONNET, ...as()]),
    ]);
    store = openStore(file);
    expect(results.map(one => one.code === 0).filter(Boolean)).toHaveLength(1);
    const refused = results.find(one => one.code !== 0)!;
    expect(refused.out).toMatch(/Nothing was saved/);
    expect(refused.out).not.toMatch(/page loaded/);
    expect(checkScope(store, null).kind).toBe("ok");
  }, 120_000);
});

describe("the detected door (A0b instant start): the agent found signed in gets the first task's models", () => {
  test("a password install with nothing ever chosen: filled once in one write, ledgered and recorded; never over a choice, never after one was cleared", () => {
    // No local mode here: the first-start door refuses, the detected door fills.
    expect(fillDefaultRouting(store, "codex", "toolroll", { kind: "first-start" }, T0)).toMatchObject({ filled: false, reason: "authority" });
    expect(fillDefaultRouting(store, "codex", "toolroll", { kind: "detected" }, T0)).toMatchObject({ filled: true });
    expect(store.phaseConfig(INSTALLATION_SCOPE, "build")).toMatchObject({ provider: "codex", model: "gpt-6-sol", updatedBy: "toolroll" });
    expect(store.installationFact(FIRST_TASK_AGENT_FACT)).toBe("codex");
    expect(store.handle.prepare("SELECT COUNT(*) n FROM action_ledger WHERE detail LIKE '%found signed in on this computer%'").get()?.["n"]).toBeGreaterThan(0);
    // Set now: a second fill (another agent found later) changes nothing, and the record stays the first.
    expect(fillDefaultRouting(store, "claude", "toolroll", { kind: "detected" }, T0)).toMatchObject({ filled: false, reason: "already-set" });
    expect(store.phaseConfig(INSTALLATION_SCOPE, "build")).toMatchObject({ provider: "codex" });
    expect(store.installationFact(FIRST_TASK_AGENT_FACT)).toBe("codex");
    // Models chosen and then cleared: they stay cleared.
    const other = openStore(join(dir, "cleared.db"));
    try {
      other.setPhaseConfig(INSTALLATION_SCOPE, "build", "claude", SONNET, "alex", T0);
      expect(other.clearPhaseConfig(INSTALLATION_SCOPE, "build")).toBe(true);
      expect(fillDefaultRouting(other, "codex", "toolroll", { kind: "detected" }, T0)).toMatchObject({ filled: false, reason: "already-set" });
      expect(other.phaseConfig(INSTALLATION_SCOPE, "build")).toBeNull();
      expect(other.installationFact(FIRST_TASK_AGENT_FACT)).toBeNull();
    } finally { other.close(); }
  });
});

describe("switching the builder brings repair along (G1)", () => {
  const cli = async (args: string[]) => {
    const lines: string[] = [];
    const code = await runOperate("config", args, line => lines.push(line), { databaseFile: file, now: T0 });
    return { code, out: lines.join("\n") };
  };
  const routeOf = (size: "medium" | "large", phase: string) => {
    const candidates = resolveRouteCandidates(store, null);
    if (!candidates.ok) throw new Error(candidates.problem);
    return recommendRoute({
      qualityMode: "default", evidence: [], publication: "none",
      candidates: candidates.candidates, overrides: [],
      size: { size, risky: false, source: "heuristic", reason: "" },
    }).legs.find(leg => leg.phase === phase)!;
  };

  test("switching claude to antigravity in one command moves repair (and unbacked repair-strong) along and says so", async () => {
    store.setPhaseConfig(INSTALLATION_SCOPE, "plan", "claude", OPUS, "alex", T0);
    store.setPhaseConfig(INSTALLATION_SCOPE, "build", "claude", SONNET, "alex", T0);
    store.setPhaseConfig(INSTALLATION_SCOPE, "repair", "claude", HAIKU, "alex", T0, "high");
    store.setPhaseTierConfig(INSTALLATION_SCOPE, "repair", "strong", "claude", OPUS, "alex", T0, "max");
    store.setPhaseConfig(INSTALLATION_SCOPE, "review", "codex", "gpt-5.4", "alex", T0);

    const switched = await cli(["set", "build", "--provider", "antigravity", "--model", "gemini-4-neon", "--as", "alex", "--token", token]);
    expect(switched.code, switched.out).toBe(0);
    expect(switched.out).toContain("repair moved with it to antigravity · gemini-4-neon");
    expect(switched.out).toContain("strong repair moved with it to antigravity · gemini-4-neon");
    expect(checkScope(store, null)).toEqual({ kind: "ok" });
    expect(routeOf("medium", "build")).toMatchObject({ provider: "antigravity", model: "gemini-4-neon" });
    expect(routeOf("medium", "repair")).toMatchObject({ provider: "antigravity", model: "gemini-4-neon" });
    expect(routeOf("large", "repair")).toMatchObject({ provider: "antigravity", model: "gemini-4-neon" });

    expect(routeOf("medium", "repair").effort).toBeUndefined();
    expect(routeOf("large", "repair").effort).toBeUndefined();
    // A repair model already on antigravity keeps its own effort when build stays on antigravity.
    store.setPhaseConfig(INSTALLATION_SCOPE, "repair", "antigravity", "gemini-4-argon", "alex", T0, "high");
    const sameProvider = await cli(["set", "build", "--provider", "antigravity", "--model", "gemini-4-carbon", "--as", "alex", "--token", token]);
    expect(sameProvider.code, sameProvider.out).toBe(0);
    expect(sameProvider.out).not.toContain("repair moved with it");
    expect(rowAt(store, INSTALLATION_SCOPE, { phase: "repair", tier: "routine" })).toEqual({ provider: "antigravity", model: "gemini-4-argon", effort: "high" });
  });

  test("switching build --tier strong moves repair-strong onto the new provider in the same transaction", async () => {
    store.setPhaseConfig(INSTALLATION_SCOPE, "plan", "claude", OPUS, "alex", T0);
    store.setPhaseConfig(INSTALLATION_SCOPE, "build", "claude", SONNET, "alex", T0);
    store.setPhaseConfig(INSTALLATION_SCOPE, "repair", "claude", HAIKU, "alex", T0);
    store.setPhaseTierConfig(INSTALLATION_SCOPE, "build", "strong", "claude", OPUS, "alex", T0);
    store.setPhaseTierConfig(INSTALLATION_SCOPE, "repair", "strong", "claude", OPUS, "alex", T0);
    store.setPhaseConfig(INSTALLATION_SCOPE, "review", "codex", "gpt-5.4", "alex", T0);

    const switched = await cli(["set", "build", "--tier", "strong", "--provider", "antigravity", "--model", "gemini-4-neon", "--as", "alex", "--token", token, "--json"]);
    expect(switched.code, switched.out).toBe(0);
    expect(JSON.parse(switched.out)).toMatchObject({
      ok: true,
      repairFollowed: [{ slot: "repair-strong", provider: "antigravity", model: "gemini-4-neon" }],
    });
    expect(checkScope(store, null)).toEqual({ kind: "ok" });
    // Routine remains claude + claude; strong moves to antigravity + antigravity.
    expect(routeOf("medium", "repair")).toMatchObject({ provider: "claude", model: HAIKU });
    expect(routeOf("large", "build")).toMatchObject({ provider: "antigravity", model: "gemini-4-neon" });
    expect(routeOf("large", "repair")).toMatchObject({ provider: "antigravity", model: "gemini-4-neon" });
  });

  test("applyModelChoices with followRepair (Settings -> Models save path) also clears/moves repair-strong", () => {
    store.setPhaseConfig(INSTALLATION_SCOPE, "plan", "claude", OPUS, "alex", T0);
    store.setPhaseConfig(INSTALLATION_SCOPE, "build", "claude", SONNET, "alex", T0);
    store.setPhaseConfig(INSTALLATION_SCOPE, "repair", "claude", HAIKU, "alex", T0);
    store.setPhaseTierConfig(INSTALLATION_SCOPE, "build", "strong", "claude", OPUS, "alex", T0);
    store.setPhaseTierConfig(INSTALLATION_SCOPE, "repair", "strong", "claude", OPUS, "alex", T0);
    store.setPhaseConfig(INSTALLATION_SCOPE, "review", "codex", "gpt-5.4", "alex", T0);

    const saved = applyModelChoices(
      store,
      {
        scope: INSTALLATION_SCOPE,
        change: [
          { slot: { phase: "build", tier: "routine" }, to: { provider: "antigravity", model: "gemini-4-neon" } },
          { slot: { phase: "build", tier: "strong" }, to: { provider: "antigravity", model: "gemini-4-neon" } },
          { slot: { phase: "repair", tier: "routine" }, to: { provider: "claude", model: HAIKU } },
        ],
        expected: { state: stateDigest(store, INSTALLATION_SCOPE) },
        strict: true,
        knownProject: () => false,
        followRepair: true,
      },
      operator(),
      T0,
    );
    expect(saved).toMatchObject({ ok: true });
    if (saved.ok) {
      expect(saved.repairFollowed?.map(one => `${one.slot.phase}-${one.slot.tier}`)).toEqual(["repair-routine", "repair-strong"]);
    }
    expect(rowAt(store, INSTALLATION_SCOPE, { phase: "repair", tier: "routine" })).toBeNull();
    expect(rowAt(store, INSTALLATION_SCOPE, { phase: "repair", tier: "strong" })).toBeNull();
    expect(checkScope(store, null)).toEqual({ kind: "ok" });
  });

  test("mixed-tier project switch: installation claude routine+strong build and claude routine repair (no strong repair); project switches only routine build to antigravity", async () => {
    store.createTask({ id: "t-proj", title: "Project task" }, T0);
    store.placeTask(store.refFor(BUILT_IN, "t-proj").id, REPO);
    store.setPhaseConfig(INSTALLATION_SCOPE, "plan", "claude", OPUS, "alex", T0);
    store.setPhaseConfig(INSTALLATION_SCOPE, "build", "claude", SONNET, "alex", T0);
    store.setPhaseTierConfig(INSTALLATION_SCOPE, "build", "strong", "claude", OPUS, "alex", T0);
    store.setPhaseConfig(INSTALLATION_SCOPE, "repair", "claude", HAIKU, "alex", T0);
    store.setPhaseConfig(INSTALLATION_SCOPE, "review", "codex", "gpt-5.4", "alex", T0);

    // 1. CLI path: `config set build --repo REPO --provider antigravity --model gemini-4-neon`
    const switched = await cli(["set", "build", "--repo", REPO, "--provider", "antigravity", "--model", "gemini-4-neon", "--as", "alex", "--token", token, "--json"]);
    expect(switched.code, switched.out).toBe(0);
    expect(JSON.parse(switched.out)).toMatchObject({
      ok: true,
      repairFollowed: [
        { slot: "repair", provider: "antigravity", model: "gemini-4-neon" },
        { slot: "repair-strong", provider: "claude", model: OPUS },
      ],
    });
    expect(rowAt(store, REPO, { phase: "build", tier: "routine" })).toEqual({ provider: "antigravity", model: "gemini-4-neon", effort: null });
    expect(rowAt(store, REPO, { phase: "build", tier: "strong" })).toBeNull();
    expect(rowAt(store, REPO, { phase: "repair", tier: "routine" })).toEqual({ provider: "antigravity", model: "gemini-4-neon", effort: null });
    expect(rowAt(store, REPO, { phase: "repair", tier: "strong" })).toEqual({ provider: "claude", model: OPUS, effort: null });
    expect(checkScope(store, REPO)).toEqual({ kind: "ok" });

    const candidates = resolveRouteCandidates(store, REPO);
    expect(candidates.ok).toBe(true);
    if (!candidates.ok) throw new Error(candidates.problem);
    for (const size of ["small", "medium", "large"] as const) {
      const route = recommendRoute({
        qualityMode: "default", evidence: [], publication: "none", overrides: [],
        candidates: candidates.candidates,
        size: { size, risky: false, source: "heuristic", reason: "" },
      });
      expect(routeProblems(route), `size=${size}`).toEqual([]);
      if (size === "large") {
        expect(route.legs.find(l => l.phase === "build")).toMatchObject({ provider: "claude", model: OPUS });
        expect(route.legs.find(l => l.phase === "repair")).toMatchObject({ provider: "claude", model: OPUS });
      } else {
        expect(route.legs.find(l => l.phase === "build")).toMatchObject({ provider: "antigravity", model: "gemini-4-neon" });
        expect(route.legs.find(l => l.phase === "repair")).toMatchObject({ provider: "antigravity", model: "gemini-4-neon" });
      }
    }

    // 2. Settings save path with strong-builder field set to "inherit" (to: null) on a fresh project.
    const repo2 = "/repo/other";
    const saved = applyModelChoices(
      store,
      {
        scope: repo2,
        change: [
          { slot: { phase: "plan", tier: "routine" }, to: null },
          { slot: { phase: "plan", tier: "strong" }, to: null },
          { slot: { phase: "build", tier: "light" }, to: null },
          { slot: { phase: "build", tier: "routine" }, to: { provider: "antigravity", model: "gemini-4-neon" } },
          { slot: { phase: "build", tier: "strong" }, to: null }, // "inherit"
          { slot: { phase: "repair", tier: "routine" }, to: null }, // "inherit"
          { slot: { phase: "review", tier: "routine" }, to: null },
          { slot: { phase: "review", tier: "strong" }, to: null },
        ],
        expected: { state: stateDigest(store, repo2) },
        strict: true,
        knownProject: r => r === REPO || r === repo2,
        followRepair: true,
      },
      operator(),
      T0,
    );
    expect(saved).toMatchObject({ ok: true });
    expect(rowAt(store, repo2, { phase: "repair", tier: "routine" })).toEqual({ provider: "antigravity", model: "gemini-4-neon", effort: null });
    expect(rowAt(store, repo2, { phase: "repair", tier: "strong" })).toEqual({ provider: "claude", model: OPUS, effort: null });
    expect(checkScope(store, repo2)).toEqual({ kind: "ok" });
    const cand2 = resolveRouteCandidates(store, repo2);
    expect(cand2.ok).toBe(true);
    if (!cand2.ok) throw new Error(cand2.problem);
    for (const size of ["small", "large"] as const) {
      const route = recommendRoute({
        qualityMode: "default", evidence: [], publication: "none", overrides: [],
        candidates: cand2.candidates,
        size: { size, risky: false, source: "heuristic", reason: "" },
      });
      expect(routeProblems(route), `settings size=${size}`).toEqual([]);
    }
  });
});
