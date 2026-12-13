import { fakePid } from "../test/fake-pid.js";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { clearProtectedStorageMemory, spawnLook, prepareProtectedStorage, protectedStorageHere, type ProtectedRootWalk, type StorageLook } from "./protected-storage.js";

const fake = vi.hoisted(() => ({
  calls: [] as [string, string][],
  links: new Map<string, string>(),
  profiles: "",
  spawn: vi.fn(),
}));
vi.mock("node:child_process", () => ({ spawn: fake.spawn }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const record = (op: string, path: string) => fake.calls.push([op, path]);
  return {
    ...fs,
    existsSync(path: string) { record("exists", path); return false; },
    realpathSync(path: string) { record("realpath", path); return fake.links.get(path) ?? path; },
    lstatSync(path: string) { record("lstat", path); return { isSymbolicLink: () => fake.links.has(path) }; },
    statSync(path: string) { record("stat", path); return {}; },
    readlinkSync(path: string) {
      record("readlink", path);
      const target = fake.links.get(path);
      if (target === undefined) throw Object.assign(new Error("not a link"), { code: "EINVAL" });
      return target;
    },
    readdirSync(path: string) {
      record("list", path);
      return [...fake.links.keys()].filter(link => link.startsWith(path + "/") && !link.slice(path.length + 1).includes("/"))
        .map(link => ({ name: link.slice(path.length + 1), isSymbolicLink: () => true }));
    },
    openSync(path: string) { record("open", path); return 42; },
    fstatSync: () => ({ isFile: () => true, size: Buffer.byteLength(fake.profiles) }),
    readSync: (_fd: number, buffer: Buffer) => buffer.write(fake.profiles),
    closeSync: vi.fn(),
  };
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fake.links.clear();
  fake.calls.length = 0;
  fake.profiles = "";
  fake.spawn.mockReset();
  clearProtectedStorageMemory();
});

const home = "/tmp/fixture/home";
const chrome = join(home, "Library/Application Support/Google/Chrome");
const roots = [
  "Library/Containers", "Library/Group Containers", "Library/Mail", "Library/Messages", "Library/Safari",
  "Library/Cookies", "Library/HTTPStorages", "Library/WebKit", "Library/Calendars", "Library/Application Support/AddressBook",
  "Library/Contacts", "Library/AddressBook", "Library/Reminders", "Library/Mobile Documents", "Library/CloudStorage", "Pictures/Photos Library.photoslibrary", "Desktop", "Documents", "Downloads",
].map(path => join(home, path)).concat("/Volumes", "/Network", "/net");
const look: StorageLook = async request => {
  const walked: ProtectedRootWalk[] = [];
  const here = protectedStorageHere(request.home, request.env, request.platform, undefined, undefined, undefined,
    { onRoot: entry => walked.push(entry), skipRoots: new Set(request.skipRoots) });
  return { kind: "done", storage: here, unfinished: here.unfinished, roots: walked };
};

function privateCalls() {
  return fake.calls.filter(([op, path]) => roots.some(root =>
    path.toLowerCase().startsWith(root.toLowerCase() + "/") || (op !== "readlink" && path.toLowerCase() === root.toLowerCase())));
}

test("macOS denies private roots without listing, probing or opening them, including profile and vault overrides", async () => {
  const profiles = roots.map(root => join(root, "relocated/profile"));
  fake.profiles = profiles.map(path => "Path=" + path).join("\n");
  const slack = join(home, "Library/Containers/com.tinyspeck.slackmacgap");
  const group = join(home, "Library/Group Containers/UBF8T346G9.com.microsoft.teams");
  const env = { OP_CONFIG_DIR: join(home, "dOcUmEnTs/vault"), BITWARDENCLI_APPDATA_DIR: "/Volumes/Portable/bw" };
  fake.links.set(join(chrome, "Default"), "/tmp/safe-profile");
  fake.links.set(join(chrome, "Profile 1"), join(home, "Library/Mail/moved"));
  const notice = vi.fn();
  const storage = await prepareProtectedStorage(home, env, "darwin", look, "test", { sandboxEnforced: true, onWholeRootDeny: notice });
  expect(notice).not.toHaveBeenCalled();
  expect(privateCalls().slice(0, 3)).toEqual([]);
  expect(fake.calls).toContainEqual(["list", chrome]);
  for (const deny of [...profiles, slack, group, ...Object.values(env), chrome, "/tmp/safe-profile", join(home, "Library/Mail/moved")]) {
    expect(storage.denies).toContain(deny);
  }
  await expect(prepareProtectedStorage(home, env, "darwin", look, "test")).rejects.toMatchObject({ why: "unfinished" });
  expect(privateCalls()).toEqual([]);
});

test("macOS stops at a redirect into private data before probing the profile index or walking its target", () => {
  const moved = join(home, "Library/Group Containers/moved");
  fake.links.set(join(home, "Library/Application Support/Firefox"), moved);
  fake.links.set(join(home, "Library/Application Support/Google"), join(home, "Desktop/Google"));
  const storage = protectedStorageHere(home, {}, "darwin");
  expect(privateCalls().slice(0, 3)).toEqual([]);
  expect(storage.denies).toEqual(expect.arrayContaining([chrome, join(home, "Desktop/Google/Chrome"), moved]));
});

