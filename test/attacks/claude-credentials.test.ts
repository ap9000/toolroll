import { spawnSync } from "node:child_process";
import { linkSync, mkdirSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { fenceFor, runFolders, sandboxedSpawn } from "../../src/agent-fence.js";
import { GUARD_REFUSAL } from "../../src/toolroll-guard.js";
import { needs, q, seatbelt, useScratch, write } from "./harness.js";

const scratch = useScratch("juniper");

test("native: read-only Claude cannot read a linked sign-in or a credentials file created after launch preparation", ctx => {
  needs(ctx, seatbelt());
  const root = scratch(), home = join(root, "home"), alias = join(root, "alias");
  mkdirSync(home);
  symlinkSync(home, alias);
  const { fence, fenceGrants } = fenceFor("build", {
    databaseFile: write(join(root, "state", "orders.db"), ""), worktree: null, boundary: null, binding: null,
    runFolders: runFolders(null), poolRoots: [], provider: "claude", readOnlyCheckout: true, home: alias,
  });
  const account = join(home, ".claude", ".credentials.json");
  const other = write(join(home, "other"), "fixture");
  const saved = write(join(home, "saved"), "fixture");
  const probe = () => sandboxedSpawn("/bin/sh", ["-c", `
    /bin/cat ${q(other)} >/dev/null || exit 1
    if /bin/cat ${q(account)} >/dev/null 2>&1; then exit 2; fi
    if /bin/cat ${q(saved)} >/dev/null 2>&1; then exit 3; fi
    exit 0
  `], fence, fenceGrants);
  const check = (program: ReturnType<typeof probe>) => spawnSync(program.file, program.args,
    { cwd: root, env: { HOME: alias, PATH: "/usr/bin:/bin", ...program.env }, timeout: 10_000 }).status;
  const before = probe();
  write(account, "fixture");
  expect(check(before)).toBe(3);
  const linked = join(home, ".claude", "renamed");
  linkSync(account, linked);
  expect(probe).toThrow(GUARD_REFUSAL);
  unlinkSync(linked);
  unlinkSync(account);
  symlinkSync(saved, account);
  expect(check(probe())).toBe(0);
  linkSync(saved, linked);
  expect(probe).toThrow(GUARD_REFUSAL);
});
