/**
 * The words a paired phone says its person typed (companion/work.ts typedOf) are a quote and nothing more: they never
 * make a task ask for less, never cover words the app or an agent filled in, and no other caller can leave one.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { mintApiToken } from "../../src/api-tokens.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, savePendingDevice } from "../../src/companion/store.js";
import type { PairedDevicePrincipal } from "../../src/companion/daemon.js";
import { createCompanionWork } from "../../src/companion/work.js";
import { revisionSourceOf } from "../../src/result-review.js";
import { addApprover, approve, propose } from "../../src/scope.js";
import { createDecisionServer } from "../../src/serve.js";
import { openStore, type Store } from "../../src/store.js";
import { writtenBy } from "../../src/task-source.js";
import { unlockPhone } from "../webauthn-test-support.js";

const T0 = new Date("2026-12-20T09:00:00.000Z"), clock = () => T0;
const KEY = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const PATCH = "diff --git a/src/total.ts b/src/total.ts\n--- a/src/total.ts\n+++ b/src/total.ts\n@@ -1 +1 @@\n-one\n+two\n";
let dir: string, root: string, repo: string, store: Store, token: string, server: Server | null;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "so-typed-"));
  root = join(dir, "evidence");
  mkdirSync(root); mkdirSync(join(dir, "shop"));
  repo = realpathSync(join(dir, "shop"));
  store = openStore(join(dir, "state.db"));
  for (const phase of ["build", "plan", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "ops", T0);
  const ana = addApprover(store, "ana", T0);
  if (!ana.ok) throw new Error("ana");
  token = ana.token;
  loadOrCreateCompanionHostKeys(store.handle, T0);
  server = null;
});
afterEach(async () => {
  if (server !== null) await new Promise<void>(resolve => server!.close(() => resolve()));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const work = () => createCompanionWork({ runtime: { store, clock, evidenceRoot: root, managedRepos: () => [repo], visible: one => one === repo, familyOf: task => store.taskFamilyOf(task, [repo], false), runVisible: () => true }, nowMs: () => T0.getTime() });
async function phone(): Promise<PairedDevicePrincipal> {
  const identity = store.workspaceIdentity();
  savePendingDevice(store.handle, { deviceId: "dev_ana", accountName: "ana", deviceName: "iPhone", phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2),
    devicePsk: Buffer.alloc(32, 3), recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf("ana")!.generation, createdAt: T0.toISOString() });
  expect(activatePendingDevice(store, "dev_ana", T0)).toBe("activated");
  return await unlockPhone(store, clock, { kind: "paired-device", deviceId: "dev_ana", accountName: "ana", workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false });
}
/** An approved task with a run: working, or finished with a result to send back. */
function task(id: string, finished: boolean): number {
  store.createTask({ id, title: `Work ${id}` }, T0);
  const ref = store.refFor("built-in", id).id;
  store.placeTask(ref, repo);
  propose(store, { taskId: id, goal: `do ${id}`, touches: ["src/"], acceptance: [{ id: "c1", statement: "It holds", how: null, evidence: ["manual-review"] }], now: T0 });
  if (!approve(store, id, "ana", T0, store.getScope(id)!.digest, token).ok) throw new Error("approve");
  const route = store.routeAuthorityFor(ref, "builder");
  if (!route?.ok) throw new Error("route");
  if (!finished) store.handle.prepare("INSERT INTO claim (task_ref, runner, lease_id, lease_generation, acquired_at, heartbeat_at, expires_at) VALUES (?, 'desk', ?, 1, ?, ?, ?)")
    .run(ref, `l-${id}`, T0.toISOString(), T0.toISOString(), new Date(T0.getTime() + 60_000).toISOString());
  const run = store.startRun({ taskRef: ref, leaseId: `l-${id}`, runner: "desk", branch: `so/${id}`, worktree: `/pool/${id}`, route: route.stamp, now: T0 });
  store.stampRun(run, { scopeDigest: store.getScope(id)!.digest });
  if (!finished) return run;
  store.finishRun(run, { outcome: "built", committed: true, now: T0 });
  store.setTaskState(id, "done", T0);
  mkdirSync(join(root, String(run)), { recursive: true });
  writeFileSync(join(root, String(run), "terminal-diff.patch"), PATCH);
  store.saveArtifact({ run, kind: "terminal-diff", key: `${run}/terminal-diff.patch`, bytesOriginal: PATCH.length, bytesStored: PATCH.length, truncated: false, sha256: createHash("sha256").update(PATCH).digest("hex"), capture: "terminal-diff capture (exit 0)" }, T0);
  return run;
}
const typed = () => store.handle.prepare("SELECT author, words FROM typed_by_person ORDER BY id").all();

