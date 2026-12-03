/** Which credential a Claude or Codex Direct Chat turn runs on (chat-credential.ts), through the host's own default path
 * (no billing-source seam): saved keys and sign-in helpers in the CLI's configuration or the project's refuse a plan
 * chat; a plan the CLI can't prove live refuses; an API-key mode hands exactly the managed key to exactly that turn and
 * admits it priced on that key's identity; and configuration changed before the spawn stops it. Stand-in CLIs only. */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fakePid } from "../../test/fake-pid.js";
import { credentialKeyOf } from "../converse.js";
import { saveProviderKey, setAuthMode } from "../keys.js";
import { livePlanLogin } from "../plan-login.js";
import { openStore, type Store } from "../store.js";
import { FakeCustody, GIT_TEST_ENV, cleanTempDirs, makeGitRepo, mkTempDir } from "./_test-kit.js";
import { type PlanLoginProof } from "./chat-credential.js";
import { DirectChatHost } from "./direct-host.js";

const T0 = new Date("2026-12-02T12:00:00.000Z");
const hex = (c: string) => c.repeat(32);
const ANTHROPIC_KEY = "sk-ant-api03-test-0000000000000000000000";
const OPENAI_KEY = "sk-proj-test-11111111111111111111111111";
const dirs: string[] = [];
let home: string;

beforeEach(() => {
  home = mkTempDir(dirs, "dc-cred-home-");
  vi.stubEnv("HOME", home);
  for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY"]) vi.stubEnv(name, "");
});
afterEach(() => { vi.unstubAllEnvs(); cleanTempDirs(dirs); });

function world() {
  const root = mkTempDir(dirs, "dc-cred-"), repo = makeGitRepo(root), store = openStore(join(root, "state.db"));
  const at = "2026-11-01T00:00:00.000Z";
  store.handle.prepare("INSERT INTO model_seen (source, id, name, input_usd, output_usd, context, tools, released_at, first_seen_at, last_seen_at) VALUES ('claude', 'opus', 'Opus', 15, 75, 0, 1, ?, ?, ?)").run(at, at, at);
  return { root, repo, store };
}

/** A host on its default billing path; `binary` is the CLI it finds, `planLogin` its live proof (none by default). */
function hostOf(store: Store, root: string, options: { binary?: string; planLogin?: PlanLoginProof; billingSource?: () => "subscription" } = {}) {
  const custody = new FakeCustody(), spawned: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
  let pid = 900;
  const host = new DirectChatHost(store, { testOnlyInProcessLaunch: true,
    stateRoot: join(root, "state"), custody, bootId: () => "boot-1", locateBinary: () => options.binary ?? "/fake/agent", now: () => T0,
    ...(options.planLogin === undefined ? {} : { planLogin: options.planLogin }), ...(options.billingSource === undefined ? {} : { billingSource: options.billingSource }),
    spawnTurn: input => {
      spawned.push({ args: input.args, env: input.env });
      mkdirSync(dirname(input.logPath), { recursive: true }); writeFileSync(input.logPath, "", { mode: 0o600 });
      const id = fakePid(pid++); custody.add(id, id, `s-${id}`); return { pid: id, pgid: id, startIdentity: `s-${id}` };
    },
  });
  return { host, spawned };
}

const write = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const start = (host: DirectChatHost, repo: string, provider: "claude" | "codex", id: string) =>
  host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex(id), repo, provider, modelId: provider === "claude" ? "opus" : "gpt-6-astra", prompt: "Fix the header" });
const counts = (store: Store) => ({
  threads: Number(store.handle.prepare("SELECT COUNT(*) AS n FROM direct_chat_thread").get()!["n"]),
  turns: Number(store.handle.prepare("SELECT COUNT(*) AS n FROM direct_chat_turn").get()!["n"]),
  charges: Number(store.handle.prepare("SELECT COUNT(*) AS n FROM direct_chat_spend").get()!["n"]),
});

