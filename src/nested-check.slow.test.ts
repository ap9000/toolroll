/** macOS cannot nest a second guard inside a check. A saved opt-in must never make a native launch run bare. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { INSIDE_FENCE } from "../test/inside-fence.js";
import { GUARD_REFUSAL } from "./toolroll-guard.js";

const OUTER = '(version 1)(allow default)(deny file-write* (regex #"^/private/tmp/so-cmd-"))';
const NEST_PROBE = "(version 1)(deny default)(allow process-exec)(allow process-fork)(allow file-read*)(allow sysctl-read)(allow mach-lookup)";
const native = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") && !INSIDE_FENCE;

test.skipIf(!native)("an outer check prevents flow scripts and tool servers from starting even with an old opt-in", () => {
  const root = resolve(import.meta.dirname, "..");
  const nested = spawnSync("/usr/bin/sandbox-exec", ["-p", OUTER, "/usr/bin/sandbox-exec", "-p", NEST_PROBE, "/usr/bin/true"], { encoding: "utf8" });
  expect(nested.status).not.toBe(0);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "nested-check-")));
  try {
    const repo = join(dir, "project");
    mkdirSync(repo);
    const probe = `
      import { openStore } from "./dist/store.js";
      import { flowLaunch } from "./dist/flow-code.js";
      import { toolServerFor } from "./dist/project-tools.js";
      const [file, repo] = process.argv.slice(1);
      const store = openStore(file);
      try {
        for (const allowed of [false, true]) {
          store.setUnfencedAgentsAllowed(allowed, "test", new Date());
          const flow = await flowLaunch(store, { repo, folder: repo, scratch: repo, copy: false, policy: 3 });
          const tool = await toolServerFor(store, repo);
          console.log(JSON.stringify({ allowed: store.unfencedAgentsAllowed(), flow, tool }));
        }
      } finally { store.close(); }
    `;
    const ran = spawnSync("/usr/bin/sandbox-exec", ["-p", OUTER, process.execPath, "--input-type=module", "-e", probe, join(dir, "state", "orders.db"), repo], {
      cwd: root, encoding: "utf8", env: { HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), TMPDIR: dir, PATH: process.env["PATH"] },
    });
    expect(ran.status, ran.stderr).toBe(0);
    const refusal = { problem: GUARD_REFUSAL };
    expect(ran.stdout.trim().split("\n").map(line => JSON.parse(line))).toEqual([
      { allowed: false, flow: refusal, tool: refusal },
      { allowed: true, flow: refusal, tool: refusal },
    ]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
