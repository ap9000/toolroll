/** The one OpenRouter key (openrouter-key.ts): read, write and forget under the configured home, 0600; the one precedence
 * rule (stored, then environment); folding the lead's old key file in (one file, equal, different — never overwritten,
 * Settings asks); a person's pick; and the lead's unknown-spend holds following the key it uses. */
import * as fs from "node:fs";
vi.mock("node:fs", async original => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, rmSync: vi.fn(actual.rmSync), existsSync: vi.fn(actual.existsSync) };
});
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanTempDirs, mkTempDir } from "./agent-thread/_test-kit.js";
import { acquireDeploymentLock } from "./deploy-lock.js";
import { keyFileFor, keysDir } from "./keys.js";
import { adoptLeadOpenRouterKey, forgetOpenRouterKey, forgetOpenRouterManagementKey, keepOpenRouterKey, openRouterCredentialKey, openRouterKeyConflict, openRouterManagementKeyFile, openRouterManagementKeyStatus, readOpenRouterKey, readOpenRouterManagementKey, saveOpenRouterKey, saveOpenRouterManagementKey } from "./openrouter-key.js";
import { createCliWorld } from "../test/cli-world.js";
import { openStore, type Store } from "./store.js";

const dirs: string[] = [];
afterEach(() => cleanTempDirs(dirs));

const BUILDER = "sk-or-v1-builder-0000000000000000000000";
const LEAD = "sk-or-v1-leadkey-1111111111111111111111";
const ENV = "sk-or-v1-environ-2222222222222222222222";

function world() {
  const home = mkTempDir(dirs, "or-home-"), configDir = mkTempDir(dirs, "or-config-");
  return { home, configDir, leadFile: join(configDir, "chat-key-openrouter-api") };
}
const writeLead = (file: string, key: string) => writeFileSync(file, `${key}\n`, { mode: 0o600 });
const mode = (file: string) => statSync(file).mode & 0o777;

/** A held lead turn (its cost unseen, not yet accepted) on a key's identity. */
function hold(store: Store, key: string): number {
  return Number(store.handle.prepare(`INSERT INTO chat_turn (approver, credential_key, provider, model, state, created_at, reserved_microusd, unknown_spend, failure_reason)
    VALUES ('alex', ?, 'openrouter-api', 'openai/gpt-6', 'failed', '2026-12-01T00:00:00.000Z', 500000, 1, 'unknown-spend')`).run(openRouterCredentialKey(key)).lastInsertRowid);
}
const heldOn = (store: Store, key: string) => store.latchedChatTurns(openRouterCredentialKey(key)).map(one => one.id);

describe("read, write, forget and the one precedence rule", () => {
  test("stored under the configured home at 0600; the stored key wins over the environment, which is the fallback", () => {
    const { home } = world();
    expect(readOpenRouterKey({ home, env: {} })).toBeNull();
    expect(readOpenRouterKey({ home, env: { OPENROUTER_API_KEY: ENV } })).toEqual({ key: ENV, source: "environment" });
    expect(saveOpenRouterKey("not a key", home)).toEqual({ ok: false, reason: "implausible" });
    expect(existsSync(keyFileFor("openrouter", home))).toBe(false);
    expect(saveOpenRouterKey(BUILDER, home)).toEqual({ ok: true });
    expect(mode(keyFileFor("openrouter", home))).toBe(0o600);
    expect(readOpenRouterKey({ home, env: { OPENROUTER_API_KEY: ENV } })).toEqual({ key: BUILDER, source: "stored" });
    // Another home holds nothing: the configured home is the one read.
    expect(readOpenRouterKey({ home: world().home, env: {} })).toBeNull();
    expect(forgetOpenRouterKey(home)).toEqual({ removed: true, warning: null });
    expect(forgetOpenRouterKey(home)).toEqual({ removed: false, warning: null });
    expect(readOpenRouterKey({ home, env: { OPENROUTER_API_KEY: ENV } })).toEqual({ key: ENV, source: "environment" });
  });

  test("a replaced key keeps 0600 even when the old file was looser; the identity is per key, never the key", () => {
    const { home } = world();
    mkdirSync(join(keyFileFor("openrouter", home), ".."), { recursive: true });
    writeFileSync(keyFileFor("openrouter", home), "old", { mode: 0o644 });
    saveOpenRouterKey(BUILDER, home);
    expect(mode(keyFileFor("openrouter", home))).toBe(0o600);
    expect(openRouterCredentialKey(BUILDER)).not.toBe(openRouterCredentialKey(LEAD));
    expect(openRouterCredentialKey(BUILDER)).not.toContain(BUILDER);
  });
});

