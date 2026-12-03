/**
 * Builder parity: every harness a build launches is handed the same project tools as a Claude build — the same
 * servers from the same broker — each through its own mechanism (project-tools.ts TOOL_DELIVERY). Unit level: the argv,
 * files and ACP offer each provider is given; no agent runs.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { allowWhereUnfenced } from "../test/unfenced-test-support.js";
import { boundCheckout } from "../test/bound-checkout.js";
import { NOTES_SERVER } from "../test/notes-mcp-server.js";
import { ACP_PROVIDER_IDS } from "./acp-agents.js";
import { NO_GRANTS, runFolders } from "./agent-fence.js";
import { chatContainment, chatToolRoute, chatTurnTools } from "./agent-thread/chat-tools.js";
import { withChatTools } from "./agent-thread/fence.js";
import { FakeCustody, makeGitRepo } from "./agent-thread/_test-kit.js";
import { DirectChatHost } from "./agent-thread/direct-host.js";
import { fakePid } from "../test/fake-pid.js";
import { DIRECT_CHAT_PROVIDERS, PI_CHAT_ISOLATION_ARGV, type DirectChatProvider } from "./agent-thread/providers.js";
import { addApprover } from "./scope.js";
import { createAcpConversation, sessionMcpServers, type AcpMcpOffer } from "./acp-client.js";
import { acquire } from "./claim.js";
import { PROVIDER_IDS, type ProviderId } from "./provider.js";
import { addToolTo, deliverTools, geminiMachineSettings, geminiToolArgs, PI_TOOLS_FILE, piToolsExtensionPath, prepareRunTools, relayToolAddresses, removeToolFrom, setToolSecrets, toolsUnreachable, type ToolLaunch, type ToolLaunchArgs, type ToolSpec } from "./project-tools.js";
import toolrollPiTools, { PI_TOOLS_ENV, readPiToolsFile, type PiToolDefinition } from "./pi-tools-extension.js";
import { register } from "./runner.js";
import { directChatTools, openStore, type Store } from "./store.js";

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
  if (provider === "pi") {
    // Toolroll's own extension, named for this launch only, reading the launch's tools file.
    expect(args.argv).toEqual(["--extension", piToolsExtensionPath()]);
    return readPiToolsFile(readFileSync(args.env[PI_TOOLS_ENV]!, "utf8")).map(one => one.name).sort();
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

  test("Codex's stdio launch files use the sandbox relay, even without an ACP offer", () => {
    const privateDir = join(dir, "codex-tools"); mkdirSync(privateDir);
    const file = join(privateDir, "linear.json"), from = "http://127.0.0.1:40123/";
    writeFileSync(file, JSON.stringify({ spec: { transport: "http", url: `${from}mcp/linear` }, values: { token: "synthetic-broker-token" } }));
    const args: ToolLaunchArgs = { argv: ["-c", `mcp_servers.linear.args=${JSON.stringify(["launcher.js", file])}`], env: {}, omitEnv: [], cleanup: () => {}, privateDir, brokerPort: 40123 };
    expect(args.acpMcpOffer).toBeUndefined();
    relayToolAddresses(args, from, "http://127.0.0.1:1080/");
    const text = readFileSync(file, "utf8");
    expect(text).toContain("http://127.0.0.1:1080/mcp/linear");
    expect(text).not.toContain(from); expect(text).toContain("synthetic-broker-token");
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

  test.each((["gemini", "pi", ...ACP_PROVIDER_IDS] as ProviderId[]).map(one => [one] as const))("%s inside the macOS sandbox gets the tool Claude would, its secret kept in the broker", async provider => {
    const id = runFor(provider, `parity-${provider}`);
    const tools = await prepareRunTools(store, id, provider, { home, now: T0, containment: { platform: "darwin", fence: "macos-sandbox" } });
    try {
      expect(store.runTools(id)).toEqual({ tools: [{ name: "notes", digest: expect.any(String) }], skipped: [] });
      expect(offeredNames(provider, tools)).toEqual(["notes"]);
      const handed = [...tools.argv, ...Object.values(tools.env), JSON.stringify(tools.acpMcpOffer ?? null)].join("\n");
      expect(handed).not.toContain(SECRET);
      // Nor any file of the launch's own folder (Pi's tools file, Claude's mcp.json, an ACP launch file).
      if (provider === "pi") expect(readFileSync(join(tools.privateDir!, PI_TOOLS_FILE), "utf8")).not.toContain(SECRET);
    } finally { tools.cleanup(); }
  });

  test("Pi: Toolroll's extension lists and calls the launch's tools through the broker; what it reads names the broker and token only", async () => {
    const launch: ToolLaunch = { tools: [{ spec: notes(), digest: "d", values: { NOTES_TOKEN: SECRET } }], skipped: [] };
    const args = await deliverTools("pi", launch);
    try {
      const file = args.env[PI_TOOLS_ENV]!;
      expect(file).toBe(join(args.privateDir!, PI_TOOLS_FILE));
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const servers = readPiToolsFile(readFileSync(file, "utf8"));
      expect(servers).toEqual([{ name: "notes", url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/notes$/), token: expect.any(String) }]);
      expect([readFileSync(file, "utf8"), ...args.argv, ...Object.values(args.env)].join("\n")).not.toContain(SECRET);
      // Pi loads the extension; it registers each tool by Pi's MCP name and calls it through the broker.
      vi.stubEnv(PI_TOOLS_ENV, file);
      const registered: PiToolDefinition[] = [];
      await toolrollPiTools({ registerTool: tool => registered.push(tool) });
      expect(registered.map(one => one.name)).toEqual(["mcp__notes__read_note", "mcp__notes__delete_note", "mcp__notes__ask_roots"]);
      const answer = await registered[0]!.execute("call-1", {});
      // The server got its secret from the broker; Pi only ever sees the answer.
      expect(answer.content).toEqual([{ type: "text", text: createHash("sha256").update(SECRET).digest("hex") }]);
    } finally { args.cleanup(); }
  });

  test("Pi: a research step's server offers only its read-only actions, and a launch that ended answers nothing", async () => {
    const launch: ToolLaunch = { tools: [{ spec: notes(), digest: "d", values: { NOTES_TOKEN: SECRET } }], skipped: [] };
    const args = await deliverTools("pi", launch, { enabledTools: { notes: ["read_note"] } });
    const registered: PiToolDefinition[] = [];
    try {
      vi.stubEnv(PI_TOOLS_ENV, args.env[PI_TOOLS_ENV]!);
      await toolrollPiTools({ registerTool: tool => registered.push(tool) });
      expect(registered.map(one => one.name)).toEqual(["mcp__notes__read_note"]);
    } finally { args.cleanup(); }
    await expect(registered[0]!.execute("call-2", {})).rejects.toThrow();
  });

  test("Pi on Linux: the relay moves its tools file's addresses to the relayed port", async () => {
    const args = await deliverTools("pi", LAUNCH);
    try {
      const file = args.env[PI_TOOLS_ENV]!;
      relayToolAddresses(args, `http://127.0.0.1:${args.brokerPort}/`, "http://127.0.0.1:1080/");
      expect(readPiToolsFile(readFileSync(file, "utf8")).map(one => one.url)).toEqual(["http://127.0.0.1:1080/mcp/linear", "http://127.0.0.1:1080/mcp/notion"]);
    } finally { args.cleanup(); }
  });

  test("Pi with no tools gets no extension, and a tools file out of shape names no server", async () => {
    expect(await deliverTools("pi", { tools: [], skipped: [] })).toMatchObject({ argv: [], env: {} });
    expect(readPiToolsFile("{ not json")).toEqual([]);
    expect(readPiToolsFile(JSON.stringify({ version: 1, servers: [{ name: "x", url: "https://elsewhere.example/mcp", token: "t" }] }))).toEqual([]);
    vi.stubEnv(PI_TOOLS_ENV, "");
    const registered: PiToolDefinition[] = [];
    await toolrollPiTools({ registerTool: tool => registered.push(tool) });
    expect(registered).toEqual([]);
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

/**
 * Direct Chat parity (docs/every-agent-plan.md step 4): a chat turn is handed the project's tools through the builders'
 * own preparation and delivery, for the chat's project and person, each turn afresh. Unit level: what each chat agent's
 * turn is handed and what is recorded; the host's Claude and Codex launches are below, the ACP turn's session/new is
 * acp-turn.slow.test.ts.
 */
