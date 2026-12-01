/**
 * The phone speed budget's world (scripts/speed-budget.mjs): the wire world at owner size (test/wire-world.ts, about
 * 1,000 tasks), served by the BUILT console (dist) as in production, with no model and no network. Started by the
 * budget as a child in its own throwaway environment; prints one JSON line when it listens and one per probed read
 * (its server CPU time), and stops on SIGTERM.
 *
 *   tsx test/perf/speed-world.ts <root> <port> <tasks> [hosts]
 *
 * `hosts`: other addresses the console answers on (the budget's local HTTP/2 front, as a Tailscale front would be).
 */
import { mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { openStore as openSourceStore } from "../../src/store.js";
import { seedWireWorld, WIRE_NOW } from "../wire-world.js";

const [rootArg, portArg, tasksArg, hostsArg] = process.argv.slice(2);
if (rootArg === undefined || portArg === undefined) throw new Error("usage: speed-world.ts <root> <port> [tasks] [allowed hosts, comma-separated]");
const root = realpathSync(rootArg);
const database = join(root, "world", "orders.db");
mkdirSync(join(root, "world"), { recursive: true });
const seeding = openSourceStore(database);
const world = seedWireWorld(seeding, join(root, "world"), { tasks: Number(tasksArg ?? 1000) });
seeding.close();

// The console as it ships: the compiled server and store from dist (the same database, reopened).
const dist = resolve(import.meta.dirname, "..", "..", "dist");
const { openStore } = await import(pathToFileURL(join(dist, "store.js")).href) as typeof import("../../src/store.js");
const { createDecisionServer } = await import(pathToFileURL(join(dist, "serve.js")).href) as typeof import("../../src/serve.js");
const store = openStore(database);
// The world's rows are dated around WIRE_NOW; its clock runs from there, at the real pace.
const offset = WIRE_NOW.getTime() - Date.now();
const refuse = async (): Promise<never> => { throw new Error("the speed budget never calls a model or the network"); };
const server = createDecisionServer({
  store, evidenceRoot: world.evidenceRoot, repos: world.repos, clock: () => new Date(Date.now() + offset), connectionHome: root, toolHome: root, fenceAvailable: () => false,
  ...(hostsArg === undefined || hostsArg === "" ? {} : { allowedHosts: hostsArg.split(",") }),
  connectionProbe: async () => ({ code: 1, stdout: JSON.stringify({ loggedIn: false }), stderr: "", timedOut: false, notFound: false }),
  modelCatalogFetcher: refuse as typeof fetch, chatFetcher: refuse as typeof fetch, subscriptionChatRunner: refuse,
  modelRunner: async () => ({ code: 1, stdout: "", stderr: "" }),
  firstTaskRunner: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, notFound: true }),
  ghList: async () => ({ ok: false, reason: "gh-missing", message: "gh is not installed" }) as never,
});
// The budget's server reads name a probe (x-speed-probe): each answers with the CPU this process (its read workers
// included) spent between the request and its last byte. The budget reads one at a time, so nothing else is counted.
server.prependListener("request", (request, response) => {
  const probe = request.headers["x-speed-probe"];
  if (typeof probe !== "string") return;
  const started = process.cpuUsage();
  response.on("finish", () => {
    const spent = process.cpuUsage(started);
    process.stdout.write(`${JSON.stringify({ probe, cpuMs: (spent.user + spent.system) / 1000 })}\n`);
  });
});
server.listen(Number(portArg), "127.0.0.1", () => {
  process.stdout.write(`${JSON.stringify({ ready: true, people: world.people, resultTask: world.resultTask, probeTask: world.probeTask, counts: world.counts })}\n`);
});
process.on("SIGTERM", () => { server.closeAllConnections?.(); server.close(() => { store.close(); process.exit(0); }); });