/** A stand-in CLI that answers its sign-in status as given, for the live proof (`claude auth status --json`, `codex login status`). */
function standIn(name: string, said: string): string {
  const bin = join(mkTempDir(dirs, "dc-cred-bin-"), name);
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' '${said.replace(/'/g, "'\\''")}'\n`);
  chmodSync(bin, 0o755);
  return bin;
}

describe("a plan chat refuses saved keys and sign-in helpers the launch would load", () => {
  test.each([
    ["Claude's own settings name an API key helper", "claude", () => write(join(home, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: "/usr/local/bin/print-key" })), /your Claude settings set how Claude signs in \(apiKeyHelper\)/],
    ["Claude's own settings carry a key in their env block", "claude", () => write(join(home, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-ant-x" } })), /\(env\.ANTHROPIC_API_KEY\)/],
    ["the project's Claude settings name a helper", "claude", (repo: string) => {
      write(join(repo, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: "./key.sh" }));
      execFileSync("git", ["-C", repo, "add", "-f", ".claude/settings.json"], { env: GIT_TEST_ENV });
      execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "settings"], { env: GIT_TEST_ENV });
    }, /this project's Claude settings set how Claude signs in \(apiKeyHelper\)/],
    ["Codex's saved sign-in holds an API key", "codex", () => write(join(home, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-proj-saved", tokens: null })), /Codex's saved sign-in holds an API key/],
    ["Codex is set to prefer its API key", "codex", () => write(join(home, ".codex", "config.toml"), 'preferred_auth_method = "apikey"\n'), /your Codex settings set how Codex signs in \(preferred_auth_method\)/],
    ["Codex runs on another provider through its selected profile", "codex", () => write(join(home, ".codex", "config.toml"), 'profile = "work"\n[profiles.work]\nmodel_provider = "azure"\n[model_providers.azure]\nenv_key = "AZURE_KEY"\n'), /\(model_provider\)/],
  ] as const)("%s: refused before anything is made, in plain words", async (_name, provider, arrange: (repo: string) => void, words) => {
    const { root, repo, store } = world();
    arrange(repo);
    const { host, spawned } = hostOf(store, root);
    try {
      const made = await start(host, repo, provider, "1");
      expect(made).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(words) });
      if (!made.ok) expect(made.error).toMatch(/Nothing was started\.$/);
      expect(spawned).toEqual([]);
      expect(counts(store)).toEqual({ threads: 0, turns: 0, charges: 0 });
    } finally { host.close(); store.close(); }
  });

  test("Claude forced to its claude.ai login, a Codex profile that isn't selected, or OpenAI's own provider, is no reason to refuse", async () => {
    const { root, repo, store } = world();
    write(join(home, ".claude", "settings.json"), JSON.stringify({ forceLoginMethod: "claudeai", model: "opus" }));
    const { host, spawned } = hostOf(store, root);
    try {
      expect((await start(host, repo, "claude", "d")).ok).toBe(true);
      expect(spawned).toHaveLength(1);
      write(join(home, ".claude", "settings.json"), JSON.stringify({ forceLoginMethod: "console" }));
      expect(await start(host, repo, "claude", "e")).toMatchObject({ ok: false, error: expect.stringMatching(/\(forceLoginMethod\)/) });
    } finally { host.close(); store.close(); }
  });

  test("a profile that isn't selected, or OpenAI's own provider, is no reason to refuse", async () => {
    const { root, repo, store } = world();
    write(join(home, ".codex", "config.toml"), 'model_provider = "openai"\n[profiles.other]\nmodel_provider = "openrouter"\n[model_providers.openrouter]\nenv_key = "OPENROUTER_API_KEY"\n');
    write(join(home, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: "x" } }));
    const { host, spawned } = hostOf(store, root);
    try {
      const made = await start(host, repo, "codex", "2");
      expect(made.ok).toBe(true);
      expect(spawned).toHaveLength(1);
      expect(counts(store).charges).toBe(0);
    } finally { host.close(); store.close(); }
  });
});

describe("what Toolroll can't read exactly refuses: never counted as no settings", () => {
  const refused = async (provider: "claude" | "codex", words: RegExp, id: string) => {
    const { root, repo, store } = world();
    const { host, spawned } = hostOf(store, root);
    try {
      expect(await start(host, repo, provider, id)).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(words) });
      expect(spawned).toEqual([]);
      expect(counts(store)).toEqual({ threads: 0, turns: 0, charges: 0 });
    } finally { host.close(); store.close(); }
  };

  test.each([
    ["a dotted key naming OpenAI's provider", 'model_providers.openai = { env_key = "MY_KEY" }\n', /a dotted key/],
    ["a dotted provider address under a profile", 'profile = "x"\n[profiles.x]\nmodel_providers.y.base_url = "http://proxy.example"\n', /a dotted key/],
    ["an inline table for OpenAI's provider", '[model_providers]\nopenai = { base_url = "http://proxy.example" }\n', /an inline table/],
    ["a dotted table name with spaces", '[ model_providers . openai ]\nenv_key = "MY_KEY"\n', /model_providers\.openai\.env_key/],
    ["an array of provider tables", '[[model_providers]]\nname = "x"\n', /an array of tables/],
    ["a multi-line string beside a provider", 'notes = """\nmodel_provider = "azure"\n"""\n', /a multi-line string/],
    ["an escaped login method", 'forced_login_method = "\\u0061pi"\n', /an escaped string/],
    ["a provider address for OpenAI's own", 'openai_base_url = "http://proxy.example"\n', /\(openai_base_url\)/],
    // Codex compares provider ids exactly: "OpenAI" isn't the built-in "openai".
    ["a provider spelled with other capitals", 'model_provider = "OpenAI"\n[model_providers.OpenAI]\nbase_url = "http://proxy.example"\n', /model_provider/],
    // An escaped quoted key spells a sign-in setting the plain reader can't see: never skipped.
    ["an escaped quoted key", '"model\\u005fprovider" = "azure"\n', /a line it can't read/],
    ["an escaped quoted table name", '["model\\u005fproviders".openai]\nenv_key = "MY_KEY"\n', /a table name/],
  ])("Codex config with %s", async (_name, toml, words) => {
    write(join(home, ".codex", "config.toml"), toml);
    await refused("codex", words, "1");
  });

  test("an unreadable settings or config file refuses, Claude's and Codex's", async () => {
    if (userInfo().uid === 0) return; // root reads a mode-000 file
    write(join(home, ".claude", "settings.json"), "{}");
    chmodSync(join(home, ".claude", "settings.json"), 0o000);
    await refused("claude", /couldn't read your Claude settings/, "2");
    write(join(home, ".codex", "config.toml"), 'model = "gpt-6-astra"\n');
    chmodSync(join(home, ".codex", "config.toml"), 0o000);
    await refused("codex", /couldn't check your Codex settings \(Toolroll can't read it\)/, "3");
  });

  test("a file over the limit refuses, never checked in part", async () => {
    write(join(home, ".codex", "config.toml"), `${"# padding\n".repeat(220_000)}model_provider = "azure"\n`);
    await refused("codex", /couldn't check your Codex settings \(it is larger than Toolroll will check\)/, "4");
    write(join(home, ".codex", "config.toml"), "");
    write(join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { id_token: "x".repeat(2_100_000) }, OPENAI_API_KEY: "sk-proj-at-the-end" }));
    await refused("codex", /couldn't check Codex's saved sign-in \(it is larger than Toolroll will check\)/, "5");
  });

  const NEW_ENV = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_SKIP_FOUNDRY_AUTH", "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_FOUNDRY_BASE_URL",
    "ANTHROPIC_FOUNDRY_RESOURCE", "AWS_SHARED_CREDENTIALS_FILE", "AWS_CONFIG_FILE", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_ROLE_ARN", "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN", "GOOGLE_CLOUD_QUOTA_PROJECT", "CLOUDSDK_CONFIG", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"];
  test.each(NEW_ENV)("Claude settings whose env block sets %s refuse a plan chat", async name => {
    write(join(home, ".claude", "settings.json"), JSON.stringify({ env: { [name]: "x", EDITOR: "vim" } }));
    await refused("claude", new RegExp(`\\(env\\.${name}\\)`), "6");
  });

  test.each(["awsAuthRefresh", "awsCredentialExport"])("Claude settings with %s refuse a plan chat", async name => {
    write(join(home, ".claude", "settings.json"), JSON.stringify({ [name]: "aws sso login" }));
    await refused("claude", new RegExp(`\\(${name}\\)`), "7");
  });

  test("an env block of the person's own variables is no reason to refuse", async () => {
    write(join(home, ".claude", "settings.json"), JSON.stringify({ env: { EDITOR: "vim", NODE_OPTIONS: "--max-old-space-size=4096", DISABLE_TELEMETRY: "1", MY_PROJECT_ROOT: "/work" } }));
    write(join(home, ".codex", "config.toml"), 'model = "gpt-6-astra"\n[shell_environment_policy]\ninherit = "core"\nexclude = [\n  "AWS_*",\n]\n[mcp_servers.docs]\ncommand = "docs-mcp"\nenv = { DOCS_HOME = "/docs" }\n');
    const { root, repo, store } = world();
    const { host, spawned } = hostOf(store, root);
    try {
      expect((await start(host, repo, "claude", "8")).ok).toBe(true);
      expect((await start(host, repo, "codex", "9")).ok).toBe(true);
      expect(spawned).toHaveLength(2);
    } finally { host.close(); store.close(); }
  });
});

