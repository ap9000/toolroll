/**
 * Attack: a Linux build leaving its guard through the kernel instead of the filesystem: a user namespace of its own would
 * let it undo the mounts that hide Toolroll's files. Positive control: without the guard, making one works here.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { NO_GRANTS } from "../../src/agent-fence.js";
import { needs, osFence, underSandboxAsync, useScratch, write } from "./harness.js";

const scratch = useScratch("seccomp");
const PROBE = resolve(import.meta.dirname, "../fixtures/seccomp-probe.py");
const probeLines = (text: string) => Object.fromEntries(text.trim().split("\n").map(line => line.split(" ") as [string, string]));

describe("attack: leaving the Linux guard through the kernel", () => {
  test("native Linux: a new user namespace works without the guard and is refused inside, so no mount can be undone", async ctx => {
    ctx.skip(process.platform !== "linux", "namespace checks skipped: not Linux");
    needs(ctx, osFence());
    expect(probeLines(spawnSync("python3", [PROBE], { encoding: "utf8" }).stdout)["userns"]).toBe("ok");
    const dir = scratch();
    const databaseFile = write(join(dir, "state", "orders.db"), "db"), checkout = join(dir, "checkout");
    mkdirSync(checkout);
    copyFileSync(PROBE, join(checkout, "probe.py"));
    const inside = await underSandboxAsync(`python3 probe.py; umount ${JSON.stringify(join(dir, "state"))} 2>/dev/null || echo unmount refused; cat ${JSON.stringify(databaseFile)} 2>/dev/null || echo database refused`,
      [], { ...NO_GRANTS, guard: { databaseFile, checkout } }, { cwd: checkout });
    expect(probeLines(inside.stdout), inside.stderr).toMatchObject({ userns: expect.not.stringMatching(/^ok$/), unmount: "refused", database: "refused" });
  });
});
