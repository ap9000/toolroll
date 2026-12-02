/**
 * Builder parity: every harness a build launches is handed the same project tools as a Claude build — the same
 * servers from the same broker — each through its own mechanism (project-tools.ts TOOL_DELIVERY). Unit level: the argv,
 * files and ACP offer each provider is given; no agent runs.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { allowWhereUnfenced } from "../test/unfenced-test-support.js";
import { boundCheckout } from "../test/bound-checkout.js";
import { NOTES_SERVER } from "../test/notes-mcp-server.js";
import { ACP_PROVIDER_IDS } from "./acp-agents.js";
import { createAcpConversation, sessionMcpServers, type AcpMcpOffer } from "./acp-client.js";
import { acquire } from "./claim.js";
import { PROVIDER_IDS, type ProviderId } from "./provider.js";
import { addToolTo, deliverTools, geminiMachineSettings, geminiToolArgs, prepareRunTools, relayToolAddresses, setToolSecrets, toolsUnreachable, type ToolLaunch, type ToolLaunchArgs, type ToolSpec } from "./project-tools.js";
import { register } from "./runner.js";
import { openStore, type Store } from "./store.js";

const T0 = new Date("2026-12-02T12:00:00.000Z");
const web = (name: string): ToolSpec => ({ name, transport: "http", command: null, args: [], url: `https://${name}.example.test/mcp`, secrets: [], bearer: null, headerSecrets: {}, about: name });
const LAUNCH: ToolLaunch = { tools: [{ spec: web("linear"), digest: "d1", values: {} }, { spec: web("notion"), digest: "d2", values: {} }], skipped: [] };
const NAMES = ["linear", "notion"];

/** The tool names a provider's launch offers its agent, read the way that harness reads them. */
function offeredNames(provider: ProviderId, args: ToolLaunchArgs): string[] {
  if (provider === "claude") {
    const file = args.argv[args.argv.indexOf("--mcp-config") + 1]!;
    return Object.keys((JSON.parse(readFileSync(file, "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers).sort();
  }
  if (provider === "codex" || provider === "openrouter") {
    return [...new Set(args.argv.filter(one => /^mcp_servers\.[^.]+\.command=/.test(one)).map(one => one.split(".")[1]!))].sort();
  }
  if (provider === "gemini") {
    const settings = JSON.parse(readFileSync(args.env["GEMINI_CLI_SYSTEM_SETTINGS_PATH"]!, "utf8")) as { mcpServers: Record<string, unknown> };
    const allowed = args.argv.filter((_one, at) => args.argv[at - 1] === "--allowed-mcp-server-names");
    expect(Object.keys(settings.mcpServers).filter(name => allowed.includes(name)).sort()).toEqual(allowed.sort());
    return allowed.sort();
  }
  const offer = args.acpMcpOffer!;
  expect(offer.stdio.map(one => one.name).sort()).toEqual(offer.http.map(one => one.name).sort());
  return offer.http.map(one => one.name).sort();
}

describe("builder parity: the same project tools for every harness", () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "so-tool-parity-")));
    // This computer's Gemini system settings, as a build's own settings file must keep them.
    writeFileSync(join(dir, "system.json"), JSON.stringify({ admin: { secureModeEnabled: true }, mcpServers: { org: { httpUrl: "https://org.example.test" } } }));
    vi.stubEnv("GEMINI_CLI_SYSTEM_SETTINGS_PATH", join(dir, "system.json"));
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

  test.each(PROVIDER_IDS.map(one => [one] as const))("%s is handed every one of the launch's tools", async provider => {
    expect(toolsUnreachable(provider)).toBeNull();
    const args = await deliverTools(provider, LAUNCH);
    try {
      expect(offeredNames(provider, args)).toEqual(NAMES);
      // Every harness reaches the same broker: one port, one launch folder the run's fence admits.
      expect(args.brokerPort).toEqual(expect.any(Number));
      expect(args.privateDir).toEqual(expect.any(String));
    } finally { args.cleanup(); }
  });

  test("Gemini's settings file keeps this computer's own system settings and only its tools are allowed", async () => {
    const args = await geminiToolArgs({ tools: [{ spec: web("linear"), digest: "d", values: {} }], skipped: [] }, { enabledTools: { linear: ["list_issues"] } });
    try {
      const file = args.env["GEMINI_CLI_SYSTEM_SETTINGS_PATH"]!;
      expect(file.startsWith(args.privateDir!)).toBe(true);
      const settings = JSON.parse(readFileSync(file, "utf8")) as { admin: unknown; mcpServers: Record<string, Record<string, unknown> & { headers: Record<string, string> }> };
      expect(settings["admin"]).toEqual({ secureModeEnabled: true });
      // This computer's other servers (and whatever keys they carry) never reach a file the build can read.
      expect(settings["mcpServers"]["org"]).toBeUndefined();
      expect(settings["mcpServers"]["linear"]).toMatchObject({ httpUrl: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/linear$/), trust: true, includeTools: ["list_issues"] });
      expect(settings["mcpServers"]["linear"]!["headers"]["Authorization"]).toMatch(/^Bearer /);
      expect(args.argv).toEqual(["--allowed-mcp-server-names", "linear"]);
    } finally { args.cleanup(); }
    expect(existsSync(args.privateDir!)).toBe(false);
  });

  test("Gemini system settings that can't be read are left alone and the build gets no tools, saying why", () => {
    writeFileSync(join(dir, "system.json"), "{ not json");
    expect(geminiMachineSettings(join(dir, "system.json"))).toEqual({ problem: "not JSON" });
    expect(toolsUnreachable("gemini")).toMatch(/Gemini system settings couldn't be read/);
    expect(geminiMachineSettings(join(dir, "absent.json"))).toEqual({ settings: {} });
  });

  test("an ACP agent's stdio launch files hold the broker's address and token, never a tool's own sign-in; Linux's relay moves every address", async () => {
    const args = await deliverTools("opencode", LAUNCH, {});
    try {
      const offer = args.acpMcpOffer!;
      const file = offer.stdio[0]!.args[1]!;
      expect(file.startsWith(args.privateDir!)).toBe(true);
      expect(offer.stdio[0]!.command).toBe(process.execPath);
      const from = `http://127.0.0.1:${args.brokerPort}/`;
      expect(readFileSync(file, "utf8")).toContain(from);
      relayToolAddresses(args, from, "http://127.0.0.1:1080/");
      expect(readFileSync(file, "utf8")).toContain("http://127.0.0.1:1080/mcp/linear");
      expect(args.acpMcpOffer!.http.every(one => one.url.startsWith("http://127.0.0.1:1080/mcp/"))).toBe(true);
    } finally { args.cleanup(); }
  });
});