describe("a plan chat runs only on a plan its CLI proves, live", () => {
  test.each([
    ["Claude on a console key", "claude", JSON.stringify({ loggedIn: true, authMethod: "console", apiProvider: "firstParty" }), / \(it's signed in another way\), so this chat wasn't started\. Sign in with your plan \(run `claude`, then \/login\)/],
    ["Claude signed out", "claude", JSON.stringify({ loggedIn: false }), /couldn't confirm Claude is signed in to a plan here, so/],
    ["Codex on an API key", "codex", "Logged in using an API key - sk-proj-***", /couldn't confirm Codex is signed in to a plan here \(it's signed in another way\).*run `codex login`/],
  ] as const)("%s: refused", async (_name, provider, said, words) => {
    const { root, repo, store } = world();
    const { host, spawned } = hostOf(store, root, { binary: standIn(provider, said), planLogin: livePlanLogin });
    try {
      expect(await start(host, repo, provider, "3")).toMatchObject({ ok: false, error: expect.stringMatching(words) });
      expect(spawned).toEqual([]);
      expect(counts(store)).toEqual({ threads: 0, turns: 0, charges: 0 });
    } finally { host.close(); store.close(); }
  });

  test("the live proof runs in the turn's own clone, so it sees the project's Claude settings as the turn will", async () => {
    const { root, repo, store } = world();
    write(join(repo, ".claude", "settings.json"), JSON.stringify({ model: "opus" }));
    execFileSync("git", ["-C", repo, "add", "-f", ".claude/settings.json"], { env: GIT_TEST_ENV });
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "settings"], { env: GIT_TEST_ENV });
    // A stand-in that is on a plan only where it finds the project's settings, and signed out anywhere else.
    const bin = join(mkTempDir(dirs, "dc-cred-bin-"), "claude");
    writeFileSync(bin, `#!/bin/sh\nif [ -f .claude/settings.json ]; then printf '%s\\n' '${JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "pro" })}'; else printf '%s\\n' '{"loggedIn":false}'; fi\n`);
    chmodSync(bin, 0o755);
    const { host, spawned } = hostOf(store, root, { binary: bin, planLogin: livePlanLogin });
    try {
      const made = await start(host, repo, "claude", "f");
      if (!made.ok) throw new Error(made.error);
      expect(spawned).toHaveLength(1);
    } finally { host.close(); store.close(); }
  });

  test("a plan the CLI proves chats as before: no charge, no key in its environment", async () => {
    const { root, repo, store } = world();
    const { host, spawned } = hostOf(store, root, { binary: standIn("claude", JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" })), planLogin: livePlanLogin });
    try {
      const made = await start(host, repo, "claude", "4");
      expect(made.ok).toBe(true);
      expect(counts(store).charges).toBe(0);
      expect(Object.keys(spawned[0]!.env).filter(name => /API_KEY|AUTH_TOKEN/.test(name))).toEqual([]);
    } finally { host.close(); store.close(); }
  });
});

describe("an API-key mode chat runs on exactly the managed key, priced on its identity", () => {
  test("Claude: the stored key goes to that turn alone, under its one variable, capped and charged on the lead's identity for that key", async () => {
    const { root, repo, store } = world();
    setAuthMode("claude", "api-key", home);
    const { host, spawned } = hostOf(store, root);
    try {
      // No key saved: refused, nothing made.
      expect(await start(host, repo, "claude", "5")).toMatchObject({ ok: false, error: expect.stringMatching(/set to its API key in Settings → Agents, and no key is saved/) });
      saveProviderKey("claude", ANTHROPIC_KEY, home);
      // Under a hard budget the turn carries what is left of it as its cap.
      store.setBudget({ scope: "person", key: "alex", limitMicrousd: 50_000_000, hardStop: true }, "alex", T0);
      const made = await start(host, repo, "claude", "6");
      if (!made.ok) throw new Error(made.error);
      expect(spawned[0]!.env["ANTHROPIC_API_KEY"]).toBe(ANTHROPIC_KEY);
      expect(spawned[0]!.args).toEqual(expect.arrayContaining(["--max-budget-usd", "50.000000"]));
      expect(spawned[0]!.args).not.toContain(ANTHROPIC_KEY);
      expect(store.handle.prepare("SELECT source, trust, ledger_provider, credential_key FROM direct_chat_spend WHERE turn_id = ?").get(made.turn.id))
        .toEqual({ source: "api-key", trust: "priced", ledger_provider: "claude", credential_key: credentialKeyOf("anthropic-api", ANTHROPIC_KEY) });
      // A sign-in helper beside the key would bill another account: refused.
      write(join(home, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: "/bin/echo" }));
      expect(await start(host, repo, "claude", "7")).toMatchObject({ ok: false, error: expect.stringMatching(/set to its API key in Settings → Agents, but your Claude settings set how Claude signs in/) });
    } finally { host.close(); store.close(); }
  });

  test("Claude: the environment's key when none is stored; Codex isn't handed a key where it would run outside the sandbox", async () => {
    const { root, repo, store } = world();
    setAuthMode("claude", "api-key", home);
    setAuthMode("codex", "api-key", home);
    vi.stubEnv("ANTHROPIC_API_KEY", ANTHROPIC_KEY);
    vi.stubEnv("OPENAI_API_KEY", OPENAI_KEY);
    const { host, spawned } = hostOf(store, root);
    try {
      const made = await start(host, repo, "claude", "8");
      if (!made.ok) throw new Error(made.error);
      expect(spawned[0]!.env["ANTHROPIC_API_KEY"]).toBe(ANTHROPIC_KEY);
      expect(store.handle.prepare("SELECT source, ledger_provider FROM direct_chat_spend WHERE turn_id = ?").get(made.turn.id)).toEqual({ source: "api-key", ledger_provider: "claude" });
      // Handed its own command (this spawnTurn seam), Codex would run without Toolroll's fence: no key (chat-turn.test.ts
      // has its fenced turn, which gets one).
      expect(await start(host, repo, "codex", "c")).toMatchObject({ ok: false, error: expect.stringMatching(/Codex would run outside Toolroll's sandbox here, where its API key isn't handed to it/) });
      expect(spawned).toHaveLength(1);
    } finally { host.close(); store.close(); }
  });

  test("a damaged auth-mode file refuses: never read as the plan", async () => {
    const { root, repo, store } = world();
    write(join(home, ".toolroll", "keys", "claude.auth"), "subscriptoin");
    const { host } = hostOf(store, root);
    try {
      expect(await start(host, repo, "claude", "9")).toMatchObject({ ok: false, error: expect.stringMatching(/can't tell how Claude chats would be paid for/) });
    } finally { host.close(); store.close(); }
  });
});

test("configuration changed after the credential was established and before the spawn stops the turn", async () => {
  const { root, repo, store } = world();
  let swap: (() => void) | null = null;
  // The billing seam here is only a hook between the credential's check and the spawn; it says what the check said.
  const { host, spawned } = hostOf(store, root, { billingSource: () => { swap?.(); return "subscription"; } });
  try {
    const made = await start(host, repo, "claude", "a");
    if (!made.ok) throw new Error(made.error);
    const turnDone = store.handle.prepare("UPDATE direct_chat_turn SET status = 'completed', finished_at = ? WHERE id = ?");
    turnDone.run(T0.toISOString(), made.turn.id);
    swap = () => write(join(home, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: "/bin/echo" }));
    const again = await host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: hex("b"), prompt: "Again" });
    expect(again).toMatchObject({ ok: false, error: expect.stringMatching(/your Claude settings set how Claude signs in/) });
    expect(spawned).toHaveLength(1);
  } finally { host.close(); store.close(); }
});