describe("folding the lead's old key file in", () => {
  test("only the lead's file: it becomes the shared key (0600) and the old file goes", () => {
    const { home, configDir, leadFile } = world();
    writeLead(leadFile, LEAD);
    expect(adoptLeadOpenRouterKey(null, { configDir, home, env: {} })).toEqual({ conflict: false });
    expect(readOpenRouterKey({ home, env: {} })).toEqual({ key: LEAD, source: "stored" });
    expect(mode(keyFileFor("openrouter", home))).toBe(0o600);
    expect(existsSync(leadFile)).toBe(false);
    // Idempotent: nothing left to fold.
    expect(adoptLeadOpenRouterKey(null, { configDir, home, env: {} })).toEqual({ conflict: false });
  });

  test("both, the same key: one is kept", () => {
    const { home, configDir, leadFile } = world();
    saveOpenRouterKey(BUILDER, home); writeLead(leadFile, BUILDER);
    expect(adoptLeadOpenRouterKey(null, { configDir, home, env: {} })).toEqual({ conflict: false });
    expect(existsSync(leadFile)).toBe(false);
    expect(readOpenRouterKey({ home, env: {} })?.key).toBe(BUILDER);
  });

  test("both, different keys: nothing is overwritten or removed, the builders' key is used, and Settings is told", () => {
    const { home, configDir, leadFile } = world();
    saveOpenRouterKey(BUILDER, home); writeLead(leadFile, LEAD);
    for (let i = 0; i < 2; i += 1) {
      expect(adoptLeadOpenRouterKey(null, { configDir, home, env: {} })).toEqual({ conflict: true });
      expect(readFileSync(keyFileFor("openrouter", home), "utf8").trim()).toBe(BUILDER);
      expect(readFileSync(leadFile, "utf8").trim()).toBe(LEAD);
    }
    expect(readOpenRouterKey({ home, env: {} })?.key).toBe(BUILDER);
    expect(openRouterKeyConflict({ configDir, home })).toBe(true);
  });

  test("a stored file that isn't a readable key is never overwritten by the lead's", () => {
    const { home, configDir, leadFile } = world();
    mkdirSync(join(keyFileFor("openrouter", home), ".."), { recursive: true });
    writeFileSync(keyFileFor("openrouter", home), "x", { mode: 0o600 });
    writeLead(leadFile, LEAD);
    expect(adoptLeadOpenRouterKey(null, { configDir, home, env: {} })).toEqual({ conflict: true });
    expect(readFileSync(keyFileFor("openrouter", home), "utf8")).toBe("x");
    expect(existsSync(leadFile)).toBe(true);
  });

  test("a person picks: the lead's key becomes the shared one, or the builders' stays; the old file goes either way", () => {
    for (const keep of ["stored", "lead"] as const) {
      const { home, configDir, leadFile } = world();
      const store = openStore(":memory:");
      try {
        saveOpenRouterKey(BUILDER, home); writeLead(leadFile, LEAD);
        expect(keepOpenRouterKey(store, keep, { configDir, home })).toEqual({ ok: true });
        expect(readOpenRouterKey({ home, env: {} })?.key).toBe(keep === "stored" ? BUILDER : LEAD);
        expect(existsSync(leadFile)).toBe(false);
        expect(openRouterKeyConflict({ configDir, home })).toBe(false);
        // Nothing left to choose: refused, nothing changed.
        expect(keepOpenRouterKey(store, "lead", { configDir, home })).toMatchObject({ ok: false });
        expect(readOpenRouterKey({ home, env: {} })?.key).toBe(keep === "stored" ? BUILDER : LEAD);
      } finally { store.close(); }
    }
  });
});

describe("the lead's unknown-spend holds follow the key it uses", () => {
  test("different keys: a hold on the lead's old key now holds the shared key; picking the lead's key carries it back", () => {
    const { home, configDir, leadFile } = world();
    const store = openStore(":memory:");
    try {
      saveOpenRouterKey(BUILDER, home); writeLead(leadFile, LEAD);
      const held = hold(store, LEAD);
      adoptLeadOpenRouterKey(store, { configDir, home, env: {} });
      expect(heldOn(store, LEAD)).toEqual([]);
      expect(heldOn(store, BUILDER)).toEqual([held]);
      keepOpenRouterKey(store, "lead", { configDir, home });
      expect(heldOn(store, LEAD)).toEqual([held]);
      expect(heldOn(store, BUILDER)).toEqual([]);
    } finally { store.close(); }
  });

  test("the environment key the lead read first: its holds move to the stored key that now wins; accepted ones stay put", () => {
    const { home, configDir } = world();
    const store = openStore(":memory:");
    try {
      saveOpenRouterKey(BUILDER, home);
      const held = hold(store, ENV), accepted = hold(store, ENV);
      store.acknowledgeChatTurn(accepted, "alex", new Date());
      adoptLeadOpenRouterKey(store, { configDir, home, env: { OPENROUTER_API_KEY: ENV } });
      expect(heldOn(store, BUILDER)).toEqual([held]);
      expect(store.getChatTurn(accepted)?.credentialKey).toBe(openRouterCredentialKey(ENV));
    } finally { store.close(); }
  });

  test("one key throughout: nothing moves", () => {
    const { home, configDir, leadFile } = world();
    const store = openStore(":memory:");
    try {
      writeLead(leadFile, LEAD);
      const held = hold(store, LEAD);
      adoptLeadOpenRouterKey(store, { configDir, home, env: {} });
      expect(heldOn(store, LEAD)).toEqual([held]);
    } finally { store.close(); }
  });
});