describe("an ACP session is offered the tools in the spelling the agent reads", () => {
  const opencode = JSON.parse(readFileSync(new URL("./fixtures/acp/opencode-1.18.18.json", import.meta.url), "utf8")) as { initialize: Record<string, unknown> & { agentCapabilities: Record<string, unknown> } };
  const OFFER: AcpMcpOffer = {
    http: [{ type: "http", name: "linear", url: "http://127.0.0.1:9/mcp/linear", headers: [{ name: "Authorization", value: "Bearer t" }] }],
    stdio: [{ name: "linear", command: "/usr/bin/node", args: ["/launcher.js", "/launch/linear.json"], env: [] }],
  };
  const opened = (capabilities: Record<string, unknown>) => {
    const conversation = createAcpConversation({ cwd: "<work>", prompt: "Build.", model: "m", expect: { name: "OpenCode", version: "1.18.18" }, mcpOffer: OFFER });
    const [init] = conversation.start().map(one => JSON.parse(one) as { id: number });
    const answer = JSON.stringify({ jsonrpc: "2.0", id: init!.id, result: { ...opencode["initialize"], agentCapabilities: { ...opencode["initialize"].agentCapabilities, mcpCapabilities: capabilities } } });
    return (JSON.parse(conversation.receive(answer).send[0]!) as { method: string; params: { mcpServers: unknown[] } });
  };

  test("http when the agent says it reads http; stdio, which every agent reads, otherwise", () => {
    expect(opened({ http: true, sse: true })).toMatchObject({ method: "session/new", params: { mcpServers: OFFER.http } });
    expect(opened({ http: false, sse: true }).params.mcpServers).toEqual(OFFER.stdio);
    expect(opened({}).params.mcpServers).toEqual(OFFER.stdio);
    expect(sessionMcpServers({}, true)).toEqual([]);
  });
});