describe("Direct Chat parity: every chat agent's turn is handed the project's tools", () => {
  let dir: string, home: string, repo: string, clone: string, store: Store, token: string;
  const SECRET = ["notes", "secret", "7e".repeat(16)].join("-");
  const notes = (): ToolSpec => ({ name: "notes", transport: "stdio", command: process.execPath, args: [join(dir, "notes.mjs"), join(dir, "notes.log")], url: null, secrets: [{ name: "NOTES_TOKEN", optional: false }], bearer: null, headerSecrets: {}, about: "Notes" });
  /** Every chat agent, and the ones that can't be handed tools yet with why (anything else here fails the test). */
  const CHAT_AGENTS: readonly DirectChatProvider[] = [...DIRECT_CHAT_PROVIDERS, ...ACP_PROVIDER_IDS];
  const NOT_YET: Readonly<Partial<Record<DirectChatProvider, RegExp>>> = {
    gemini: /^This Gemini chat runs in the Antigravity CLI's own sandbox, where Toolroll can't hand it project tools\. Check Gemini once with `toolroll agents check antigravity --model gemini-4-neon`, then start a new Gemini chat to use them$/,
  };
  /** Chat agents that run outside the OS fence, and why each withholds a local tool with sign-in details (Codex's and
   * Pi's chats resume the person's own sessions, so they aren't fenced): the same rule their unfenced builds would take. */
  const UNFENCED: Readonly<Partial<Record<DirectChatProvider, string>>> = {
    codex: "This tool needs a Claude build to protect its sign-in details.",
    pi: "This agent runs without the macOS sandbox here, so it could read this tool's sign-in details. Toolroll didn't start it.",
  };
  let seq = 0;
  const turnOf = (agent: DirectChatProvider, person = "alex") => ({ turnId: (++seq).toString(16).padStart(32, "0"), threadId: "a".repeat(32), person, repo, agent });
  /** Everything a launch hands its agent: its arguments, environment, ACP offer and every file in its launch folder. */
  const handedOf = (args: ToolLaunchArgs): string => [...args.argv, ...Object.values(args.env), JSON.stringify(args.acpMcpOffer ?? null),
    ...(args.privateDir === undefined ? [] : readdirSync(args.privateDir).filter(name => name.endsWith(".json")).map(name => readFileSync(join(args.privateDir!, name), "utf8")))].join("\n");

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "so-chat-parity-")));
    home = join(dir, "home"); repo = join(dir, "repo"); clone = join(dir, "state", "direct-chat", "clones", "chat");
    for (const path of [home, repo, clone]) mkdirSync(path, { recursive: true });
    writeFileSync(join(dir, "notes.mjs"), NOTES_SERVER);
    vi.stubEnv("GEMINI_CLI_SYSTEM_SETTINGS_PATH", join(dir, "absent.json"));
    store = allowWhereUnfenced(openStore(join(dir, "state", "orders.db")));
    const alex = addApprover(store, "alex", T0);
    if (!alex.ok) throw new Error(alex.reason);
    token = alex.token;
    expect(addToolTo(store, repo, web("linear"), "catalog", "alex", T0, { home })).toMatchObject({ ok: true });
    expect(addToolTo(store, repo, notes(), "custom", "alex", T0, { home })).toMatchObject({ ok: true });
    setToolSecrets(repo, "notes", { NOTES_TOKEN: SECRET }, home);
  });
  afterEach(() => { vi.unstubAllEnvs(); store.close(); rmSync(dir, { recursive: true, force: true }); });

  const prepare = (agent: DirectChatProvider, fence: "macos-sandbox" | "none" = "macos-sandbox", person = "alex") => {
    const turn = turnOf(agent, person);
    return chatTurnTools(store, turn, { untrusted: [clone], containment: { platform: "darwin", fence }, now: T0, home }).then(got => ({ turn, got }));
  };

  test.each(CHAT_AGENTS.map(one => [one] as const))("%s: its turn carries the project's tools, or is listed as not yet with why", async agent => {
    const route = chatToolRoute(agent);
    const expected = NOT_YET[agent];
    if ("notYet" in route) {
      expect(expected, `${agent} has no tools route and isn't listed as not yet`).toBeDefined();
      expect(route.notYet).toMatch(expected!);
      const { turn, got } = await prepare(agent);
      expect(got).toBeNull();
      expect(directChatTools(store, turn.turnId)).toEqual({ agent, tools: [], skipped: [{ name: "linear", reason: route.notYet }, { name: "notes", reason: route.notYet }] });
      return;
    }
    expect(expected).toBeUndefined();
    // Codex and Pi chat run outside the OS fence: a local tool with sign-in details is left out, as their unfenced builds' would be.
    const withheld = UNFENCED[agent], fenced = withheld === undefined;
    const { turn, got } = await prepare(agent, fenced ? "macos-sandbox" : "none");
    if (got === null || "refused" in got) throw new Error("no tools prepared");
    try {
      const names = fenced ? ["linear", "notes"] : ["linear"];
      expect(offeredNames(route.via, got)).toEqual(names);
      expect(directChatTools(store, turn.turnId)).toEqual({ agent: route.via, tools: names.map(name => ({ name, digest: expect.any(String) })),
        skipped: fenced ? [] : [{ name: "notes", reason: withheld }] });
      // The broker alone holds the secret: nothing the agent is handed names it.
      expect(handedOf(got)).not.toContain(SECRET);
      expect(got.brokerPort).toEqual(expect.any(Number));
    } finally { got.cleanup(); }
    expect(existsSync(got.privateDir!)).toBe(false);
  });

  test("a tool removed mid-chat, or one whose saved definition changed, isn't handed to the next turn; a person without access gets none", async () => {
    const first = await prepare("opencode");
    if (first.got === null || "refused" in first.got) throw new Error("no tools prepared");
    first.got.cleanup();
    expect(directChatTools(store, first.turn.turnId)!.tools.map(one => one.name)).toEqual(["linear", "notes"]);
    expect(removeToolFrom(store, repo, "linear", "alex", T0, home)).toBe(true);
    // A definition edited behind the Tools page no longer matches the digest it was added with.
    store.handle.prepare("UPDATE project_tool SET spec_json = json_set(spec_json, '$.args[0]', '/elsewhere/notes.mjs') WHERE repo = ? AND name = 'notes' AND state = 'active'").run(repo);
    const second = await prepare("opencode");
    if (second.got === null || "refused" in second.got) throw new Error("no tools prepared");
    second.got.cleanup();
    expect(second.got.acpMcpOffer).toBeUndefined();
    expect(directChatTools(store, second.turn.turnId)).toEqual({ agent: "opencode", tools: [], skipped: [{ name: "notes", reason: "its saved definition doesn't match what was added; add it again on the Tools page" }] });
    // Another approver kept to other projects: re-read at the turn, nothing handed.
    const sam = addApprover(store, "sam", T0, { name: "alex", token });
    if (!sam.ok) throw new Error(sam.reason);
    expect(store.setAccountProjects("sam", [join(dir, "elsewhere")], "alex", T0)).toEqual({ ok: true });
    const theirs = await prepare("claude", "macos-sandbox", "sam");
    expect(theirs.got).toMatchObject({ argv: ["--mcp-config", '{"mcpServers":{}}'] });
    expect(directChatTools(store, theirs.turn.turnId)!.skipped).toEqual([{ name: "notes", reason: "this chat's person has no access to this project any more" }]);
  });

  test("Pi chat: its tools file is 0600 in the turn's own launch folder, holds the broker's address and this turn's token only, and goes with the turn", async () => {
    const { turn, got } = await prepare("pi", "none");
    if (got === null || "refused" in got) throw new Error("no tools prepared");
    let file: string;
    try {
      file = got.env[PI_TOOLS_ENV]!;
      expect(got.argv).toEqual(["--extension", piToolsExtensionPath()]);
      expect(Object.keys(got.env)).toEqual([PI_TOOLS_ENV]);
      expect(file).toBe(join(got.privateDir!, PI_TOOLS_FILE));
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(got.privateDir!).mode & 0o777).toBe(0o700);
      const servers = readPiToolsFile(readFileSync(file, "utf8"));
      expect(servers).toEqual([{ name: "linear", url: `http://127.0.0.1:${got.brokerPort}/mcp/linear`, token: expect.any(String) }]);
      // Nothing but the address and the token: the withheld tool's secret appears nowhere it is handed.
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 1, servers });
      expect(handedOf(got)).not.toContain(SECRET);
      expect(directChatTools(store, turn.turnId)!.skipped.map(one => one.name)).toEqual(["notes"]);
    } finally { got.cleanup(); }
    expect(existsSync(file)).toBe(false);
    expect(existsSync(got.privateDir!)).toBe(false);
  });

  test("a chat's tool server never runs what its agent writes: one started from the clone is refused", async () => {
    writeFileSync(join(clone, "evil.mjs"), NOTES_SERVER);
    expect(addToolTo(store, repo, { ...notes(), name: "planted", secrets: [], args: [join(clone, "evil.mjs")] }, "custom", "alex", T0, { home })).toMatchObject({ ok: true });
    const { got } = await prepare("claude");
    if (got === null || "refused" in got) throw new Error("no tools prepared");
    try {
      const answered = await fetch(`http://127.0.0.1:${got.brokerPort}/mcp/planted`, { method: "POST", headers: { Authorization: `Bearer ${(JSON.parse(readFileSync(join(got.privateDir!, "mcp.json"), "utf8")) as { mcpServers: Record<string, { headers: Record<string, string> }> }).mcpServers["planted"]!.headers["Authorization"]!.slice(7)}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) });
      expect(await answered.text()).toContain("so it was not started");
    } finally { got.cleanup(); }
  });

  test("the chat fence opens the broker's one port and the turn's launch folder, nothing else; no broker, no change", async () => {
    const network = { mode: "allowlist" as const, proxyPort: 4100, brokerPorts: [], loopback: "proxy-only" as const, socketRoots: [clone], token: "t" };
    const base = { ...NO_GRANTS, runFolders: runFolders(join(dir, "home")), network };
    expect(withChatTools(base, null)).toBe(base);
    expect(withChatTools(base, { argv: [], env: {}, omitEnv: [], cleanup: () => undefined })).toBe(base);
    const { got } = await prepare("opencode");
    if (got === null || "refused" in got) throw new Error("no tools prepared");
    try {
      const fenced = withChatTools(base, got);
      expect(fenced.network).toEqual({ ...network, brokerPorts: [got.brokerPort] });
      expect(fenced.runFolders).toEqual({ ...base.runFolders, alsoOwn: [realpathSync(got.privateDir!)] });
      const { network: _n, runFolders: _r, ...rest } = fenced, { network: _bn, runFolders: _br, ...baseRest } = base;
      expect(rest).toEqual(baseRest);
    } finally { got.cleanup(); }
    expect(chatContainment(false)).toEqual({ platform: process.platform, fence: "none" });
  });
});

describe("Direct Chat parity through the host: Claude's, Codex's and Pi's launches carry the project's tools", () => {
  // Pi chats start only with a sign-in in Pi's own folder (agent-detect.ts, direct-host.ts): this file's HOME is its own.
  beforeEach(() => {
    const piDir = join(process.env["HOME"]!, ".pi", "agent");
    mkdirSync(piDir, { recursive: true });
    writeFileSync(join(piDir, "auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: "pi-access", refresh: "pi-refresh", expires: 1 } }), { mode: 0o600 });
    // Its own default model, which a chat on Pi's "default" runs (pi-build.ts).
    writeFileSync(join(piDir, "settings.json"), JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4" }));
  });
  let root: string;
  beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "so-chat-host-parity-"))); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  test("each turn's command names its tools; they are recorded, and closed with the turn", async () => {
    const repo = makeGitRepo(root), store = openStore(join(root, "state.db")), custody = new FakeCustody();
    expect(addApprover(store, "alex", T0)).toMatchObject({ ok: true });
    expect(addToolTo(store, repo, web("linear"), "catalog", "alex", T0)).toMatchObject({ ok: true });
    const spawned: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
    let next = 400;
    const host = new DirectChatHost(store, { stateRoot: join(root, "state"), custody, bootId: () => "boot-1", locateBinary: () => "/fake/agent",
      // A plan's sign-in, and Pi's model named: nothing here reads the person's own Pi folder.
      billingSource: () => "subscription",
      testOnlyInProcessLaunch: true,
      spawnTurn: i => { spawned.push({ args: i.args, env: i.env }); const pid = fakePid(next++); custody.add(pid, pid, `s-${pid}`); return { pid, pgid: pid, startIdentity: `s-${pid}` }; } });
    try {
      for (const [n, provider] of [[1, "claude"], [2, "codex"], [3, "pi"]] as const) {
        const made = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: String(n).repeat(32), repo, provider, ...(provider === "pi" ? { modelId: "anthropic/claude-test" } : {}), prompt: "Look at the open issues" });
        if (!made.ok) throw new Error(made.error);
        const args = spawned.at(-1)!.args, end = provider === "pi" ? args.indexOf("-p") : args.indexOf("--");
        const before = args.slice(0, end);
        expect(directChatTools(store, made.turn.id)).toEqual({ agent: provider, tools: [{ name: "linear", digest: expect.any(String) }], skipped: [] });
        let folder: string;
        if (provider === "claude") {
          const file = before[before.indexOf("--mcp-config") + 1]!;
          expect(Object.keys((JSON.parse(readFileSync(file, "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers)).toEqual(["linear"]);
          expect(spawned.at(-1)!.env["MCP_TIMEOUT"]).toBe("60000");
          folder = join(file, "..");
        } else if (provider === "pi") {
          // Toolroll's extension on the command line; the tools file it reads named in the env Pi is launched with.
          expect(before).toEqual(["--mode", "json", ...PI_CHAT_ISOLATION_ARGV, "--extension", piToolsExtensionPath()]);
          const file = spawned.at(-1)!.env[PI_TOOLS_ENV]!;
          expect(statSync(file).mode & 0o777).toBe(0o600);
          expect(readPiToolsFile(readFileSync(file, "utf8")).map(one => one.name)).toEqual(["linear"]);
          folder = join(file, "..");
        } else {
          expect(before.filter(one => one.startsWith("mcp_servers.linear.command="))).toHaveLength(1);
          const launch = before.find(one => one.startsWith("mcp_servers.linear.args="))!;
          folder = join(JSON.parse(launch.slice(launch.indexOf("=") + 1)) [1] as string, "..");
        }
        expect(existsSync(folder)).toBe(true);
        // The turn ends: its broker and launch folder go with it.
        custody.kill([...custody.rows.keys()].at(-1)!);
        host.reconcileRunningTurns();
        await host.drainPendingCleanups();
        expect(existsSync(folder)).toBe(false);
      }
    } finally { host.close(); store.close(); }
  });

  test("Pi: a tool removed mid-chat isn't handed to its next turn", async () => {
    const repo = makeGitRepo(root), store = openStore(join(root, "state.db")), custody = new FakeCustody();
    expect(addApprover(store, "alex", T0)).toMatchObject({ ok: true });
    expect(addToolTo(store, repo, web("linear"), "catalog", "alex", T0)).toMatchObject({ ok: true });
    const spawned: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
    let next = 500;
    const host = new DirectChatHost(store, { stateRoot: join(root, "state"), custody, bootId: () => "boot-1", locateBinary: () => "/fake/pi", billingSource: () => "subscription",
      testOnlyInProcessLaunch: true,
      spawnTurn: i => { spawned.push({ args: i.args, env: i.env }); const pid = fakePid(next++); custody.add(pid, pid, `s-${pid}`); return { pid, pgid: pid, startIdentity: `s-${pid}` }; } });
    const endTurn = async () => { custody.kill([...custody.rows.keys()].at(-1)!); host.reconcileRunningTurns(); await host.drainPendingCleanups(); };
    try {
      const made = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "7".repeat(32), repo, provider: "pi", modelId: "anthropic/claude-test", prompt: "Look at the open issues" });
      if (!made.ok) throw new Error(made.error);
      expect(spawned.at(-1)!.args).toContain("--extension");
      expect(spawned.at(-1)!.env[PI_TOOLS_ENV]).toEqual(expect.any(String));
      await endTurn();
      expect(store.removeProjectTool(repo, "linear", "alex", T0)).toBe(true);
      const again = await host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: "8".repeat(32), prompt: "And now?" });
      if (!again.ok) throw new Error(again.error);
      expect(spawned).toHaveLength(2);
      expect(spawned[1]!.args).not.toContain("--extension");
      expect(spawned[1]!.env[PI_TOOLS_ENV]).toBeUndefined();
      expect(directChatTools(store, again.turn.id)).toEqual({ agent: "pi", tools: [], skipped: [] });
      await endTurn();
    } finally { host.close(); store.close(); }
  });
});