describe("forgetting and saving reach both copies, so a restart brings nothing back", () => {
  test("forgotten in Settings → Agents with the lead's old key still beside the database: the next start's fold finds nothing", () => {
    for (const lead of [LEAD, BUILDER]) {
      const { home, configDir, leadFile } = world();
      saveOpenRouterKey(BUILDER, home); writeLead(leadFile, lead);
      expect(forgetOpenRouterKey({ home, configDir })).toEqual({ removed: true, warning: null });
      expect(existsSync(keyFileFor("openrouter", home))).toBe(false);
      expect(existsSync(leadFile)).toBe(false);
      // The restart: the fold runs again and no key comes back.
      expect(adoptLeadOpenRouterKey(null, { configDir, home, env: {} })).toEqual({ conflict: false });
      expect(readOpenRouterKey({ home, env: {} })).toBeNull();
      expect(forgetOpenRouterKey({ home, configDir })).toEqual({ removed: false, warning: null });
    }
  });

  test("a start's fold, a forget and a save take turns: none can run while the fold reads and writes", () => {
    const { home, configDir, leadFile } = world();
    writeLead(leadFile, LEAD);
    // Inside the fold, at its check of the forget marker, another process tries to change the key (no wait).
    const real = vi.mocked(fs.existsSync).getMockImplementation()!;
    let tried: string | null = null;
    vi.mocked(fs.existsSync).mockImplementation(path => {
      if (tried === null && String(path).endsWith("openrouter.legacy-forgotten")) {
        try { acquireDeploymentLock(join(keysDir(home), "openrouter-change"), 0).release(); tried = "got the lock"; }
        catch { tried = "had to wait"; }
      }
      return real(path);
    });
    try { adoptLeadOpenRouterKey(null, { configDir, home, env: {} }); }
    finally { vi.mocked(fs.existsSync).mockImplementation(real); }
    expect(tried).toBe("had to wait");
    expect(readOpenRouterKey({ home, env: {} })).toEqual({ key: LEAD, source: "stored" });
    // The forget that waited runs after it, and nothing brings the old key back.
    expect(forgetOpenRouterKey({ home, configDir })).toEqual({ removed: true, warning: null });
    expect(adoptLeadOpenRouterKey(null, { configDir, home, env: {} })).toEqual({ conflict: false });
    expect(readOpenRouterKey({ home, env: {} })).toBeNull();
  });

  test("only the lead's old file: forgetting removes it too", () => {
    const { home, configDir, leadFile } = world();
    writeLead(leadFile, LEAD);
    expect(forgetOpenRouterKey({ home, configDir })).toEqual({ removed: true, warning: null });
    adoptLeadOpenRouterKey(null, { configDir, home, env: {} });
    expect(readOpenRouterKey({ home, env: {} })).toBeNull();
  });

  test("a person's new key is the only one left: the lead's old file goes, so the fold can't swap it or ask to pick", () => {
    const { home, configDir, leadFile } = world();
    writeLead(leadFile, LEAD);
    expect(saveOpenRouterKey(BUILDER, { home, configDir })).toEqual({ ok: true });
    expect(existsSync(leadFile)).toBe(false);
    expect(adoptLeadOpenRouterKey(null, { configDir, home, env: {} })).toEqual({ conflict: false });
    expect(readOpenRouterKey({ home, env: {} })?.key).toBe(BUILDER);
    // An implausible paste changes nothing, the lead's file included.
    writeLead(leadFile, LEAD);
    expect(saveOpenRouterKey("nope", { home, configDir })).toEqual({ ok: false, reason: "implausible" });
    expect(existsSync(leadFile)).toBe(true);
  });
});

