import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { HANDOFF_HOLD } from "./checkout-hold.js";
import { cloneGithubRepo } from "./onboard.js";

test("a clone that fails verification keeps its checkout when the transfer is on hold", async () => {
  const root = mkdtempSync(join(tmpdir(), "so-clone-"));
  try {
    writeFileSync(join(root, "gh"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    vi.stubEnv("PATH", root);
    const result = await cloneGithubRepo("team/shop", root, async checkout => {
      writeFileSync(checkout + HANDOFF_HOLD, "");
      return { code: 1, stdout: "" };
    });
    expect(result).toMatchObject({ ok: false, reason: "verify-failed" });
    expect(existsSync(join(root, "shop"))).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
