import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearProtectedStorageMemory,
  prepareProtectedStorage,
  ProtectedStorageRefusal,
  protectedStorageHere,
  protectedStorageStateFile,
  readLook,
  readProtectedStorageState,
  spawnLook,
  STORAGE_UNWALKED_TTL_MS,
  storageLookScript,
  storageWholeRootWords,
  type ProtectedRootState,
  type ProtectedRootWalk,
  type ProtectedStorageState,
  type StorageLook,
} from "./protected-storage.js";
import { openStore } from "./store.js";

describe("protected storage whole-root deny, per-root memory, and fail-closed sandbox boundary", () => {
  let root: string;
  let home: string;
  let safari: string;
  let safariReal: string;
  let chrome: string;
  let chromeOutward: string;

  beforeEach(() => {
    clearProtectedStorageMemory();
    root = realpathSync(mkdtempSync(join(tmpdir(), "so-ps-")));
    home = join(root, "home");
    mkdirSync(join(home, "Library", "Application Support", "Google", "Chrome"), { recursive: true });
    chrome = join(home, "Library", "Application Support", "Google", "Chrome");
    chromeOutward = join(root, "chrome-profile-outside");
    mkdirSync(chromeOutward, { recursive: true });
    symlinkSync(chromeOutward, join(chrome, "Default"), "dir");

    // Relocated Safari root (name != realpath) so tests prove BOTH name and realpath are denied.
    safariReal = join(root, "relocated-safari");
    mkdirSync(join(safariReal, "Sub"), { recursive: true });
    safari = join(home, "Library", "Safari");
    symlinkSync(safariReal, safari, "dir");
    writeFileSync(join(safariReal, "History.db"), "secret");
  });

  afterEach(() => {
    clearProtectedStorageMemory();
    rmSync(root, { recursive: true, force: true });
  });

  const HOLDER_LAUNCHD = "the program that keeps Toolroll running (/opt/node)";
  const HOLDER_TERM = "the terminal app Toolroll was started from (Terminal)";

  test("unreadable root (EMFILE/EPERM) with sandbox enforced denies the whole root and its realpath instead of refusing", async () => {
    const dbFile = join(root, "state", "orders.db");
    mkdirSync(join(root, "state"), { recursive: true });
    const store = openStore(dbFile);
    try {
      const seenSafari: string[] = [];
      const list = (path: string) => {
        if (path === safariReal || path.startsWith(`${safariReal}/`)) {
          seenSafari.push(path);
          throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
        }
        return readdirSync(path, { withFileTypes: true });
      };
      const look: StorageLook = async request => {
        const roots: import("./protected-storage.js").ProtectedRootWalk[] = [];
        const here = protectedStorageHere(request.home, request.env, request.platform, () => {}, list, () => {}, {
          skipRoots: new Set(request.skipRoots ?? []),
          onRoot: entry => roots.push(entry),
        });
        return { kind: "done", storage: { names: here.names, denies: here.denies }, unfinished: here.unfinished, roots };
      };
      let clockMs = Date.parse("2026-12-10T10:00:00Z");
      const storage = await prepareProtectedStorage(home, {}, "darwin", look, HOLDER_LAUNCHD, {
        sandboxEnforced: true,
        now: () => new Date(clockMs),
        databaseFile: dbFile,
        store,
      });
      // Both the listed root name and its symlink realpath are denied.
      expect(storage.denies).toContain(safari);
      expect(storage.denies).toContain(safariReal);
      // Healthy roots are still walked: Chrome's outward link is denied.
      expect(storage.denies).toContain(chromeOutward);
      expect(seenSafari.length).toBe(1);

      // Persisted state records the walk result for doctor.
      const saved = readProtectedStorageState(dbFile);
      expect(saved).not.toBeNull();
      expect(saved?.holder).toBe(HOLDER_LAUNCHD);
      expect(saved?.denyingWholeRoots).toBe(true);
      expect(saved?.wholeRootApps).toContain("Safari");
      expect(saved?.roots.find(one => one.root === safariReal)).toMatchObject({
        app: "Safari",
        status: "unfinished",
        wholeRootDenied: true,
      });

      // Next dispatch tick within TTL skips the remembered root (no per-tick retry) and stays idempotent.
      clockMs += 60_000;
      const second = await prepareProtectedStorage(home, {}, "darwin", look, HOLDER_LAUNCHD, {
        sandboxEnforced: true,
        now: () => new Date(clockMs),
        databaseFile: dbFile,
        store,
      });
      expect(seenSafari.length).toBe(1);
      expect(second.denies).toContain(safari);
      expect(second.denies).toContain(safariReal);
      expect(second.denies).toContain(chromeOutward);
    } finally {
      store.close();
    }
  });

  test("EPERM on a TCC-protected root with sandbox enforced records whole-root deny and notifies once", async () => {
    const dbFile = join(root, "state-eperm", "orders.db");
    mkdirSync(join(root, "state-eperm"), { recursive: true });
    const store = openStore(dbFile);
    try {
      const list = (path: string) => {
        if (path === safariReal) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
        return readdirSync(path, { withFileTypes: true });
      };
      const look: StorageLook = async request => {
        const roots: import("./protected-storage.js").ProtectedRootWalk[] = [];
        const here = protectedStorageHere(request.home, request.env, request.platform, () => {}, list, () => {}, {
          skipRoots: new Set(request.skipRoots ?? []),
          onRoot: entry => roots.push(entry),
        });
        return { kind: "done", storage: { names: here.names, denies: here.denies }, unfinished: here.unfinished, roots };
      };
      const t0 = Date.parse("2026-12-10T10:00:00Z");
      const storage = await prepareProtectedStorage(home, {}, "darwin", look, HOLDER_LAUNCHD, {
        sandboxEnforced: true,
        now: () => new Date(t0),
        databaseFile: dbFile,
        store,
      });
      expect(storage.denies).toContain(safari);
      expect(storage.denies).toContain(safariReal);
      expect(storage.denies).toContain(chromeOutward);

      // Repeat with same holder: notification stays idempotent (exactly once).
      await prepareProtectedStorage(home, {}, "darwin", look, HOLDER_LAUNCHD, {
        sandboxEnforced: true,
        now: () => new Date(t0 + 30_000),
        databaseFile: dbFile,
        store,
      });
      const notices = store.handle.prepare("SELECT kind, push_class, subject, body FROM notification WHERE kind = 'protected-storage'").all() as { kind: string; push_class: string; subject: string; body: string }[];
      expect(notices).toHaveLength(1);
      expect(notices[0]!.push_class).toBe("attention");
      expect(notices[0]!.body).toContain(HOLDER_LAUNCHD);
      expect(notices[0]!.body).toContain("Full Disk Access");
      expect(notices[0]!.body).not.toMatch(/macOS is asking/i);

      const saved = readProtectedStorageState(dbFile);
      expect(saved?.denyingWholeRoots).toBe(true);
      expect(saved?.roots.find(one => one.root === safariReal)).toMatchObject({
        app: "Safari",
        status: "unreadable",
        wholeRootDenied: true,
      });
    } finally {
      store.close();
    }
  });

  test("timeout denies whole root, avoids per-tick retry within TTL keyed to holder, and re-checks after TTL or holder change", async () => {
    let clockMs = Date.parse("2026-12-10T10:00:00Z");
    const safariWalks: string[] = [];
    const look: StorageLook = async request => {
      const skipped = new Set(request.skipRoots ?? []);
      if (!skipped.has(safariReal) && !skipped.has(safari)) {
        safariWalks.push("walked");
        return { kind: "timed-out", at: safariReal };
      }
      const roots: import("./protected-storage.js").ProtectedRootWalk[] = [];
      const here = protectedStorageHere(request.home, request.env, request.platform, () => {}, undefined, () => {}, {
        skipRoots: skipped,
        onRoot: entry => roots.push(entry),
      });
      return { kind: "done", storage: { names: here.names, denies: here.denies }, unfinished: here.unfinished, roots };
    };

    // Tick 1: Safari hangs -> denied whole (name + realpath), remembered for 10 min.
    const first = await prepareProtectedStorage(home, {}, "darwin", look, HOLDER_LAUNCHD, {
      sandboxEnforced: true,
      now: () => new Date(clockMs),
    });
    expect(safariWalks).toHaveLength(1);
    expect(first.denies).toContain(safari);
    expect(first.denies).toContain(safariReal);

    // Tick 2 (1 min later, same holder): Safari is skipped, NOT retried; healthy Chrome outward link IS still denied.
    clockMs += 60_000;
    const second = await prepareProtectedStorage(home, {}, "darwin", look, HOLDER_LAUNCHD, {
      sandboxEnforced: true,
      now: () => new Date(clockMs),
    });
    expect(safariWalks).toHaveLength(1);
    expect(second.denies).toContain(safari);
    expect(second.denies).toContain(safariReal);
    expect(second.denies).toContain(chromeOutward);

    // Different holder within the same 10 min window: cache is keyed to holder, so Safari IS re-checked.
    const otherHolder = await prepareProtectedStorage(home, {}, "darwin", look, HOLDER_TERM, {
      sandboxEnforced: true,
      now: () => new Date(clockMs),
    });
    expect(safariWalks).toHaveLength(2);
    expect(otherHolder.denies).toContain(safari);
    expect(otherHolder.denies).toContain(safariReal);

    // After TTL (10 min + 1 ms) for original holder: Safari IS re-checked.
    clockMs += STORAGE_UNWALKED_TTL_MS;
    await prepareProtectedStorage(home, {}, "darwin", look, HOLDER_LAUNCHD, {
      sandboxEnforced: true,
      now: () => new Date(clockMs),
    });
    expect(safariWalks).toHaveLength(3);
  });

  test("whole-walk timeout (at: null) or child failure denies all roots and does not re-spawn on every tick within TTL", async () => {
    let clockMs = Date.parse("2026-12-10T10:00:00Z");
    let spawns = 0;
    const look: StorageLook = async () => {
      spawns++;
      return { kind: "timed-out", at: null };
    };
    const first = await prepareProtectedStorage(home, {}, "darwin", look, HOLDER_LAUNCHD, {
      sandboxEnforced: true,
      now: () => new Date(clockMs),
    });
    expect(spawns).toBe(1);
    expect(first.denies).toContain(safari);
    expect(first.denies).toContain(safariReal);
    expect(first.denies).toContain(chrome);

    // Within TTL: no spawn at all.
    clockMs += 2 * 60_000;
    const second = await prepareProtectedStorage(home, {}, "darwin", look, HOLDER_LAUNCHD, {
      sandboxEnforced: true,
      now: () => new Date(clockMs),
    });
    expect(spawns).toBe(1);
    expect(second.denies).toContain(safari);
    expect(second.denies).toContain(safariReal);

    // Past TTL: re-checks once.
    clockMs += STORAGE_UNWALKED_TTL_MS;
    await prepareProtectedStorage(home, {}, "darwin", look, HOLDER_LAUNCHD, {
      sandboxEnforced: true,
      now: () => new Date(clockMs),
    });
    expect(spawns).toBe(2);
  });

  test("sandbox unavailable refuses fail-closed on timeout, failure, or unfinished walk", async () => {
    await expect(
      prepareProtectedStorage(home, {}, "darwin", async () => ({ kind: "timed-out", at: safariReal }), HOLDER_LAUNCHD, { sandboxEnforced: false }),
    ).rejects.toBeInstanceOf(ProtectedStorageRefusal);
    await expect(
      prepareProtectedStorage(home, {}, "darwin", async () => ({ kind: "failed", detail: "boom" }), HOLDER_LAUNCHD, { sandboxEnforced: false }),
    ).rejects.toBeInstanceOf(ProtectedStorageRefusal);
    const failingList = (path: string) => {
      if (path === safariReal) throw Object.assign(new Error("io error"), { code: "EIO" });
      return readdirSync(path, { withFileTypes: true });
    };
    const look: StorageLook = async request => {
      const here = protectedStorageHere(request.home, request.env, request.platform, () => {}, failingList);
      return { kind: "done", storage: { names: here.names, denies: here.denies }, unfinished: here.unfinished };
    };
    await expect(
      prepareProtectedStorage(home, {}, "darwin", look, HOLDER_LAUNCHD, { sandboxEnforced: false }),
    ).rejects.toBeInstanceOf(ProtectedStorageRefusal);
  });

  test("whole-root notice words name the holder and Full Disk Access without claiming macOS is asking", () => {
    const words = storageWholeRootWords(["Safari"], HOLDER_LAUNCHD);
    expect(words).toContain("Safari");
    expect(words).toContain(HOLDER_LAUNCHD);
    expect(words).toContain("Full Disk Access");
    expect(words).not.toMatch(/macOS is asking/i);
  });

  test("recovery after TTL resolves the open whole-root notice and real child script honors skipRoots", async () => {
    const dbFile = join(root, "state-recover", "orders.db");
    mkdirSync(join(root, "state-recover"), { recursive: true });
    const store = openStore(dbFile);
    try {
      let clockMs = Date.parse("2026-12-10T10:00:00Z");
      let broken = true;
      const look: StorageLook = async request => {
        const list = (path: string) => {
          if (broken && path === safariReal) throw Object.assign(new Error("busy"), { code: "EMFILE" });
          return readdirSync(path, { withFileTypes: true });
        };
        const roots: ProtectedRootWalk[] = [];
        const here = protectedStorageHere(request.home, request.env, request.platform, () => {}, list, () => {}, {
          skipRoots: new Set(request.skipRoots ?? []),
          onRoot: entry => roots.push(entry),
        });
        return { kind: "done", storage: { names: here.names, denies: here.denies }, unfinished: here.unfinished, roots };
      };
      await prepareProtectedStorage(home, {}, "darwin", look, HOLDER_LAUNCHD, {
        sandboxEnforced: true,
        now: () => new Date(clockMs),
        databaseFile: dbFile,
        store,
      });
      const before = store.handle.prepare("SELECT resolved_at FROM notification WHERE kind = 'protected-storage'").get() as { resolved_at: string | null };
      expect(before.resolved_at).toBeNull();

      broken = false;
      clockMs += STORAGE_UNWALKED_TTL_MS + 1;
      await prepareProtectedStorage(home, {}, "darwin", look, HOLDER_LAUNCHD, {
        sandboxEnforced: true,
        now: () => new Date(clockMs),
        databaseFile: dbFile,
        store,
      });
      const after = store.handle.prepare("SELECT resolved_at FROM notification WHERE kind = 'protected-storage'").get() as { resolved_at: string | null };
      expect(after.resolved_at).not.toBeNull();
      const saved: ProtectedStorageState | null = readProtectedStorageState(dbFile);
      expect(protectedStorageStateFile(dbFile)).toMatch(/protected-storage-state\.json$/);
      expect(saved?.denyingWholeRoots).toBe(false);
      const safariRow: ProtectedRootState | undefined = saved?.roots.find(one => one.root === safariReal);
      expect(safariRow?.status).toBe("walked");
      expect(safariRow?.wholeRootDenied).toBe(false);
    } finally {
      store.close();
    }

    // Real child process skips requested roots while still denying them whole and walking healthy roots.
    const safariOutward = join(root, "safari-outward");
    mkdirSync(safariOutward, { recursive: true });
    symlinkSync(safariOutward, join(safariReal, "Outside"), "dir");
    const ran = await spawnLook(
      process.execPath,
      [storageLookScript(), JSON.stringify({ home: realpathSync(home), env: {}, platform: "darwin", skipRoots: [safariReal] })],
      10_000,
    );
    const parsed = readLook(ran);
    expect(parsed.kind).toBe("done");
    if (parsed.kind === "done") {
      expect(parsed.storage.denies).toContain(safari);
      expect(parsed.storage.denies).toContain(safariReal);
      expect(parsed.storage.denies).toContain(chromeOutward);
      // Because safariReal was skipped, its internal outward symlink was not walked.
      expect(parsed.storage.denies).not.toContain(safariOutward);
    }
  });
});
