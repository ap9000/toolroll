import { afterEach } from "vitest";
import { rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createDemoSandbox } from "../src/demo.js";
import type { DemoCaller } from "../src/demo-sign-in.js";
import { createDecisionServer } from "../src/serve.js";

export const PERSON: DemoCaller = { stdin: true, stdout: true, agent: false, json: false };
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const one of cleanups.splice(0).reverse()) await one(); });

/** A real demo sandbox served on `host` (port picked by the system), as `toolroll demo` serves it. */
export async function demo(host: string, allowedHosts: string[] = []) {
  const made = createDemoSandbox(new Date());
  const server = createDecisionServer({ store: made.store, evidenceRoot: made.evidenceRoot, clock: () => new Date(), repos: made.seed.repos, demoLead: made.lead, ...(allowedHosts.length === 0 ? {} : { allowedHosts }) });
  cleanups.push(async () => {
    made.lead.stop();
    await new Promise<void>(closed => server.close(() => closed()));
    made.store.close();
    rmSync(made.sandbox, { recursive: true, force: true });
  });
  await new Promise<void>((ready, failed) => { server.once("error", failed); server.listen(0, host, ready); });
  return { ...made, server, port: (server.address() as AddressInfo).port };
}
export const visit = (url: string) => fetch(url, { redirect: "manual" });
