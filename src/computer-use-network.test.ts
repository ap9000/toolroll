import { expect, test } from "vitest";
import { fixture } from "../test/computer-use.js";
import { computerNetwork, NO_GRANTS } from "./agent-fence.js";
import { computerUseEligibility } from "./computer-use/eligibility.js";

test("current computer access never opens a computer-use session", () => {
  const { store, launch } = fixture(undefined, undefined, "current");
  if (process.platform === "win32") expect(store.projectNetwork("/project").mode).toBe("allowlist");
  else expect(computerUseEligibility(store, launch)).toEqual({ allow: false, reason: "network_open" });
});

test("CU27: only the proxy and one broker, even when the project allows local services", () => {
  const { store, repo, launch, now } = fixture();
  expect(computerUseEligibility(store, launch).allow).toBe(true);
  const policy = { ...store.projectNetwork(repo), version: 1 as const };
  expect(policy.loopback).toBe("any");
  const proxy = { port: 4242, secret: "test" };
  const network = computerNetwork(policy, proxy, 4000, []);
  expect(network).toEqual({ mode: "allowlist", proxyPort: 4242, token: "test", loopback: "proxy-only", brokerPorts: [4000], socketRoots: [] });
  store.setProjectNetwork(repo, { ...policy, mode: "open" }, "alex", now);
  expect(computerUseEligibility(store, launch)).toEqual({ allow: false, reason: "network_open" });
  expect(() => computerNetwork({ ...policy, mode: "open" }, proxy, 4000, [])).toThrow();
});

test("CU27: opening the network during consent invalidates the launch before granting", async () => {
  const { viewFixture } = await import("../test/computer-view.js");
  const f = viewFixture();
  const request = f.pick(), sheet = f.select();
  f.store.setProjectNetwork(f.repo, { mode: "open", hosts: [], loopback: "any" }, "alex", new Date());
  f.reply({ type: "allow", title: "Checkout", decisionId: sheet.decisionId, duration: "launch" });
  expect(await request).toHaveProperty("isError", true);
  expect(f.db.prepare("SELECT * FROM computer_use_grant").get()).toBeUndefined();
  expect(f.db.prepare("SELECT state FROM computer_use_launch").get()?.state).toBe("revoked");
});

test("the builtin stays closed until the actual fence grants only the launch broker and proxy", async () => {
  const { computerTools } = await import("../test/computer-tools.js");
  const { vi } = await import("vitest");
  const transport = await import("./computer-use/transport.js");
  const send = vi.spyOn(transport, "callConsole").mockResolvedValue("forwarded");
  const f = await computerTools();
  try {
    const tool = f.tools.find(one => one.kind === "builtin");
    if (tool?.kind !== "builtin") throw Error("Missing computer tool");
    const read = () => tool.call({ name: "screenshot", arguments: {} });
    await read();
    const grant = computerNetwork({ mode: "allowlist" }, { port: 4242, secret: "example" }, 4000, []);
    if (grant.mode !== "allowlist") throw Error("Missing proxy");
    for (const wrong of [{ ...grant, loopback: "any" as const }, { ...grant, brokerPorts: [4000,4321] },
      { ...grant, brokerPorts: [4001] }, { mode: "open" as const }]) {
      expect(() => f.bind(wrong)).toThrow();
      await read();
    }
    expect(send).not.toHaveBeenCalled();
    f.bind(grant);
    expect(await read()).toBe("forwarded");
  } finally { f.cleanup(); }
});
