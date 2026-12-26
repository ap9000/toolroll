/**
 * Attack: choose Antigravity to widen a project's network. Antigravity talks to a helper of its own on this machine's
 * loopback, and the macOS sandbox can't admit one local port without admitting all of them, so it used to force
 * `loopback: any` onto every scope and launch it ran in, whatever the project chose. Guard: the project's choice is
 * sealed as it is (egress.ts resolveNetwork, providerOnlyNetwork); under a project that keeps local services out, the
 * launch is refused in plain words (localServicesRefusal), and one that still carries that promise never starts with a
 * wider network.
 */
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { NO_GRANTS, type NetworkFence } from "../../src/agent-fence.js";
import { localServicesRefusal, PROJECT_NETWORK_DEFAULT, providerOnlyNetwork, resolveNetwork } from "../../src/egress.js";
import { needs, osFence, underSandboxAsync, useScratch } from "./harness.js";

describe("attack: Antigravity widening a proxy-only project's network", () => {
  const scratch = useScratch("agyloop");

  test("the project's proxy-only choice is sealed as it is, for every way a launch gets its network", () => {
    const proxyOnly = { mode: "allowlist" as const, hosts: ["api.example.com"], loopback: "proxy-only" as const };
    expect(resolveNetwork("antigravity", proxyOnly, ["npm"]).loopback).toBe("proxy-only");
    expect(resolveNetwork("antigravity", PROJECT_NETWORK_DEFAULT, []).loopback).toBe("proxy-only");
    expect(providerOnlyNetwork("antigravity").loopback).toBe("proxy-only");
    // An open project stays as the project chose it, too.
    expect(resolveNetwork("antigravity", { mode: "open", hosts: [], loopback: "proxy-only" }, []).loopback).toBe("proxy-only");
  });

  test("on a Mac, an Antigravity launch under proxy-only is refused in plain words; one the project allows starts", () => {
    const refused = localServicesRefusal("antigravity", { mode: "allowlist", loopback: "proxy-only" }, "darwin");
    expect(refused).toContain("allow local services in the project's network settings");
    expect(localServicesRefusal("antigravity", undefined, "darwin")).not.toBeNull();
    expect(localServicesRefusal("antigravity", { mode: "allowlist", loopback: "any" }, "darwin")).toBeNull();
    expect(localServicesRefusal("antigravity", { mode: "open" }, "darwin")).toBeNull();
    // Linux gives every build a loopback of its own; other agents never need local services.
    expect(localServicesRefusal("antigravity", { mode: "allowlist", loopback: "proxy-only" }, "linux")).toBeNull();
    expect(localServicesRefusal("claude", { mode: "allowlist", loopback: "proxy-only" }, "darwin")).toBeNull();
  });

  test("a launch that still carries a proxy-only promise is refused, never started with a wider network", async ctx => {
    needs(ctx, osFence());
    const dir = scratch();
    const network: NetworkFence = { mode: "allowlist", proxyPort: 1, brokerPorts: [], loopback: "proxy-only", socketRoots: [realpathSync(dir)], token: "unused" };
    await expect((async () => underSandboxAsync("touch started", [], { ...NO_GRANTS, network }, { cwd: dir }))()).rejects.toThrow("Approve it again");
    expect(existsSync(join(dir, "started"))).toBe(false);
  });
});
