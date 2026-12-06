import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { NO_GRANTS, srtTermsOf, type FenceGrants } from "./agent-fence.js";
import { LAUNCH_SETTINGS_INLINE_MAX, launchSettingsGrants, removeLaunchSettings, settingsNeedFile, writeLaunchSettings } from "./launch-settings.js";
import { adapterFor, claudeSettingsCarryFence, claudeSettingsJson, type Invocation } from "./provider.js";
import { srtSpawn } from "./sandbox-runtime.js";

let dir = "";
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "launch-settings-"))); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A policy-1 build fence naming 1,000 sibling checkouts, as a planner's does in a busy pool. */
const siblings = Array.from({ length: 1000 }, (_, n) => `/Users/someone/.config/standing-orders/worktrees/standing-orders/toolroll-a-fairly-long-branch-name-${n}-${(n * 2654435761 >>> 0).toString(16).padStart(8, "0")}`);
const build = (fence: readonly string[], grants: FenceGrants = NO_GRANTS): Invocation => ({
  phase: "build", brief: "go", model: null, maxTurns: 5, permissionMode: "auto", skipPermissions: true, resumeSession: null,
  fence, fenceGrants: grants, fileToolFence: ["/Users/someone/.claude.json"], workspace: "/Users/someone/projects/app",
  steerFolder: { dir: "/Users/someone/projects/app/STANDING-ORDERS-STEER-0123456789abcdef", name: "STANDING-ORDERS-STEER-0123456789abcdef" },
});
const bytes = (argv: readonly string[]): number => argv.reduce((sum, one) => sum + Buffer.byteLength(one, "utf8") + 1, 0);

describe("a Claude build's settings as a launch file (spawn E2BIG)", () => {
  test("a 1,000-path fence: argv well under 200 KB, and the file holds exactly the JSON argv used to carry", () => {
    const invocation = build(siblings);
    const claude = adapterFor("claude");
    const inline = claude.argv(invocation);
    const oldJson = inline[inline.indexOf("--settings") + 1]!;
    expect(oldJson).toBe(claudeSettingsJson(invocation));
    expect(Buffer.byteLength(oldJson)).toBeGreaterThan(400_000);
    expect(settingsNeedFile(oldJson, claudeSettingsCarryFence(invocation))).toBe(true);

    const file = writeLaunchSettings(dir, claudeSettingsJson(invocation));
    const argv = claude.argv({ ...invocation, settingsFile: file });
    expect(bytes(argv)).toBeLessThan(200 * 1024);
    expect(argv.filter(one => one === "--settings")).toHaveLength(1);
    expect(argv[argv.indexOf("--settings") + 1]).toBe(file);
    expect(readFileSync(file, "utf8")).toBe(oldJson);
    // Nothing else on the command line changed.
    expect(argv.map(one => one === file ? oldJson : one)).toEqual(inline);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test.skipIf(process.platform !== "darwin")("macOS: the whole sh -c spawn drops the second copy of the JSON and fits ARG_MAX again", () => {
    const invocation = build(siblings);
    const claude = adapterFor("claude");
    // The sandbox profile names the same 1,000 paths (the fence itself, unchanged), so the spawn stays large: what goes
    // is the settings JSON quoted into the sh -c string, which took it past macOS's 1 MiB ARG_MAX.
    const terms = srtTermsOf(siblings, NO_GRANTS);
    const inline = srtSpawn("/usr/local/bin/claude", claude.argv(invocation), terms, dir);
    const file = writeLaunchSettings(dir, claudeSettingsJson(invocation));
    const viaFile = srtSpawn("/usr/local/bin/claude", claude.argv({ ...invocation, settingsFile: file }), terms, dir);
    expect(bytes(inline.args)).toBeGreaterThan(1024 * 1024);
    expect(bytes(inline.args) - bytes(viaFile.args)).toBeGreaterThan(400_000);
    expect(bytes(viaFile.args)).toBeLessThan(800 * 1024);
  });

  test("a small fence stays inline, and so does a build without one", () => {
    const small = build(siblings.slice(0, 3));
    expect(settingsNeedFile(claudeSettingsJson(small), claudeSettingsCarryFence(small))).toBe(false);
    const bare: Invocation = { phase: "build", brief: "go", model: null, permissionMode: "auto", skipPermissions: true, resumeSession: null };
    expect(claudeSettingsCarryFence(bare)).toBe(false);
    expect(settingsNeedFile("x".repeat(LAUNCH_SETTINGS_INLINE_MAX + 1), false)).toBe(false);
    expect(adapterFor("claude").argv(bare)).toContain('{"autoMemoryEnabled":false}');
  });

  test("fresh per launch: a new name each time, never an existing file, and removed by name", () => {
    const one = writeLaunchSettings(dir, "{}");
    const two = writeLaunchSettings(dir, "{}");
    expect(one).not.toBe(two);
    removeLaunchSettings(one);
    expect(() => statSync(one)).toThrow();
    expect(readFileSync(two, "utf8")).toBe("{}");
    removeLaunchSettings(null);
  });

  test("the spawn's fence write-denies the file and changes nothing else of the policy", () => {
    const file = writeLaunchSettings(dir, "{}");
    const fence = ["/Users/someone/.config/standing-orders/up-login.txt", ...siblings.slice(0, 5)];
    const grants: FenceGrants = { ...NO_GRANTS, readOnly: ["/Users/someone/projects/app/.git"], writeDenies: ["/Users/someone/.zshrc"] };
    const before = srtTermsOf(fence, grants);
    const after = srtTermsOf(fence, launchSettingsGrants(grants, file));
    expect(after.writeConfig.denyWithinAllow).toContain(file);
    expect({ ...after, writeConfig: { ...after.writeConfig, denyWithinAllow: after.writeConfig.denyWithinAllow.filter(one => one !== file) } }).toEqual(before);
    // The given grants are left as they were.
    expect(grants.writeDenies).toEqual(["/Users/someone/.zshrc"]);
  });
});
