import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearProtectedStorageMemory,
  deepCheckAppFolders,
  appFolderCheck,
  recordAppFolderCheck,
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
import { toolServerFor } from "./project-tools.js";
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

  test("only an explicit deep check walks private roots and its targets survive restart, fallback and incomplete rechecks", async () => {
    const container = join(home, "Library/Containers/com.tinyspeck.slackmacgap/Data");
    const deep = join(container, "a/b/c/d/e");
    const target = join(root, "moved");
    const alias = join(root, "alias");
    mkdirSync(deep, { recursive: true });
    mkdirSync(target);
    symlinkSync(target, alias);
    symlinkSync(alias, join(deep, "Stash"));
    symlinkSync(join(home, "Desktop"), join(container, "Desktop"));
    const file = join(root, "orders.db");
    let store = openStore(file);
    const launch = (look?: StorageLook) => prepareProtectedStorage(home, {}, "darwin", look, "test", { sandboxEnforced: true, store });
    try {
      expect((await launch()).denies).not.toContain(target);
      expect(appFolderCheck(store)).toBeNull();
      const first = await deepCheckAppFolders(home, {});
      expect(first.status).toBe("complete");
      expect(first.targets).toEqual(expect.arrayContaining([target, alias]));
      expect(first.targets).not.toContain(join(home, "Desktop"));
      recordAppFolderCheck(store, first, "alex", new Date());
      store.close();
      store = openStore(file);
      expect(appFolderCheck(store)?.added).toContain(target);
      rmSync(join(deep, "Stash"));
      for (let pass = 0; pass < 2; pass++) {
        const storage = await launch(async () => ({ kind: "timed-out", at: null }));
        expect(storage.denies).toEqual(expect.arrayContaining([target, alias, join(home, "Library/Containers")]));
      }
      const failed = await deepCheckAppFolders(home, {}, async () => ({ kind: "failed", detail: "no answer" }));
      recordAppFolderCheck(store, failed, "alex", new Date());
      expect((await launch()).denies).toContain(target);
      const partial = await deepCheckAppFolders(home, {}, async request => {
        const roots: ProtectedRootWalk[] = [];
        const here = protectedStorageHere(home, {}, "darwin", undefined, path => {
          if (path === deep) throw Object.assign(new Error("blocked"), { code: "EPERM" });
          return readdirSync(path, { withFileTypes: true });
        }, undefined, { deep: request.deep === true, onRoot: entry => roots.push(entry) });
        return { kind: "done", storage: here, unfinished: here.unfinished, roots };
      });
      expect(partial.status).toBe("partial");
      recordAppFolderCheck(store, partial, "alex", new Date());
      expect((await launch()).denies).toContain(target);
      const second = await deepCheckAppFolders(home, {});
      recordAppFolderCheck(store, second, "alex", new Date());
      expect((await launch()).denies).not.toContain(target);
      expect(appFolderCheck(store)?.added).toEqual([]);
      store.handle.prepare("UPDATE installation_fact SET value = '{}' WHERE key = 'app-folder-check'").run();
      await expect(launch()).rejects.toMatchObject({ code: "protected-storage" });
      expect(() => recordAppFolderCheck(store, partial, "alex", new Date())).toThrow();
      recordAppFolderCheck(store, first, "alex", new Date());
      expect((await launch()).denies).toContain(target);
    } finally { store.close(); }
  });

  test("a tool server protects the database and leaves saved app blocks unchanged without a notification queue", async () => {
    const store = openStore(join(root, "orders.db"));
    const target = join(root, "app-session");
    try {
      recordAppFolderCheck(store, { status: "complete", targets: [target] }, "alex", new Date());
      const server = await toolServerFor({
        databaseFile: () => store.databaseFile(), installationFact: key => store.installationFact(key),
        listWorktrees: () => [], unfencedAgentsAllowed: () => false,
      }, root, { home, available: () => true });
      if (!("fence" in server) || !server.fence) throw new Error("missing tool fence");
      expect(server.fence.fenceGrants.guard?.databaseFile).toBe(store.databaseFile());
      expect(server.fence.fenceGrants.protectedStorage).toEqual([]);
      expect(appFolderCheck(store)?.targets).toEqual([target]);
    } finally { store.close(); }
  });

  test("a relocated app folder cannot disguise a link as a macOS container mirror", async () => {
    const app = join(home, "Library/Containers/com.tinyspeck.slackmacgap");
    const relocated = join(root, "relocated");
    mkdirSync(join(home, "Library/Containers"), { recursive: true });
    mkdirSync(join(relocated, "Data"), { recursive: true });
    symlinkSync(relocated, app);
    symlinkSync(join(home, "Downloads"), join(relocated, "Data/Downloads"));
    const checked = await deepCheckAppFolders(home, {});
    expect(checked.targets).toEqual(expect.arrayContaining([relocated, join(home, "Downloads")]));
  });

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

  test("sandbox unavailable refuses fail-closed on timeout, failure, unfinished, unreadable (EPERM/EACCES), or bounded walks", async () => {
    await expect(
      prepareProtectedStorage(home, {}, "darwin", async () => ({ kind: "timed-out", at: safariReal }), HOLDER_LAUNCHD, { sandboxEnforced: false }),
    ).rejects.toBeInstanceOf(ProtectedStorageRefusal);
    await expect(
      prepareProtectedStorage(home, {}, "darwin", async () => ({ kind: "failed", detail: "boom" }), HOLDER_LAUNCHD, { sandboxEnforced: false }),
    ).rejects.toBeInstanceOf(ProtectedStorageRefusal);

    // Unexpected I/O error (EIO) refuses.
    const failingList = (path: string) => {
      if (path === safariReal) throw Object.assign(new Error("io error"), { code: "EIO" });
      return readdirSync(path, { withFileTypes: true });
    };
    const makeLook = (list: (path: string) => import("node:fs").Dirent[]): StorageLook => async request => {
      const roots: ProtectedRootWalk[] = [];
      const here = protectedStorageHere(request.home, request.env, request.platform, () => {}, list, () => {}, {
        onRoot: entry => roots.push(entry),
      });
      return { kind: "done", storage: { names: here.names, denies: here.denies }, unfinished: here.unfinished, roots };
    };
    await expect(
      prepareProtectedStorage(home, {}, "darwin", makeLook(failingList), HOLDER_LAUNCHD, { sandboxEnforced: false }),
    ).rejects.toBeInstanceOf(ProtectedStorageRefusal);

    // Unreadable root (EPERM and EACCES, at root or nested subfolder, or via roots[] status alone) refuses when unenforced.
    for (const code of ["EPERM", "EACCES"] as const) {
      const rootErrList = (path: string) => {
        if (path === safariReal) throw Object.assign(new Error("denied"), { code });
        return readdirSync(path, { withFileTypes: true });
      };
      await expect(
        prepareProtectedStorage(home, {}, "darwin", makeLook(rootErrList), HOLDER_LAUNCHD, { sandboxEnforced: false }),
      ).rejects.toMatchObject({ code: "protected-storage", why: "unfinished", apps: ["Safari"] });

      const subErrList = (path: string) => {
        if (path === join(safariReal, "Sub")) throw Object.assign(new Error("denied"), { code });
        return readdirSync(path, { withFileTypes: true });
      };
      await expect(
        prepareProtectedStorage(home, {}, "darwin", makeLook(subErrList), HOLDER_LAUNCHD, { sandboxEnforced: false }),
      ).rejects.toMatchObject({ code: "protected-storage", why: "unfinished", apps: ["Safari"] });

      // Even if a look result reports unreadable in roots[] with unfinished: [], unenforced must refuse.
      const unreadableRootsOnly: StorageLook = async () => ({
        kind: "done",
        storage: { names: [safari], denies: [safari, safariReal] },
        unfinished: [],
        roots: [{ name: safari, root: safariReal, status: "unreadable", detail: code, denies: [safari, safariReal] }],
      });
      await expect(
        prepareProtectedStorage(home, {}, "darwin", unreadableRootsOnly, HOLDER_LAUNCHD, { sandboxEnforced: false }),
      ).rejects.toMatchObject({ code: "protected-storage", why: "unfinished", apps: ["Safari"] });
    }

    // Real filesystem EACCES on lstatSync (unsearchable parent folder) and on non-darwin readdirSync refuses when unenforced.
    if (process.getuid?.() !== 0) {
      const linuxHome = join(root, "linux-home");
      const cfg = join(linuxHome, ".config");
      const slackDir = join(cfg, "Slack");
      mkdirSync(slackDir, { recursive: true });
      chmodSync(cfg, 0o000);
      try {
        const walked: ProtectedRootWalk[] = [];
        const here = protectedStorageHere(linuxHome, {}, "linux", () => {}, undefined, () => {}, {
          onRoot: entry => walked.push(entry),
        });
        expect(here.unfinished).toContain(join(linuxHome, ".config", "Slack"));
        expect(walked.find(one => one.name === join(linuxHome, ".config", "Slack"))).toMatchObject({ status: "unreadable", detail: "EACCES" });
        await expect(
          prepareProtectedStorage(linuxHome, {}, "linux", undefined, HOLDER_LAUNCHD, { sandboxEnforced: false }),
        ).rejects.toMatchObject({ code: "protected-storage", why: "unfinished", apps: expect.arrayContaining(["Slack"]) });
      } finally {
        chmodSync(cfg, 0o755);
      }

      chmodSync(slackDir, 0o000);
      try {
        await expect(
          prepareProtectedStorage(linuxHome, {}, "linux", undefined, HOLDER_LAUNCHD, { sandboxEnforced: false }),
        ).rejects.toMatchObject({ code: "protected-storage", why: "unfinished", apps: ["Slack"] });
      } finally {
        chmodSync(slackDir, 0o755);
      }
    }
  });

  test("entry-limit and depth-limit stops count as incomplete: refuse when unenforced, whole-root deny and report 'bounded' when enforced", async () => {
    const fakeDirent = (name: string, dir: boolean) => ({
      name,
      isSymbolicLink: () => false,
      isDirectory: () => dir,
    }) as import("node:fs").Dirent;

    // 1. Entry limit (> 5,000 entries in one root).
    const hugeList = (path: string) => {
      if (path === safariReal) return Array.from({ length: 5_001 }, (_, i) => fakeDirent(`f-${i}`, false));
      return readdirSync(path, { withFileTypes: true });
    };
    const hugeLook: StorageLook = async request => {
      const roots: ProtectedRootWalk[] = [];
      const here = protectedStorageHere(request.home, request.env, request.platform, () => {}, hugeList, () => {}, {
        onRoot: entry => roots.push(entry),
      });
      return { kind: "done", storage: { names: here.names, denies: here.denies }, unfinished: here.unfinished, roots };
    };
    const entryWalked: ProtectedRootWalk[] = [];
    const entryHere = protectedStorageHere(home, {}, "darwin", () => {}, hugeList, () => {}, {
      onRoot: entry => entryWalked.push(entry),
    });
    expect(entryHere.unfinished).toContain(safariReal);
    expect(entryWalked.find(one => one.root === safariReal)).toMatchObject({ status: "bounded", detail: "entry limit: 5,000" });

    // Unenforced -> refuses.
    await expect(
      prepareProtectedStorage(home, {}, "darwin", hugeLook, HOLDER_LAUNCHD, { sandboxEnforced: false }),
    ).rejects.toMatchObject({ code: "protected-storage", why: "unfinished", apps: ["Safari"] });

    // Enforced -> whole-root denied and diagnostics say "bounded", not "walked".
    const dbEntry = join(root, "state-bounded-entry", "orders.db");
    mkdirSync(join(root, "state-bounded-entry"), { recursive: true });
    const enforcedEntry = await prepareProtectedStorage(home, {}, "darwin", hugeLook, HOLDER_LAUNCHD, {
      sandboxEnforced: true,
      databaseFile: dbEntry,
      now: () => new Date("2026-12-10T10:00:00Z"),
    });
    expect(enforcedEntry.denies).toContain(safari);
    expect(enforcedEntry.denies).toContain(safariReal);
    expect(enforcedEntry.denies).toContain(chromeOutward);
    const savedEntry = readProtectedStorageState(dbEntry);
    expect(savedEntry?.denyingWholeRoots).toBe(true);
    expect(savedEntry?.wholeRootApps).toContain("Safari");
    expect(savedEntry?.roots.find(one => one.root === safariReal)).toMatchObject({
      app: "Safari",
      status: "bounded",
      wholeRootDenied: true,
      detail: "entry limit: 5,000",
    });

    // 2. Depth limit (directory at depth 4 inside Safari root).
    mkdirSync(join(safariReal, "d1", "d2", "d3", "d4"), { recursive: true });
    const depthLook: StorageLook = async request => {
      const roots: ProtectedRootWalk[] = [];
      const here = protectedStorageHere(request.home, request.env, request.platform, () => {}, undefined, () => {}, {
        onRoot: entry => roots.push(entry),
      });
      return { kind: "done", storage: { names: here.names, denies: here.denies }, unfinished: here.unfinished, roots };
    };
    const depthWalked: ProtectedRootWalk[] = [];
    const depthHere = protectedStorageHere(home, {}, "darwin", () => {}, undefined, () => {}, {
      onRoot: entry => depthWalked.push(entry),
    });
    expect(depthHere.unfinished).toContain(safariReal);
    expect(depthWalked.find(one => one.root === safariReal)).toMatchObject({ status: "bounded", detail: "depth limit: 4" });

    // Unenforced -> refuses.
    await expect(
      prepareProtectedStorage(home, {}, "darwin", depthLook, HOLDER_LAUNCHD, { sandboxEnforced: false }),
    ).rejects.toMatchObject({ code: "protected-storage", why: "unfinished", apps: ["Safari"] });

    // Enforced -> whole-root denied and diagnostics say "bounded", not "walked".
    const dbDepth = join(root, "state-bounded-depth", "orders.db");
    mkdirSync(join(root, "state-bounded-depth"), { recursive: true });
    const enforcedDepth = await prepareProtectedStorage(home, {}, "darwin", depthLook, HOLDER_LAUNCHD, {
      sandboxEnforced: true,
      databaseFile: dbDepth,
      now: () => new Date("2026-12-10T10:05:00Z"),
    });
    expect(enforcedDepth.denies).toContain(safari);
    expect(enforcedDepth.denies).toContain(safariReal);
    expect(enforcedDepth.denies).toContain(chromeOutward);
    const savedDepth = readProtectedStorageState(dbDepth);
    expect(savedDepth?.denyingWholeRoots).toBe(true);
    expect(savedDepth?.wholeRootApps).toContain("Safari");
    expect(savedDepth?.roots.find(one => one.root === safariReal)).toMatchObject({
      app: "Safari",
      status: "bounded",
      wholeRootDenied: true,
      detail: "depth limit: 4",
    });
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
