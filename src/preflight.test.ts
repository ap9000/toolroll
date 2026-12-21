import { mkdtempSync, rmSync, writeFileSync, chmodSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { launchOf } from "./acp-attest.js";
import { register } from "./runner.js";
import { openStore } from "./store.js";
import type { DetectedAgent } from "./agent-detect.js";
import { dispatchBlock, dispatchReadiness, locateBinary, providersReadiness, readinessOf, type PathFacts, type ReadinessContext } from "./preflight.js";

const agent = (over: Partial<DetectedAgent> = {}): DetectedAgent => ({ id: "claude", name: "Claude Code", state: "signed-in", how: "Claude account", signIn: null, ready: true, next: null, ...over });
const found: PathFacts = { resolved: "/usr/local/bin/x", foundElsewhere: null };
const missing: PathFacts = { resolved: null, foundElsewhere: null };
const TRUST = "Toolroll won't run its sign-in check: the install is writable by others. Fix it: run `chmod go-w /x`, then `toolroll agents` to check again.";
const checkedGrok: ReadinessContext = { facts: { acpModels: () => ["m1"] } };

type Row = { name: string; agent: DetectedAgent; path?: PathFacts; context?: ReadinessContext; ready: boolean; failed: string[]; fixes: RegExp[]; absent?: RegExp };
const rows: Row[] = [
  { name: "ready native agent", agent: agent(), ready: true, failed: [], fixes: [] },
  { name: "checked ACP agent", agent: agent({ id: "grok", name: "Grok" }), context: checkedGrok, ready: true, failed: [], fixes: [] },
  { name: "ACP unknown sign-in with a valid check", agent: agent({ id: "cursor", name: "Cursor", state: "unknown", how: null, signIn: "cursor-agent login", ready: false }), context: { facts: { acpModels: () => ["m1"] } }, ready: true, failed: [], fixes: [] },
  { name: "ACP never checked", agent: agent({ id: "grok", name: "Grok" }), ready: false, failed: ["set-up"], fixes: [/agents check grok/] },
  { name: "ACP unknown sign-in, unchecked", agent: agent({ id: "cursor", name: "Cursor", state: "unknown", how: null, signIn: "cursor-agent login", ready: false }), ready: false, failed: ["signed-in", "set-up"], fixes: [/agents check cursor/], absent: /Check again/ },
  { name: "Pi signed in by API key only", agent: agent({ id: "pi", name: "Pi", how: "API key" }), ready: false, failed: ["signed-in"], fixes: [/pi \/login/] },
  { name: "Gemini with only GOOGLE_API_KEY", agent: agent({ id: "gemini", name: "Gemini CLI", how: "API key" }), context: { authMode: "api-key", keyUsable: false }, ready: false, failed: ["signed-in"], fixes: [/GEMINI_API_KEY/] },
  { name: "Gemini with a usable key", agent: agent({ id: "gemini", name: "Gemini CLI", how: "API key" }), context: { authMode: "api-key", keyUsable: true }, ready: true, failed: [], fixes: [] },
  { name: "trust-refused Claude: no login, no path-bearing repair", agent: agent({ state: "unknown", how: null, signIn: "claude auth login", ready: false, next: TRUST }), ready: false, failed: ["signed-in"], fixes: [/toolroll agents/], absent: /auth login|chmod|\/x/ },
  { name: "any other unreadable sign-in (e.g. exit 127): no login", agent: agent({ id: "codex", name: "Codex", state: "unknown", how: null, signIn: "codex login", ready: false, next: "The status command exited with code 127." }), ready: false, failed: ["signed-in"], fixes: [/toolroll agents/], absent: /codex login|127/ },
  { name: "Pi signed in only in a custom folder", agent: agent({ id: "pi", name: "Pi", how: "custom folder" }), ready: false, failed: ["signed-in"], fixes: [/PI_CODING_AGENT_DIR[\s\S]*pi \/login/] },
  { name: "damaged auth-mode file", agent: agent({ id: "codex", name: "Codex", how: "ChatGPT" }), context: { authMode: "unreadable" }, ready: false, failed: ["signed-in"], fixes: [/toolroll keys auth codex/] },
  { name: "installed off the PATH (detected as not installed)", agent: agent({ id: "codex", name: "Codex", state: "not-installed", how: null, ready: false }), path: { resolved: null, foundElsewhere: ".local/bin" }, ready: false, failed: ["path", "signed-in", "set-up"], fixes: [/Add .*PATH/], absent: /npm install/ },
  { name: "OpenRouter with neither Codex nor a key", agent: agent({ id: "openrouter", name: "OpenRouter", state: "not-installed", how: null, ready: false }), path: missing, context: { keyUsable: false }, ready: false, failed: ["installed", "path", "signed-in", "set-up"], fixes: [/npm install -g @openai\/codex/, /keys set openrouter/] },
  { name: "Codex in API-key mode with no key", agent: agent({ id: "codex", name: "Codex", state: "signed-out", how: null, signIn: "codex login", ready: false }), context: { authMode: "api-key" }, ready: false, failed: ["signed-in"], fixes: [/keys set codex/], absent: /codex login/ },
  { name: "Codex signed out in subscription mode", agent: agent({ id: "codex", name: "Codex", state: "signed-out", how: null, signIn: "codex login", ready: false }), ready: false, failed: ["signed-in"], fixes: [/codex login/] },
  { name: "native unknown sign-in with no diagnosis: neutral retry, no command", agent: agent({ state: "unknown", how: null, signIn: "claude auth login", ready: false }), ready: false, failed: ["signed-in"], fixes: [/again/], absent: /auth login|toolroll agents/ },
  { name: "API-key mode with an unreadable saved key", agent: agent({ id: "codex", name: "Codex", how: "API key" }), context: { authMode: "api-key", keyUsable: false }, ready: false, failed: ["signed-in"], fixes: [/keys set codex/] },
  { name: "OpenRouter with Codex but no usable key", agent: agent({ id: "openrouter", name: "OpenRouter", how: "API key" }), context: { keyUsable: false }, ready: false, failed: ["signed-in"], fixes: [/keys set openrouter/] },
  { name: "not installed anywhere", agent: agent({ state: "not-installed", how: null, ready: false }), path: missing, ready: false, failed: ["installed", "path", "signed-in", "set-up"], fixes: [/npm install -g @anthropic-ai\/claude-code/] },
];

describe("readinessOf", () => {
  it.each(rows)("$name", row => {
    const result = readinessOf(row.agent, row.path ?? found, row.context ?? { home: "/h" });
    expect(result.ready).toBe(row.ready);
    expect(result.checks.filter(c => !c.ok).map(c => c.id).sort()).toEqual([...row.failed].sort());
    expect(result.fixes.length === 0).toBe(row.ready);
    row.fixes.forEach((pattern, index) => expect(result.fixes[index]).toMatch(pattern));
    if (row.absent !== undefined) expect(result.fixes.join("\n")).not.toMatch(row.absent);
    expect(new Set(result.fixes).size).toBe(result.fixes.length);
  });
  it("orders the PATH fix before the sign-in, and a signed-out ACP agent's check waits for its sign-in", () => {
    const r = readinessOf(agent({ id: "grok", name: "Grok", state: "signed-out", how: null, signIn: "grok login", ready: false }), { resolved: null, foundElsewhere: "/opt/homebrew/bin" }, { home: "/h" });
    expect(r.fixes).toHaveLength(2);
    expect(r.fixes[0]).toContain("/opt/homebrew/bin");
    expect(r.fixes[1]).toContain("grok login");
  });
  it("never shows a raw folder outside home", () => {
    const r = readinessOf(agent(), { resolved: null, foundElsewhere: "/mnt/private/team/node" }, { home: "/h" });
    expect(r.fixes.join("\n")).not.toContain("/mnt/private");
  });
});

describe("locateBinary", () => {
  const exec = (files: string[]) => (file: string) => files.includes(file);
  it("finds on PATH, then in known folders not already on it, never elsewhere", () => {
    expect(locateBinary("claude", { PATH: "/a:/b" }, "/h", exec(["/b/claude"]))).toEqual({ resolved: "/b/claude", foundElsewhere: null });
    expect(locateBinary("claude", { PATH: "/a" }, "/h", exec(["/h/.bun/bin/claude"]))).toEqual({ resolved: null, foundElsewhere: "/h/.bun/bin" });
    expect(locateBinary("claude", { PATH: "/a", NVM_BIN: "/mnt/x/bin" }, "/h", exec(["/mnt/x/bin/claude"])).foundElsewhere).toBe("nvm's active Node folder");
    expect(locateBinary("claude", { PATH: "/a" }, "/h", exec(["/elsewhere/claude"]))).toEqual({ resolved: null, foundElsewhere: null });
  });
});

describe("providersReadiness and dispatchReadiness", () => {
  const detect = async () => ({ agents: [agent({ state: "signed-out", ready: false, signIn: "claude auth login" })] });
  const options = { env: { PATH: "/a", HOME: "/h" }, home: "/h", detect, isExecutable: (f: string) => f === "/a/claude", authMode: () => "subscription" as const };
  it("reports not ready with fixes, and unknown agents as not ready", async () => {
    const result = await dispatchReadiness("claude", options);
    expect(result).toMatchObject({ ready: false });
    expect(result.ready === false && result.fixes[0]).toMatch(/claude auth login/);
    expect((await providersReadiness(options))[0]?.provider).toBe("claude");
    expect(await dispatchReadiness("nope", options)).toMatchObject({ ready: false });
  });
});

describe("dispatchBlock blocks only on a definite answer", () => {
  const base = { env: { PATH: "/a", HOME: "/h" }, home: "/h", isExecutable: (f: string) => f === "/a/claude", authMode: () => "subscription" as const };
  const using = (a: Partial<DetectedAgent>, extra: object = {}) => ({ ...base, ...extra, detect: async () => ({ agents: [agent(a)] }) });
  it("blocks signed out with the exact fix, and not installed", async () => {
    const out = await dispatchBlock("claude", using({ state: "signed-out", ready: false, signIn: "claude auth login" }, { home: "/h1" }));
    expect(out?.definite).toBe("sign-in");
    expect(out?.fixes.join()).toMatch(/claude auth login/);
    expect((await dispatchBlock("claude", using({ state: "not-installed", ready: false }, { home: "/h2", isExecutable: () => false })))?.definite).toBe("not-installed");
  });
  it("proceeds on unknown, an error, a timeout, and a ready agent", async () => {
    expect(await dispatchBlock("claude", using({ state: "unknown", how: null, ready: false, next: "x" }, { home: "/h3" }))).toBeNull();
    expect(await dispatchBlock("claude", { ...base, home: "/h4", detect: async () => { throw new Error("boom"); } })).toBeNull();
    expect(await dispatchBlock("claude", { ...base, home: "/h5", timeoutMs: 20, detect: () => new Promise(() => {}) })).toBeNull();
    expect(await dispatchBlock("claude", using({}, { home: "/h6" }))).toBeNull();
  });
});

describe("an ACP agent's check counts only on this computer's runner", () => {
  it("another runner's passing check never makes it ready", async () => {
    const dir = mkdtempSync(join(tmpdir(), "preflight-acp-"));
    const store = openStore(":memory:");
    try {
      const agy = join(dir, "agy");
      writeFileSync(agy, "#!/bin/sh\necho v1\n");
      chmodSync(agy, 0o755);
      const launch = launchOf(realpathSync(agy), dir);
      if ("problem" in launch) throw new Error(launch.problem);
      const T0 = new Date("2026-12-01T09:00:00.000Z");
      register(store, { name: "remote-mac", host: "other-mac.example.invalid", capacity: 2, repos: ["/repo"], now: T0, newToken: () => "tok-remote" });
      store.recordAcpAttestation({ provider: "antigravity", runner: "remote-mac", launch, agent: { name: "Antigravity", version: "1.5" }, cliVersion: "1.5",
        models: ["gemini-4-neon-high"], checks: ["session-ok", "session-stop"], recordedBy: "test" }, T0);
      const detect = async () => ({ agents: [agent({ id: "antigravity", name: "Antigravity", state: "unknown", how: null, signIn: "agy acp --login", ready: false })] });
      const options = { env: { PATH: dir, HOME: dir }, home: dir, store, detect, isExecutable: (f: string) => f === agy };
      const [only] = await providersReadiness(options);
      expect(only?.ready).toBe(false);
      expect(only?.checks.find(one => one.id === "set-up")?.ok).toBe(false);
      // Unrelated facts a caller supplies keep the store's check rule.
      const [withFacts] = await providersReadiness({ ...options, facts: { geminiLocalServices: true } });
      expect(withFacts?.ready).toBe(false);
      // Nor does a models list the caller supplies itself: the local-check gate still applies.
      const [ownModels] = await providersReadiness({ ...options, facts: { acpModels: () => ["gemini-4-neon-high"] } });
      expect(ownModels?.ready).toBe(false);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
