/**
 * The fence decision (invoke.ts fenceMethod): a review is never left in Codex's own command-sandbox profile, which
 * fences only its commands; its reviewer process runs inside the OS fence, or gets "none" and is refused. Codex builds
 * and planners keep their decision.
 */
import { describe, expect, test } from "vitest";
import { fenceMethod } from "./invoke.js";

const on = (mac: boolean, linux: boolean) => ({ mac: () => mac, linux: () => linux });
const MAC = on(true, false);
const LINUX_BWRAP = on(false, true);
const LINUX_BARE = on(false, false);

describe("fenceMethod", () => {
  test.for(["codex", "openrouter"] as const)("a %s review: the macOS sandbox, else bubblewrap, else none — never Codex's own profile", provider => {
    expect(fenceMethod(provider, true, "review", MAC)).toBe("macos-sandbox");
    expect(fenceMethod(provider, true, "review", LINUX_BWRAP)).toBe("linux-bubblewrap");
    expect(fenceMethod(provider, true, "review", LINUX_BARE)).toBe("none");
  });

  test.for(["codex", "openrouter"] as const)("a %s build or planner keeps its decision: the macOS sandbox on a Mac, Codex's own profile elsewhere", provider => {
    for (const phase of ["plan", "build", "repair"] as const) {
      expect(fenceMethod(provider, true, phase, MAC)).toBe("macos-sandbox");
      expect(fenceMethod(provider, true, phase, LINUX_BWRAP)).toBe("codex-profile");
      expect(fenceMethod(provider, true, phase, LINUX_BARE)).toBe("codex-profile");
    }
  });

  test("no provider's review ever gets Codex's own profile, on any platform", () => {
    for (const provider of ["claude", "codex", "openrouter", "gemini", "pi"] as const) {
      for (const avail of [MAC, LINUX_BWRAP, LINUX_BARE]) expect(fenceMethod(provider, true, "review", avail)).not.toBe("codex-profile");
    }
  });

  test("other providers are unchanged, and nothing to fence is none", () => {
    expect(fenceMethod("claude", true, "review", LINUX_BWRAP)).toBe("linux-bubblewrap");
    expect(fenceMethod("claude", true, "build", LINUX_BARE)).toBe("claude-rules");
    expect(fenceMethod("gemini", true, "build", LINUX_BARE)).toBe("none");
    expect(fenceMethod("codex", false, "review", MAC)).toBe("none");
  });
});