test("attack: a task sent back in typed words asks for exactly what it asks for without the record", async () => {
  // A mode that approves its signer's filings is on, so anything the record loosened would show.
  store.handle.prepare("INSERT INTO operating_mode (repo, name, terms_json, digest, signed_by, signed_at, absolute_expiry) VALUES (?, 'hands-off', ?, 'd', 'ana', ?, ?)")
    .run(repo, JSON.stringify({ autoApproveFiling: true, planAuto: true }), T0.toISOString(), new Date(T0.getTime() + 86_400_000).toISOString());
  const ana = await phone(), w = work();
  const asks = async (id: string, extra: object, n: number) => {
    const run = task(id, true);
    const sent = await w.call(ana, "task.revise", { task: id, run, source: revisionSourceOf(store.getScope(id)!.digest), comments: [], note: "Round half up.", ...extra, idempotencyKey: KEY(n) }) as { task: string; planning: boolean };
    const ref = store.lookupRef(sent.task)!, scope = store.getScope(sent.task);
    const row = store.handle.prepare("SELECT plan, revision_origin, filed_by, filed_by_kind FROM task_ref WHERE id = ?").get(ref.id);
    const note = store.handle.prepare("SELECT id, source_key FROM diff_comment WHERE consumed_by = ?").get(sent.task)!;
    return { planning: sent.planning, row, approved: scope?.approvedDigest ?? null, by: writtenBy(store, sent.task), own: store.ownDiffComment(Number(note["id"])), state: store.getTask(sent.task)?.state, holds: store.activeHolds(ref.id, T0).length };
  };
  const without = await asks("plain", {}, 1);
  expect(typed()).toEqual([]);
  const withRecord = await asks("typed", { typed: "Round half up." }, 2);
  expect(typed()).toEqual([{ author: "ana", words: "Round half up." }]);
  expect(withRecord).toEqual(without);
  expect(without.approved).toBeNull();
});

test("attack: only words the note really holds are recorded, under the phone's own account, once", async () => {
  const ana = await phone(), w = work(), run = task("live", false);
  const steer = (fields: object, n: number) => w.call(ana, "task.steer", { task: "live", run, idempotencyKey: KEY(n), ...fields });
  await steer({ note: "Suggested by the app." }, 1);
  await steer({ note: "Suggested by the app.", typed: "Words nobody sent." }, 2);
  await steer({ note: "Suggested by the app.", typed: "   " }, 3);
  expect(typed()).toEqual([]);
  // An account named in the request is refused, whatever it says.
  await expect(steer({ note: "Mine.", typed: "Mine.", author: "bea" }, 4)).rejects.toMatchObject({ code: "invalid_params" });
  await steer({ note: "The check failed.\n\nTry the smaller fix.", typed: "Try the smaller fix." }, 5);
  await steer({ note: "The check failed.\n\nTry the smaller fix.", typed: "Try the smaller fix." }, 5);
  expect(typed()).toEqual([{ author: "ana", words: "Try the smaller fix." }]);
  // The same tap can't come back claiming more of the note.
  await expect(steer({ note: "The check failed.\n\nTry the smaller fix.", typed: "The check failed." }, 5)).rejects.toMatchObject({ code: "idempotency_key_conflict" });
});

test("attack: a token making the same request files no note and leaves no record", async () => {
  const run = task("live", false);
  server = createDecisionServer({ store, evidenceRoot: root, repos: [repo], configDir: dir });
  const base = await new Promise<string>(resolve => server!.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`)));
  const minted = mintApiToken();
  store.createApiToken({ id: minted.id, account: "ana", name: "script", secretHash: minted.hash, access: "act", projects: null, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "ana" }, new Date());
  const filed: number[] = [];
  for (const bearer of [minted.token, `ana:${token}`]) {
    const response = await fetch(`${base}/t/live/steer`, { method: "POST", redirect: "manual", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ note: "Use the smaller fix.", typed: "Use the smaller fix.", run: String(run) }) });
    filed.push(response.status);
  }
  // A note to an agent is a signed-in person's own act: neither files one, so neither can claim to have typed it.
  expect(filed).toEqual([403, 403]);
  expect(store.listSteerNotes(store.lookupRef("live")!.id)).toEqual([]);
  expect(typed()).toEqual([]);
});
