/** The worker adoption record an update's health check reads: one aggregated record across every managed repo. */
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { AdoptionMarkerRetry, adoptionCoversRepos, durableJson, readWorkerAdoptionMarker, recordWorkerAdoptionDone, sqliteLock } from "./update-primitives.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "adoption-record-")); dirs.push(dir); return dir; };

describe("worker adoption record (c4-adopt)", () => {
  test("each repo adds its own entry; carried is their sum; nothing a repo wrote is lost", () => {
    const dir = scratch();
    recordWorkerAdoptionDone(dir, { version: "0.9.147", runner: "laptop", repo: "/code/a", carried: { adopted: 2, closedOut: 0, retired: 0 }, boot: "b1" }, new Date("2026-12-06T10:00:01Z"));
    recordWorkerAdoptionDone(dir, { version: "0.9.147", runner: "laptop", repo: "/code/b", carried: { adopted: 1, closedOut: 1, retired: 1 }, boot: "b1" }, new Date("2026-12-06T10:00:02Z"));
    const marker = readWorkerAdoptionMarker(dir)!;
    expect(Object.keys(marker.repos).sort()).toEqual(["/code/a", "/code/b"]);
    expect(marker.carried).toEqual({ adopted: 3, closedOut: 1, retired: 1 });
    expect(marker.at).toBe("2026-12-06T10:00:02.000Z");
  });

  test("the health check passes only once every managed repo adopted after the old worker stopped", () => {
    const dir = scratch();
    const stopped = Date.parse("2026-12-06T10:00:00Z");
    recordWorkerAdoptionDone(dir, { version: "0.9.147", runner: "laptop", repo: "/code/a", carried: { adopted: 1, closedOut: 0, retired: 0 }, boot: "b1" }, new Date("2026-12-06T10:00:01Z"));
    expect(adoptionCoversRepos(readWorkerAdoptionMarker(dir)!, ["/code/a", "/code/b"], stopped)).toBe(false);
    recordWorkerAdoptionDone(dir, { version: "0.9.147", runner: "laptop", repo: "/code/b", carried: { adopted: 0, closedOut: 0, retired: 0 }, boot: "b1" }, new Date("2026-12-06T10:00:03Z"));
    expect(adoptionCoversRepos(readWorkerAdoptionMarker(dir)!, ["/code/a", "/code/b"], stopped)).toBe(true);
    // Written at or before the stop (the old worker's): never counted.
    expect(adoptionCoversRepos(readWorkerAdoptionMarker(dir)!, ["/code/a", "/code/b"], Date.parse("2026-12-06T10:00:02Z"))).toBe(false);
  });

  test("a new worker process starts the record afresh: an earlier worker's repos never count for it", () => {
    const dir = scratch();
    recordWorkerAdoptionDone(dir, { version: "0.9.146", runner: "laptop", repo: "/code/a", carried: { adopted: 5, closedOut: 0, retired: 0 }, boot: "old" }, new Date("2026-12-06T09:00:00Z"));
    recordWorkerAdoptionDone(dir, { version: "0.9.147", runner: "laptop", repo: "/code/b", carried: { adopted: 1, closedOut: 0, retired: 0 }, boot: "new" }, new Date("2026-12-06T10:00:01Z"));
    const marker = readWorkerAdoptionMarker(dir)!;
    expect(Object.keys(marker.repos)).toEqual(["/code/b"]);
    expect(marker.carried.adopted).toBe(1);
  });

  test("a new registration starts the adoption record afresh even within the same boot, and malformed registeredAt is rejected", () => {
    const dir = scratch();
    recordWorkerAdoptionDone(
      dir,
      { version: "0.9.164", runner: "laptop", repo: "/code/a", carried: { adopted: 2, closedOut: 0, retired: 0 }, boot: "b1", registeredAt: "2026-12-10T10:00:01.000Z" },
      new Date("2026-12-10T10:00:02.000Z"),
    );
    recordWorkerAdoptionDone(
      dir,
      { version: "0.9.164", runner: "laptop", repo: "/code/b", carried: { adopted: 1, closedOut: 0, retired: 0 }, boot: "b1", registeredAt: "2026-12-10T10:00:05.000Z" },
      new Date("2026-12-10T10:00:06.000Z"),
    );
    const marker = readWorkerAdoptionMarker(dir)!;
    expect(marker.registeredAt).toBe("2026-12-10T10:00:05.000Z");
    expect(Object.keys(marker.repos)).toEqual(["/code/b"]);
    expect(marker.carried.adopted).toBe(1);

    durableJson(join(dir, "worker-adoption.json"), { ...marker, registeredAt: "" });
    expect(readWorkerAdoptionMarker(dir)).toBeNull();
  });

  test("a failed durableJson write returns false and AdoptionMarkerRetry retries with bounded backoff until health passes", () => {
    const dir = scratch();
    const stopped = Date.parse("2026-12-06T10:00:00.000Z");
    let attempts = 0;
    const flakyWriter = (file: string, value: unknown): void => {
      attempts++;
      if (attempts <= 2) throw new Error("ENOSPC: transient write failure");
      durableJson(file, value);
    };
    const retry = new AdoptionMarkerRetry(500, 1_500, flakyWriter);
    const info = { version: "0.9.161", runner: "laptop", repo: "/code/a", carried: { adopted: 1, closedOut: 0, retired: 0 }, boot: "b1" };

    // First write fails: marker absent, backoff is 500ms.
    expect(retry.tryRecord(dir, info, new Date(stopped + 1_000))).toBe(false);
    expect(retry.done).toBe(false);
    expect(retry.attemptsFailed).toBe(1);
    expect(retry.nextDelayMs).toBe(500);
    expect(readWorkerAdoptionMarker(dir)).toBeNull();
    // Before backoff elapses, due() is false and writer is not invoked again.
    expect(retry.due(stopped + 1_400)).toBe(false);
    expect(retry.tryRecord(dir, info, new Date(stopped + 1_400))).toBe(false);
    expect(attempts).toBe(1);

    // Second write fails: backoff doubles to 1000ms (bounded by maxMs 1500ms).
    expect(retry.due(stopped + 1_500)).toBe(true);
    expect(retry.tryRecord(dir, info, new Date(stopped + 1_500))).toBe(false);
    expect(retry.attemptsFailed).toBe(2);
    expect(retry.nextDelayMs).toBe(1_000);
    expect(readWorkerAdoptionMarker(dir)).toBeNull();

    // Third write succeeds once backoff elapses: marker written and health passes.
    expect(retry.due(stopped + 2_500)).toBe(true);
    expect(retry.tryRecord(dir, info, new Date(stopped + 2_500))).toBe(true);
    expect(retry.done).toBe(true);
    expect(attempts).toBe(3);
    const marker = readWorkerAdoptionMarker(dir);
    expect(marker).not.toBeNull();
    expect(adoptionCoversRepos(marker!, ["/code/a"], stopped)).toBe(true);
  });

  test("sqliteLock creates new lock files atomically as 0600 and still refuses group-readable or linked files", () => {
    const dir = scratch();
    const lockPath = join(dir, "worker.sqlite");
    const held = sqliteLock(lockPath);
    expect(held).not.toBeNull();
    try {
      if (process.platform !== "win32") expect(statSync(lockPath).mode & 0o777).toBe(0o600);
      expect(sqliteLock(lockPath)).toBeNull();
    } finally {
      held?.close();
    }
    if (process.platform !== "win32") {
      const loose = join(dir, "loose.sqlite");
      writeFileSync(loose, "");
      chmodSync(loose, 0o644);
      expect(() => sqliteLock(loose)).toThrow(/owner-only regular file/);
      const linked = join(dir, "linked.sqlite");
      symlinkSync(lockPath, linked);
      expect(() => sqliteLock(linked)).toThrow(/owner-only regular file/);
    }
  });
});
