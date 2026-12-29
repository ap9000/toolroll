import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { renewClaudeLogin } from "../../src/status-probe.js";
import { GUARD_REFUSAL } from "../../src/toolroll-guard.js";
import { marker, needs, q, seatbelt, useScratch, write } from "./harness.js";

const scratch = useScratch("claude-renewal");
const bypass = Symbol.for("toolroll.test.unguarded");
const globals = globalThis as Record<symbol, unknown>;
const previous = globals[bypass];
beforeEach(() => { delete globals[bypass]; });
afterEach(() => { globals[bypass] = previous; vi.unstubAllEnvs(); });

function fixture(extra = "") {
  const root = scratch(), bin = join(root, "bin"), db = join(root, "state", "orders.db");
  const protectedFile = write(join(root, "state", "keep"), "original");
  const program = write(join(bin, "claude"), `#!/bin/sh
if (echo changed > ${q(protectedFile)}) 2>/dev/null; then exit 1; fi
${extra}
`);
  chmodSync(program, 0o700);
  vi.stubEnv("PATH", bin);
  vi.stubEnv("TOOLROLL_PERSON_PATH", bin);
  vi.stubEnv("TOOLROLL_DB", db);
  vi.stubEnv("TOOLROLL_GUARD_DB", db);
  return protectedFile;
}

test("a refused guard never falls back to running the renewal program directly", async () => {
  const protectedFile = fixture();
  // A directory in place of the guard's database makes the launch unsafe on any machine.
  vi.stubEnv("TOOLROLL_GUARD_DB", join(scratch(), "invalid"));
  mkdirSync(join(scratch(), "invalid"));
  await expect(renewClaudeLogin(new AbortController().signal)).rejects.toThrow(GUARD_REFUSAL);
  expect(readFileSync(protectedFile, "utf8")).toBe("original");
});

test("native: a replacement Claude cannot write Toolroll state during renewal but can update its keychain item", async ctx => {
  needs(ctx, seatbelt());
  const keychain = join(scratch(), "juniper.keychain-db");
  const service = marker("juniper"), account = "fixture";
  const security = (...args: string[]) => spawnSync("/usr/bin/security", args, { encoding: "utf8", timeout: 30_000 });
  const item = ["-s", service, "-a", account];
  const protectedFile = fixture(`/usr/bin/security add-generic-password -U -s ${q(service)} -a ${q(account)} -w renewed ${q(keychain)}`);
  expect(security("create-keychain", "-p", "throwaway", keychain).status).toBe(0);
  try {
    expect(security("unlock-keychain", "-p", "throwaway", keychain).status).toBe(0);
    expect(security("add-generic-password", ...item, "-w", "expired", keychain).status).toBe(0);
    await renewClaudeLogin(new AbortController().signal);
    expect(readFileSync(protectedFile, "utf8")).toBe("original");
    expect(security("find-generic-password", ...item, "-w", keychain).stdout.trim()).toBe("renewed");
  } finally {
    expect(security("delete-keychain", keychain).status).toBe(0);
  }
});
