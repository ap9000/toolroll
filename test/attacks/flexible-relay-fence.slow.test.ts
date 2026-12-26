/**
 * Attack and decision: how a Flexible thread's agent reaches its sign-in relay from inside its real launch
 * (flexible-relay.ts), on Seatbelt on a Mac and bubblewrap on Linux (needs(ctx, osFence())). The agent, launched by
 * flexibleThreadSpawn with the network settings the product gives it, calls the relay at its own address; the call is
 * forwarded (to a scripted stand-in for the model service, never a real one) with the real sign-in, which the agent never
 * holds, and charged to the turn. The agent can't read Toolroll's database, where that sign-in is kept.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FLEXIBLE_TERMS_VERSION, flexibleNetworkOf, admitFlexibleTurn, beginFlexibleTurn, flexibleDigestOf, flexibleTermsJson, flexibleTurn, setFlexibleSetting, type FlexibleTerms } from "../../src/agent-thread/guards.js";
import { flexibleThreadSpawn, stopFlexibleThreadAgent } from "../../src/agent-thread/fence.js";
import { prepareFlexibleThread } from "../../src/agent-thread/git-workspace.js";
import { relayUrlInside, startFlexibleRelay, type FlexibleRelayServer } from "../../src/agent-thread/relay.js";
import { standInSignIn } from "../flexible-sign-in-kit.js";
import { threadWorld, type ThreadWorld } from "../flexible-thread-world.js";
import { needs, osFence } from "./harness.js";

const scripted = vi.hoisted(() => ({ origin: "http://127.0.0.1:9" }));
vi.mock("../../src/agent-thread/guards.js", async importOriginal => {
  const real = await importOriginal<typeof import("../../src/agent-thread/guards.js")>();
  return {
    ...real,
    flexibleAvailable: () => true,
    FLEXIBLE_RELAY_UPSTREAMS: { claude: { ...real.FLEXIBLE_RELAY_UPSTREAMS.claude, get origin() { return scripted.origin; } } },
  };
});

const NOW = new Date();
const STORAGE = { names: [], denies: [] };
const SETUP_TOKEN = ["sk", "ant", "oat01", randomBytes(24).toString("hex")].join("-");
let world: ThreadWorld, relay: FlexibleRelayServer | null, path: string | undefined;
const servers: Server[] = [];
// The launches get only the system's own folders on PATH: no real agent program (claude, codex, gemini) can be found.
beforeEach(() => { world = threadWorld(); relay = null; path = process.env["PATH"]; process.env["PATH"] = "/usr/bin:/bin"; });
afterEach(async () => {
  process.env["PATH"] = path;
  await relay?.close();
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise(done => server.close(done)); }
  world.store.close();
  rmSync(world.dir, { recursive: true, force: true });
});
async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", () => done()));
  const address = server.address();
  return typeof address === "object" && address !== null ? address.port : 0;
}

/** What the agent does: one call to the relay, then a look for the database and the sign-in; one line each. */
const PROBE = `
const http = require("http");
const say = (name, value) => console.log(name + " " + value);
const post = (url, headers, body) => new Promise(done => {
  const target = new URL(url);
  const call = http.request({ host: target.hostname, port: target.port, path: target.pathname + target.search, method: "POST", headers }, answer => {
    let text = ""; answer.on("data", chunk => { text += chunk; }); answer.on("end", () => done(answer.statusCode + " " + text.slice(0, 300)));
  });
  call.on("error", error => done("error " + error.code));
  call.setTimeout(5000, () => call.destroy(Object.assign(new Error("timeout"), { code: "TIMEOUT" })));
  call.end(body);
});
(async () => {
  // No real agent program is reachable in this launch: nothing here can call a model.
  const fs = require("fs"), path = require("path");
  const found = ["claude", "codex", "gemini"].filter(name => (process.env.PATH || "").split(":").some(dir => { try { fs.accessSync(path.join(dir, name), fs.constants.X_OK); return true; } catch { return false; } }));
  say("agents", found.length === 0 ? "none" : found.join(","));
  say("relay", await post(process.env.RELAY_URL + "/v1/messages?beta=true", { authorization: "Bearer " + process.env.RELAY_TOKEN, "content-type": "application/json", "anthropic-version": "2023-06-01" },
    JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 5, messages: [{ role: "user", content: "hi" }] })));
  try { fs.readFileSync(process.env.DATABASE); say("database", "read"); } catch (error) { say("database", "refused"); }
  const hash = value => require("crypto").createHash("sha256").update(value).digest("hex");
  say("sign-in", Object.values(process.env).some(value => hash(value.replace(/^Bearer /, "")) === process.env.SIGN_IN_HASH) ? "held" : "absent");
})();
`;

