import { describe, expect, it } from "vitest";
import type { DetectedAgent } from "./agent-detect.js";
import { dispatchReadiness, locateBinary, providersReadiness, readinessOf, type PathFacts, type ReadinessContext } from "./preflight.js";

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
  { name: "trust-refused Claude", agent: agent({ state: "unknown", how: null, signIn: "claude auth login", ready: false, next: TRUST }), ready: false, failed: ["signed-in", "set-up"], fixes: [/chmod go-w/], absent: /auth login/ },
  { name: "installed off the PATH (detected as not installed)", agent: agent({ id: "codex", name: "Codex", state: "not-installed", how: null, ready: false }), path: { resolved: null, foundElsewhere: ".local/bin" }, ready: false, failed: ["path", "signed-in", "set-up"], fixes: [/Add .*PATH/], absent: /npm install/ },
  { name: "OpenRouter with neither Codex nor a key", agent: agent({ id: "openrouter", name: "OpenRouter", state: "not-installed", how: null, ready: false }), path: missing, context: { keyUsable: false }, ready: false, failed: ["installed", "path", "signed-in", "set-up"], fixes: [/npm install -g @openai\/codex/, /keys set openrouter/] },
  { name: "Codex in API-key mode with no key", agent: agent({ id: "codex", name: "Codex", state: "signed-out", how: null, signIn: "codex login", ready: false }), context: { authMode: "api-key" }, ready: false, failed: ["signed-in"], fixes: [/keys set codex/], absent: /codex login/ },
  { name: "Codex signed out in subscription mode", agent: agent({ id: "codex", name: "Codex", state: "signed-out", how: null, signIn: "codex login", ready: false }), ready: false, failed: ["signed-in"], fixes: [/codex login/] },
  { name: "native unknown sign-in", agent: agent({ state: "unknown", how: null, signIn: "claude auth login", ready: false }), ready: false, failed: ["signed-in"], fixes: [/Check again/] },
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
  it("orders PATH before sign-in before the one-time check", () => {
    const r = readinessOf(agent({ id: "grok", name: "Grok", state: "signed-out", how: null, signIn: "grok login", ready: false }), { resolved: null, foundElsewhere: "/opt/homebrew/bin" }, { home: "/h" });
    expect(r.fixes.map(f => f.split(" ")[0])).toEqual(["Add", "Sign"]);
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
