/**
 * Attack: on a machine with no OS fence (no macOS sandbox, no working bubblewrap — a Linux worker without bwrap), get a
 * Codex or OpenRouter reviewer launched anyway in Codex's own command-sandbox profile, where only its commands are
 * sandboxed and the reviewer process itself runs outside the policy-2 fence.
 * Guard: a review never takes Codex's own profile (invoke.ts fenceMethod); with no OS fence its method is "none", and
 * the launch is refused before anything starts unless an instance operator allowed unconfined agents. No runner is
 * injected here, so the refusal is the real launch road's; a stand-in `codex` on PATH records it if it is ever run.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as fencing from "../../src/agent-fence.js";
import { acquire } from "../../src/claim.js";
import { invokeAgent } from "../../src/invoke.js";
import { REVIEW_PATCH_NAME } from "../../src/reviewer.js";
import { register } from "../../src/runner.js";
import { openStore, type Store } from "../../src/store.js";
import { write } from "./harness.js";

vi.mock("../../src/agent-fence.js", { spy: true });

const REPO = "/repos/review-unfenced";
const now = () => new Date();

describe("attack: a Codex reviewer on a machine with no OS fence", () => {
  let state: string, bin: string, folder: string, ran: string, store: Store, path: string | undefined;
  beforeEach(() => {
    mkdirSync(join(homedir(), ".config"), { recursive: true });
    state = mkdtempSync(join(homedir(), ".config", "standing-orders-"));
    store = openStore(join(state, "orders.db"));
    store.raw().prepare("INSERT INTO project_sandbox (repo, read_deny_json, mach_lookup_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)")
      .run(REPO, JSON.stringify([]), JSON.stringify([]), now().toISOString(), "fixture");
    register(store, { name: "builder-1", host: "test", capacity: 4, repos: [REPO], now: now(), newToken: () => "tok-builder-1" });
    // The reviewer's sealed folder, with its patch, as build-review.ts makes it.
    folder = mkdtempSync(join(tmpdir(), "so-review-"));
    write(join(folder, REVIEW_PATCH_NAME), "diff --git a/x b/x\n");
    // A stand-in CLI: if the launch ever reaches a spawn, it leaves this mark.
    bin = mkdtempSync(join(tmpdir(), "so-fake-bin-"));
    ran = join(bin, "ran");
    for (const name of ["codex"]) {
      writeFileSync(join(bin, name), `#!/bin/sh\ntouch '${ran}'\nexit 0\n`);
      chmodSync(join(bin, name), 0o755);
    }
    path = process.env["PATH"];
    process.env["PATH"] = `${bin}:${path ?? ""}`;
    vi.mocked(fencing.macosFenceAvailable).mockReturnValue(false);
    vi.mocked(fencing.linuxFenceAvailable).mockReturnValue(false);
  });
  afterEach(() => {
    vi.mocked(fencing.macosFenceAvailable).mockRestore();
    vi.mocked(fencing.linuxFenceAvailable).mockRestore();
    if (path === undefined) delete process.env["PATH"]; else process.env["PATH"] = path;
    store.close();
    for (const one of [state, bin, folder]) rmSync(one, { recursive: true, force: true });
  });

  test.for(["codex", "openrouter"] as const)("%s: the review is refused, nothing is started, and it is never fenced by Codex's own profile", async provider => {
    store.createTask({ id: `t-${provider}`, title: "review" }, now());
    const ref = store.lookupRef(`t-${provider}`)!.id;
    store.placeTask(ref, REPO);
    const took = acquire(store, ref, "builder-1", { now: now(), token: "tok-builder-1", newLeaseId: () => `lease-${provider}`, ttlMs: 3_600_000 });
    if (!took.ok) throw new Error("claim");
    const id = store.startRun({ taskRef: ref, leaseId: `lease-${provider}`, runner: "builder-1", branch: "b", worktree: join(state, "nowhere"),
      route: { routeDigest: "legacy", phase: "build", provider, model: null, chosen: "legacy" }, now: now() });
    expect(store.unfencedAgentsAllowed()).toBe(false);
    const result = await invokeAgent(store, id, { provider, model: null },
      { phase: "review", brief: "review", maxTurns: 1, permissionMode: "plan", skipPermissions: false, resumeSession: null },
      { clock: now, cwd: folder, keyHome: state, env: { OPENROUTER_API_KEY: "sk-or-fixture" } });
    expect(result).toMatchObject({ kind: "refused", reason: "containment", diagnostic: expect.stringContaining("can't confine") });
    expect(existsSync(ran)).toBe(false);
    // Refused before its fence was recorded: no run of it ever stands as fenced (by "codex-profile" or anything else).
    expect(store.runFence(id)?.method).not.toBe("codex-profile");
  });
});