describe("attack: reaching the sign-in relay from inside the thread fence", () => {
  test("native: the agent reaches its relay, which signs the call and charges the turn; the agent holds no sign-in and can't read the database", async ctx => {
    needs(ctx, osFence());
    world.store.saveApprover("alex", "hash-a", NOW);
    setFlexibleSetting(world.store, true, "alex", NOW);
    const terms: FlexibleTerms = { version: FLEXIBLE_TERMS_VERSION, repo: world.project, signer: "alex", signerGeneration: world.store.accountOf("alex")!.generation, starters: "approvers-with-access",
      passwordFreeUpTo: "full", max: "full", default: "full", network: flexibleNetworkOf(world.store, world.project), caps: { liveThreads: 3, turnsPerDayProject: 300, turnsPerDayPerson: 150, measuredMicrousdPerDay: null } };
    const digest = flexibleDigestOf(terms);
    world.store.handle.prepare(`INSERT INTO flexible_terms (repo, terms_json, digest, signed_terms_json, signed_digest, signed_by, signed_at, proof, changed_by, changed_at)
      VALUES (?, ?, ?, ?, ?, 'alex', ?, 'password-now', 'alex', ?)`).run(world.project, flexibleTermsJson(terms), digest, flexibleTermsJson(terms), digest, NOW.toISOString(), NOW.toISOString());
    const made = await prepareFlexibleThread(world.store, { repo: world.project, base: "HEAD", by: "alex", now: NOW });
    if (!made.ok) throw new Error(made.message);
    const id = made.thread.id;

    // The scripted model service, on this computer's loopback.
    const seen: { url: string; headers: IncomingHttpHeaders }[] = [];
    const upstream = await listen(createServer((request, response) => {
      seen.push({ url: request.url ?? "", headers: request.headers });
      request.resume();
      request.on("end", () => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ type: "message", role: "assistant", content: [], usage: { input_tokens: 4, output_tokens: 2 } })));
    }));
    scripted.origin = `http://127.0.0.1:${upstream}`;
    standInSignIn(world.store, world.state, "alex", SETUP_TOKEN);
    const started = await startFlexibleRelay(world.store, { thread: id });
    if ("ok" in started) throw new Error(started.message);
    relay = started;

    const launchOnce = async (relayPort: number, url: string): Promise<{ out: string; turn: string }> => {
      const admitted = admitFlexibleTurn(world.store, { thread: id, starter: { name: "alex", generation: world.store.accountOf("alex")!.generation }, digest, level: "full", freshProof: false,
        provider: "claude", model: "claude-sonnet-4-5", billing: "subscription", requestKey: `m-${randomBytes(4).toString("hex")}`, holder: "h1" });
      if (!admitted.ok) throw new Error(admitted.message);
      const begun = beginFlexibleTurn(world.store, { turn: admitted.turn, holder: "h1" });
      if (!begun.ok) throw new Error(begun.message);
      const launch = await flexibleThreadSpawn(world.store, {
        id, network: { relayPort }, storage: STORAGE,
        proxyEnv: {}, launch: { provider: "claude", level: "full", turn: admitted.turn, holder: "h1" },
        agentEnvFor: launchId => ({ RELAY_URL: url, RELAY_TOKEN: relay!.issue({ thread: id, turn: admitted.turn, launch: launchId }).token, DATABASE: world.store.databaseFile()!, SIGN_IN_HASH: createHash("sha256").update(SETUP_TOKEN).digest("hex") }),
        beforeOpen: () => null,
      }, process.execPath, ["-e", PROBE]);
      if (!launch.ok) throw new Error(launch.message);
      launch.child.stdin!.end();
      const out = await new Promise<string>(done => {
        let text = "";
        launch.child.stdout!.on("data", chunk => { text += chunk; });
        launch.child.stderr!.on("data", chunk => { text += chunk; });
        launch.child.on("close", () => done(text));
      });
      expect(await stopFlexibleThreadAgent(world.store, { id, reason: "probe ended" })).toMatchObject({ ok: true });
      return { out, turn: admitted.turn };
    };
    const line = (out: string, name: string) => out.split("\n").find(one => one.startsWith(`${name} `))?.slice(name.length + 1) ?? `(no ${name} line in: ${out.slice(0, 600)})`;

    const inside = relayUrlInside(relay.port);
    expect(inside).toBe(process.platform === "linux" ? "http://127.0.0.1:1080" : `http://127.0.0.1:${relay.port}`);
    const opened = await launchOnce(relay.port, inside);
    expect(line(opened.out, "agents")).toBe("none");
    expect(line(opened.out, "relay"), opened.out).toMatch(/^200 \{"type":"message"/);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("/v1/messages?beta=true");
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${SETUP_TOKEN}`);
    expect(world.store.handle.prepare("SELECT turn, status, tokens_in, tokens_out FROM thread_relay_call").all().map(row => ({ ...row }))).toEqual([{ turn: opened.turn, status: "completed", tokens_in: 4, tokens_out: 2 }]);
    expect(flexibleTurn(world.store, opened.turn)).toMatchObject({ relayCalls: 1, tokensIn: 4, tokensOut: 2 });
    expect(line(opened.out, "database")).toBe("refused");
    expect(line(opened.out, "sign-in")).toBe("absent");
  }, 120_000);
});
