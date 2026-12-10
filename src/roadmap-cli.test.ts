/**
 * `toolroll roadmap …` CLI contract & behavior tests:
 * - JSON envelopes (`envelopeVersion`, `ok`, `command`), exit codes (0/2/3).
 * - `--key` idempotency replay, repeatable `--label`/`--where`/`--add`/`--remove`.
 * - Secret refusal on add/comment, dependency cycle refusal, unauthenticated refusal.
 * - Zero-poll WAL `roadmap wait` (exit 3 on timeout; immediate wake on matching commit).
 * - Stale-safe `roadmap promote` preview vs `--yes --digest` commit.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ENVELOPE_VERSION } from "./envelope.js";
import { runOperate } from "./operate.js";
import { hashPassword } from "./scope.js";
import { enrollOwnerPassword, initLocalMode, localModeOf, openStore } from "./store.js";

const T0 = new Date("2026-12-09T12:00:00.000Z");

let dir = "";
let db = "";
let repo = "";

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-rm-cli-")));
  db = join(dir, "orders.db");
  repo = join(dir, "shop");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  const store = openStore(db, { createdBy: "laptop" });
  try {
    store.upsertProject(repo, "shop", T0);
    initLocalMode(store, { owner: "alex", fenceAvailable: true, now: T0 });
  } finally {
    store.close();
  }
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function cli(argv: string[]): Promise<{ code: number; body: Record<string, unknown> }> {
  const lines: string[] = [];
  const code = await runOperate("roadmap", [...argv, "--json"], line => lines.push(line), {
    databaseFile: db,
    now: T0,
  });
  const raw = lines.join("\n").trim();
  const body = JSON.parse(raw) as Record<string, unknown>;
  expect(body["envelopeVersion"]).toBe(ENVELOPE_VERSION);
  return { code, body };
}

test("schema, add (--key replay & repeatable --label), list, show, move, label, dep, comment, archive, restore, config", async () => {
  const schema = await cli(["schema"]);
  expect(schema.code).toBe(0);
  expect(schema.body["ok"]).toBe(true);
  expect(schema.body["command"]).toBe("roadmap schema");
  const cols = (schema.body["schema"] as { columns: { id: string }[] }).columns.map(c => c.id);
  expect(cols).toEqual(["inbox", "next_up", "in_progress", "done"]);

  const added1 = await cli([
    "add", "Tighten webhook backoff",
    "--repo", repo,
    "--priority", "2",
    "--label", "area=api",
    "--label", "ux",
    "--due", "2026-12-24",
    "--key", "k-add-1",
  ]);
  expect(added1.code).toBe(0);
  expect(added1.body).toMatchObject({ ok: true, command: "roadmap add", itemId: "rm-1", replayed: false });

  // Same --key replays the first answer without creating a duplicate item.
  const addedReplay = await cli([
    "add", "Tighten webhook backoff",
    "--repo", repo,
    "--priority", "2",
    "--label", "area=api",
    "--label", "ux",
    "--due", "2026-12-24",
    "--key", "k-add-1",
  ]);
  expect(addedReplay.code).toBe(0);
  expect(addedReplay.body).toMatchObject({ ok: true, itemId: "rm-1", replayed: true });

  // Secret in body is refused and writes nothing.
  const secret = await cli(["add", "Leak test", "--body", `token=ghp_${"A".repeat(36)}`]);
  expect(secret.code).toBe(2);
  expect(secret.body["ok"]).toBe(false);
  expect(secret.body["reason"]).toBe("secret-detected");

  // Add second item for dep + move.
  const added2 = await cli(["add", "Ship retry metrics", "--repo", repo, "--column", "next_up"]);
  expect(added2.code).toBe(0);
  expect(added2.body["itemId"]).toBe("rm-2");

  // Move rm-1 to next_up before rm-2.
  const moved = await cli(["move", "rm-1", "--to", "next_up", "--before", "rm-2"]);
  expect(moved.code).toBe(0);
  expect(moved.body).toMatchObject({ ok: true, itemId: "rm-1", columnId: "next_up" });

  // Label add & remove (verifying --remove takes a value on `roadmap label`).
  const labeled = await cli(["label", "rm-1", "--add", "team=core", "--remove", "tag=ux"]);
  expect(labeled.code).toBe(0);

  // Dep add + cycle refusal + remove (verifying --remove is a switch on `roadmap dep`).
  expect((await cli(["dep", "rm-1", "--blocks", "rm-2"])).code).toBe(0);
  const cycle = await cli(["dep", "rm-2", "--blocks", "rm-1"]);
  expect(cycle.code).toBe(3);
  expect(cycle.body["reason"]).toBe("dep-cycle");
  expect((await cli(["dep", "rm-1", "--blocks", "rm-2", "--remove"])).code).toBe(0);

  // Comment with --key idempotency.
  const c1 = await cli(["comment", "rm-1", "Verified with staging logs.", "--key", "k-c1"]);
  expect(c1.code).toBe(0);
  expect(c1.body["replayed"]).toBe(false);
  const c2 = await cli(["comment", "rm-1", "Verified with staging logs.", "--key", "k-c1"]);
  expect(c2.code).toBe(0);
  expect(c2.body["replayed"]).toBe(true);

  // List filtered by --where and --column.
  const listed = await cli(["list", "--column", "next_up", "--where", "team=core"]);
  expect(listed.code).toBe(0);
  const board = listed.body["board"] as { totalCount: number; columns: { id: string; items: { id: string }[] }[] };
  expect(board.totalCount).toBe(1);
  expect(board.columns.find(c => c.id === "next_up")?.items.map(i => i.id)).toEqual(["rm-1"]);

  // Show full detail.
  const shown = await cli(["show", "rm-1"]);
  expect(shown.code).toBe(0);
  const detail = shown.body["detail"] as { item: { id: string; allLabels: { k: string; v: string }[] }; comments: unknown[] };
  expect(detail.item.allLabels.map(l => `${l.k}=${l.v}`).sort()).toEqual(["area=api", "team=core"]);
  expect(detail.comments).toHaveLength(1);

  // Archive + restore.
  expect((await cli(["archive", "rm-2", "--reason", "Superseded"])).code).toBe(0);
  expect((await cli(["restore", "rm-2"])).code).toBe(0);

  // Config update.
  const cfg = await cli(["config", "--name", "Engineering Roadmap", "--status-sync", "on"]);
  expect(cfg.code).toBe(0);
  const schemaAfter = await cli(["schema"]);
  expect((schemaAfter.body["schema"] as { board: { name: string; statusSync: boolean } }).board).toMatchObject({
    name: "Engineering Roadmap",
    statusSync: true,
  });
});

test("events and zero-poll wait return exit 3 on timeout and wake on matching commit", async () => {
  await cli(["add", "First item", "--repo", repo, "--label", "area=sync"]);
  const ev = await cli(["events", "--since", "0"]);
  expect(ev.code).toBe(0);
  const latestSeq = Number(ev.body["latestSeq"]);
  expect(latestSeq).toBeGreaterThan(0);

  // Timeout returns exit 3 (`reason: "timeout"`).
  const timedOut = await cli(["wait", "--since", String(latestSeq), "--timeout", "0.05"]);
  expect(timedOut.code).toBe(3);
  expect(timedOut.body).toMatchObject({ ok: false, command: "roadmap wait", reason: "timeout" });

  // Concurrent write wakes `roadmap wait` without polling.
  const waitPromise = cli(["wait", "--since", String(latestSeq), "--where", "area=sync", "--timeout", "5"]);
  setImmediate(() => { void cli(["comment", "rm-1", "Wake up!"]); });
  const woke = await waitPromise;
  expect(woke.code).toBe(0);
  expect(woke.body["ok"]).toBe(true);
  expect((woke.body["events"] as { kind: string }[]).some(e => e.kind === "commented")).toBe(true);
});

test("promote previews by default, refuses stale --digest, commits with --yes, and supports link/unlink", async () => {
  await cli(["add", "Build rate limiter", "--repo", repo, "--body", "Cap API bursts per token."]);

  const preview = await cli(["promote", "rm-1"]);
  expect(preview.code).toBe(0);
  expect(preview.body["applied"]).toBe(false);
  const digest = (preview.body["preview"] as { proposalDigest: string }).proposalDigest;
  expect(typeof digest).toBe("string");
  expect(digest.length).toBe(64);

  // Stale digest refused with exit 3.
  const stale = await cli(["promote", "rm-1", "--yes", "--digest", "0".repeat(64)]);
  expect(stale.code).toBe(3);
  expect(stale.body["reason"]).toBe("stale-proposal");

  // Commit with exact preview digest creates a real task linked to rm-1.
  const committed = await cli(["promote", "rm-1", "--yes", "--digest", digest, "--key", "k-prom-1"]);
  expect(committed.code).toBe(0);
  expect(committed.body).toMatchObject({ ok: true, applied: true, itemId: "rm-1", replayed: false });
  const taskId = String(committed.body["taskId"]);
  expect(taskId.length).toBeGreaterThan(0);

  // BLOCKER 19: replaying identical promote with original --digest and --key succeeds cleanly!
  const replayWithDigest = await cli(["promote", "rm-1", "--yes", "--digest", digest, "--key", "k-prom-1"]);
  expect(replayWithDigest.code).toBe(0);
  expect(replayWithDigest.body).toMatchObject({ ok: true, applied: true, itemId: "rm-1", taskId, replayed: true });

  // BLOCKER 19: replaying identical promote WITHOUT --digest and same --key also succeeds cleanly!
  await cli(["add", "Build retry queue", "--repo", repo, "--body", "Backoff failed deliveries."]);
  const firstNoDigest = await cli(["promote", "rm-2", "--yes", "--key", "k-prom-2"]);
  expect(firstNoDigest.code).toBe(0);
  const taskId2 = String(firstNoDigest.body["taskId"]);
  const replayNoDigest = await cli(["promote", "rm-2", "--yes", "--key", "k-prom-2"]);
  expect(replayNoDigest.code).toBe(0);
  expect(replayNoDigest.body).toMatchObject({ ok: true, applied: true, itemId: "rm-2", taskId: taskId2, replayed: true });

  // Reusing same key with different title still refuses with idempotency-conflict.
  const conflict = await cli(["promote", "rm-2", "--yes", "--title", "Different title", "--key", "k-prom-2"]);
  expect(conflict.code).toBe(3);
  expect(conflict.body["reason"]).toBe("idempotency-conflict");

  // Unlink & re-link via `roadmap link`.
  expect((await cli(["link", "rm-1", taskId, "--unlink"])).code).toBe(0);
  expect((await cli(["link", "rm-1", taskId, "--relation", "related"])).code).toBe(0);
});

test("writes refuse without approver credentials once a password is set", async () => {
  const store = openStore(db, { createdBy: "laptop" });
  try {
    const enrolled = enrollOwnerPassword(store, "alex", hashPassword("correct horse battery staple"), localModeOf(store)!.generation, T0);
    expect(enrolled.ok).toBe(true);
  } finally {
    store.close();
  }
  const denied = await cli(["add", "Should fail without password"]);
  expect(denied.code).toBe(3);
  expect(denied.body["reason"]).toBe("unauthenticated");

  const allowed = await cli(["add", "Works with password", "--as", "alex", "--token", "correct horse battery staple"]);
  expect(allowed.code).toBe(0);
  expect(allowed.body["itemId"]).toBe("rm-1");
});