describe("through the gateway: Gemini and ACP builds launch with the project's tools", () => {
  let dir: string, home: string, repo: string, worktree: string, store: Store;
  const SECRET = ["notes", "secret", "5d".repeat(16)].join("-");
  const notes = (): ToolSpec => ({ name: "notes", transport: "stdio", command: process.execPath, args: [join(dir, "notes.mjs"), join(dir, "notes.log")], url: null, secrets: [{ name: "NOTES_TOKEN", optional: false }], bearer: null, headerSecrets: {}, about: "Notes" });
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "so-tool-parity-gw-")));
    home = join(dir, "home"); repo = join(dir, "repo"); worktree = join(dir, "state", "worktrees", "repo", "task");
    for (const path of [home, repo, worktree]) mkdirSync(path, { recursive: true });
    writeFileSync(join(dir, "notes.mjs"), NOTES_SERVER);
    vi.stubEnv("GEMINI_CLI_SYSTEM_SETTINGS_PATH", join(dir, "absent.json"));
    store = allowWhereUnfenced(openStore(join(dir, "state", "orders.db")));
    boundCheckout(store, repo, worktree);
    register(store, { name: "builder-1", host: "test", capacity: 9, repos: [repo], now: T0, newToken: () => "tok" });
    expect(addToolTo(store, repo, notes(), "custom", "alex", T0, { home })).toMatchObject({ ok: true });
    setToolSecrets(repo, "notes", { NOTES_TOKEN: SECRET }, home);
  });
  afterEach(() => { vi.unstubAllEnvs(); store.close(); rmSync(dir, { recursive: true, force: true }); });

  const runFor = (provider: ProviderId, task: string): number => {
    store.createTask({ id: task, title: task }, T0);
    const ref = store.refFor("built-in", task).id;
    store.placeTask(ref, repo);
    const took = acquire(store, ref, "builder-1", { now: T0, token: "tok", newLeaseId: () => `lease-${task}`, ttlMs: 10 * 365 * 24 * 3600 * 1000 });
    if (!took.ok) throw new Error("claim");
    return store.startRun({ taskRef: ref, leaseId: `lease-${task}`, runner: "builder-1", branch: "b", worktree, route: { routeDigest: "legacy", phase: "build", provider, model: null, chosen: "legacy" }, now: T0 });
  };

  test.each((["gemini", ...ACP_PROVIDER_IDS] as ProviderId[]).map(one => [one] as const))("%s inside the macOS sandbox gets the tool Claude would, its secret kept in the broker", async provider => {
    const id = runFor(provider, `parity-${provider}`);
    const tools = await prepareRunTools(store, id, provider, { home, now: T0, containment: { platform: "darwin", fence: "macos-sandbox" } });
    try {
      expect(store.runTools(id)).toEqual({ tools: [{ name: "notes", digest: expect.any(String) }], skipped: [] });
      expect(offeredNames(provider, tools)).toEqual(["notes"]);
      const handed = [...tools.argv, ...Object.values(tools.env), JSON.stringify(tools.acpMcpOffer ?? null)].join("\n");
      expect(handed).not.toContain(SECRET);
    } finally { tools.cleanup(); }
  });

  test.each(["gemini", "opencode"] as const)("%s on Linux withholds a tool with sign-in details, as a Claude build does", async provider => {
    const id = runFor(provider, `linux-${provider}`);
    const tools = await prepareRunTools(store, id, provider, { home, now: T0, containment: { platform: "linux", fence: "linux-bubblewrap" } });
    const claudeId = runFor("claude", `linux-claude-${provider}`);
    const claude = await prepareRunTools(store, claudeId, "claude", { home, now: T0, containment: { platform: "linux", fence: "linux-bubblewrap" } });
    try {
      expect(store.runTools(id)!.skipped).toEqual(store.runTools(claudeId)!.skipped);
      expect(store.runTools(id)!.tools).toEqual([]);
    } finally { tools.cleanup(); claude.cleanup(); }
  });
});