test("a failed legacy deletion reports its location and a restart never adopts the forgotten key", () => {
  const { home, configDir, leadFile } = world();
  saveOpenRouterKey(BUILDER, home); writeLead(leadFile, LEAD);
  const remove = vi.mocked(fs.rmSync).getMockImplementation()!;
  const blocked = vi.spyOn(fs, "rmSync").mockImplementation((file, options) => {
    if (String(file) === leadFile) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return remove(file, options);
  });
  try {
    expect(forgetOpenRouterKey({ home, configDir })).toEqual({ removed: true, warning: `Toolroll couldn't remove the old OpenRouter key file at ${leadFile}. Delete it by hand.` });
    expect(readFileSync(leadFile, "utf8").trim()).toBe(LEAD);
  } finally { blocked.mockRestore(); }
  // Deletion remains failed, but its durable forget record survives a new startup.
  expect(adoptLeadOpenRouterKey(null, { home, configDir, env: {} })).toEqual({ conflict: false });
  expect(readOpenRouterKey({ home, env: {} })).toBeNull();
  expect(existsSync(leadFile)).toBe(true);
});

describe("the optional management key (credits only): stored 0600, the environment as fallback, `keys set|clear|status`", () => {
  const MANAGEMENT = "sk-or-v1-manage-3333333333333333333333";
  const cli = createCliWorld({ prefix: "or-mgmt-" });
  afterEach(() => { vi.unstubAllEnvs(); });

  test("save, read and forget under the configured home at 0600; an implausible key writes nothing; the environment is the fallback", () => {
    const { home } = world();
    expect(readOpenRouterManagementKey({ home, env: {} })).toBeNull();
    expect(saveOpenRouterManagementKey("not a key", home)).toEqual({ ok: false, reason: "implausible" });
    expect(existsSync(openRouterManagementKeyFile(home))).toBe(false);
    expect(saveOpenRouterManagementKey(`  ${MANAGEMENT}\n`, home)).toEqual({ ok: true });
    expect(openRouterManagementKeyFile(home)).toBe(join(keysDir(home), "openrouter-management"));
    expect(mode(openRouterManagementKeyFile(home))).toBe(0o600);
    expect(readFileSync(openRouterManagementKeyFile(home), "utf8")).toBe(MANAGEMENT);
    // A loosened file is tightened again on the next save.
    fs.chmodSync(openRouterManagementKeyFile(home), 0o644);
    saveOpenRouterManagementKey(MANAGEMENT, home);
    expect(mode(openRouterManagementKeyFile(home))).toBe(0o600);
    expect(readOpenRouterManagementKey({ home, env: { OPENROUTER_MANAGEMENT_KEY: ENV } })).toBe(MANAGEMENT);
    expect(openRouterManagementKeyStatus(home).set).toBe(true);
    // It is not the inference key: neither one reads the other.
    expect(readOpenRouterKey({ home, env: {} })).toBeNull();
    expect(forgetOpenRouterManagementKey(home)).toBe(true);
    expect(forgetOpenRouterManagementKey(home)).toBe(false);
    expect(readOpenRouterManagementKey({ home, env: { OPENROUTER_MANAGEMENT_KEY: ` ${ENV} ` } })).toBe(ENV);
    expect(readOpenRouterManagementKey({ home, env: { OPENROUTER_MANAGEMENT_KEY: "  " } })).toBeNull();
  });

  test("`keys set openrouter-management` takes --key-file, saves 0600 and never prints the key; status shows it; clear removes it", async () => {
    const { home } = world();
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENROUTER_MANAGEMENT_KEY", "");
    const keyFile = join(cli.dir, "key.txt");
    writeFileSync(keyFile, `${MANAGEMENT}\n`, { mode: 0o600 });
    expect(await cli.run(["keys", "set", "openrouter-management", "--key-file", keyFile, "--json"])).toBe(0);
    expect(cli.payload()).toMatchObject({ ok: true, provider: "openrouter-management" });
    expect(cli.out()).not.toContain(MANAGEMENT);
    expect(mode(openRouterManagementKeyFile(home))).toBe(0o600);
    expect(readOpenRouterManagementKey({ home, env: {} })).toBe(MANAGEMENT);
    // The inference key is untouched.
    expect(existsSync(keyFileFor("openrouter", home))).toBe(false);
    expect(await cli.run(["keys", "status", "--json"])).toBe(0);
    expect(cli.payload().openrouterManagement).toMatchObject({ envName: "OPENROUTER_MANAGEMENT_KEY", set: true, ambient: false });
    expect(cli.out()).not.toContain(MANAGEMENT);
    // It has no mode and no live check: those refuse.
    expect(await cli.run(["keys", "verify", "openrouter-management", "--json"])).not.toBe(0);
    writeFileSync(keyFile, "two words\n");
    expect(await cli.run(["keys", "set", "openrouter-management", "--key-file", keyFile, "--json"])).not.toBe(0);
    expect(readOpenRouterManagementKey({ home, env: {} })).toBe(MANAGEMENT);
    expect(await cli.run(["keys", "clear", "openrouter-management", "--json"])).toBe(0);
    expect(cli.payload()).toMatchObject({ ok: true, cleared: true });
    expect(existsSync(openRouterManagementKeyFile(home))).toBe(false);
  });
});