test("parent failure and remembered timeout paths keep whole denies without probing protected folders", async () => {
  const timeout: StorageLook = async () => ({ kind: "timed-out", at: null });
  const safari = join(home, "Library/Safari");
  fake.links.set(safari, "/tmp/relocated-safari");
  for (let pass = 0; pass < 2; pass++) {
    const result = await prepareProtectedStorage(home, {}, "darwin", timeout, "test", { sandboxEnforced: true });
    expect(result.denies).toEqual(expect.arrayContaining([safari, "/tmp/relocated-safari"]));
  }
  expect(privateCalls().slice(0, 3)).toEqual([]);
});

test.each(["deadline", "overflow"])("storage child is reaped with its group on %s", async reason => {
  vi.useFakeTimers();
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  const stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn(), destroy: vi.fn() });
  const child = Object.assign(new EventEmitter(), { pid: fakePid(1), stdout, kill: vi.fn(), unref: vi.fn() });
  fake.spawn.mockReturnValue(child);
  const result = spawnLook("stub", [], 50);
  if (reason === "deadline") vi.advanceTimersByTime(50);
  else stdout.emit("data", "a".repeat(8 * 1024 * 1024 + 1));
  expect(fake.spawn.mock.calls[0]?.[2]).toMatchObject({ detached: process.platform !== "win32" });
  if (process.platform === "win32") expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  else expect(kill).toHaveBeenCalledWith(-child.pid, "SIGKILL");
  expect(child.unref).not.toHaveBeenCalled();
  let settled = false;
  void result.then(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(2_001);
  expect(settled).toBe(false);
  child.emit("exit", null, "SIGKILL");
  // A descendant holding stdout must not keep the parent waiting for "close".
  expect(stdout.destroy).toHaveBeenCalled();
  await expect(result).resolves.toMatchObject({ outcome: reason === "deadline" ? "timed-out" : "failed" });
  expect(vi.getTimerCount()).toBe(0);
});

test("building the launch fence cannot reopen or probe a denied container via a narrower grant", async () => {
  const { agentFence, srtTermsOf, codexFenceConfig, NO_GRANTS } = await import("./agent-fence.js");
  const root = join(home, "Library/Containers/com.tinyspeck.slackmacgap");
  const child = join(root, "Data/secret");
  const storage = [root];
  const grants = { ...NO_GRANTS, protectedStorage: storage, storageHome: home, readable: [child], readOnly: [child], writes: { subpaths: [child], prefixes: [] } };
  const boundary = { protectedShell: storage, shell: [], fileTools: [], readOnly: [], lookup: [] };
  const fence = agentFence({ databaseFile: null, worktree: null, home, boundary, protectedStorage: storage });
  const terms = srtTermsOf(fence, grants);
  expect(terms.readConfig.denyOnly).toContain(root);
  expect(terms.writeConfig.denyWithinAllow).toContain(root);
  expect(terms.readConfig.allowWithinDeny).not.toContain(child);
  expect(terms.writeConfig.allowOnly).not.toContain(child);
  const permissions = codexFenceConfig(fence, false, grants)["permissions.standing-orders.filesystem"];
  expect(permissions).toMatchObject({ [root]: "deny" });
  expect(Object.keys(permissions as object)).not.toContain(child);
  expect(privateCalls().filter(([op]) => process.platform === "darwin" || op === "list").slice(0, 3)).toEqual([]);
});

test("a home on a mounted volume stays opaque, while non-macOS profile walks still find outward links", async () => {
  const mounted = "/Volumes/External/home";
  const storage = await prepareProtectedStorage(mounted, {}, "darwin", look, "test", { sandboxEnforced: true });
  expect(storage.denies).toContain(join(mounted, "Library/Application Support/Firefox"));
  expect(privateCalls()).toEqual([]);
  const root = join(home, ".config/google-chrome");
  fake.links.set(join(root, "Default"), "/tmp/relocated-profile");
  const linux = protectedStorageHere(home, {}, "linux");
  expect(linux.denies).toContain("/tmp/relocated-profile");
  expect(linux.unfinished).toEqual([]);
});

test("a successful check drains output before settling and removes the shutdown listener", async () => {
  vi.useFakeTimers();
  const stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  const child = Object.assign(new EventEmitter(), { stdout });
  fake.spawn.mockReturnValue(child);
  const before = process.listenerCount("exit");
  const result = spawnLook("stub", [], 50);
  child.emit("exit", 0, null);
  stdout.emit("data", "done\t{}");
  child.emit("close", 0, null);
  await expect(result).resolves.toEqual({ outcome: "done", stdout: "done\t{}", detail: "" });
  expect(process.listenerCount("exit")).toBe(before);
  expect(vi.getTimerCount()).toBe(0);
});
