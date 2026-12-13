import { expect, test } from "vitest";
import { fixture } from "../test/computer-use.js";
import { computerNetwork, NO_GRANTS, srtTermsOf } from "./agent-fence.js";
import { computerUseEligibility } from "./computer-use/eligibility.js";

test("CU27: only the proxy and one broker, even when the project allows local services", () => {
  const { store, repo, launch, now } = fixture();
  expect(computerUseEligibility(store, launch).allow).toBe(true);
  const policy = { ...store.projectNetwork(repo), version: 1 as const };
  expect(policy.loopback).toBe("any");
  const proxy = { port: 4242, secret: "test" };
  const network = computerNetwork(policy, proxy, 4000, []);
  expect(srtTermsOf([], { ...NO_GRANTS, network }).network).toEqual({
    kind: "proxy", httpPort: 4242, socksPort: 4000, token: "test", localServices: false, unixSockets: [],
  });
  expect(network).toEqual({ mode: "allowlist", proxyPort: 4242, token: "test", loopback: "proxy-only", brokerPorts: [4000], socketRoots: [] });
  store.setProjectNetwork(repo, { ...policy, mode: "open" }, "alex", now);
  expect(computerUseEligibility(store, launch)).toEqual({ allow: false, reason: "network_open" });
  expect(() => computerNetwork({ ...policy, mode: "open" }, proxy, 4000, [])).toThrow();
});
