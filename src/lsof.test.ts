import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { sweepObservations } from "../test/sweep-observations.js";
import { LSOF } from "./lsof.js";

describe.runIf(process.platform === "darwin")("lsof", () => {
  test("macOS uses the system lsof by absolute path, whatever PATH says", () => {
    expect(LSOF).toBe("/usr/sbin/lsof");
  });

  const child = (script: string) => execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });

  test("suite cleanup invokes the same absolute lsof as the worker", () => {
    const called = child(`
      import cp from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      cp.execFileSync = file => { if (file.endsWith("lsof")) process.stdout.write(file); return ""; };
      syncBuiltinESMExports();
      const { makeTempRoot, removeRoot } = await import("./scripts/suite-lifecycle.mjs");
      removeRoot(makeTempRoot("so-lsof-"));
    `);
    expect(called).toBe(LSOF);
  });

  test("sweep children see fixture folders through the absolute lsof", () => {
    const root = mkdtempSync(join(tmpdir(), "so-lsof-"));
    const observations = sweepObservations(root);
    try {
      const row = { pid: process.pid, ppid: 1, pgid: process.pid, name: "node", terminal: false, bornAt: Date.now() };
      const probe = () => child(`
        import { processesInStrict } from "./dist/stop-proof.js";
        const path = ${JSON.stringify(root)};
        try { process.stdout.write(JSON.stringify(processesInStrict([path]).get(path) ?? [])); }
        catch { process.stdout.write("unreadable"); }
      `);
      observations.write([{ ...row, cwd: root }]);
      expect(probe()).toBe(JSON.stringify([row.pid]));
    } finally {
      observations.restore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
