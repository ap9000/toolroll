import { describe, expect, it } from "vitest";
import type { DetectedAgent } from "./agent-detect.js";
import { dispatchReadiness, locateBinary, providersReadiness, readinessOf } from "./preflight.js";

const agent = (over: Partial<DetectedAgent> = {}): DetectedAgent => ({ id: "claude", name: "Claude Code", state: "signed-in", how: "Claude account", signIn: null, ready: true, next: null, ...over });
const onPath = { resolved: "/usr/local/bin/claude", foundElsewhere: null };

describe("readinessOf", () => {
  it("ready agent has no fixes", () => {
    const r = readinessOf(agent(), onPath);
    expect(r.ready).toBe(true);
    expect(r.fixes).toEqual([]);
    expect(r.checks.map(c => c.id)).toEqual(["installed", "path", "signed-in", "set-up"]);
  });
  it("not installed puts the install fix first, once", () => {
    const r = readinessOf(agent({ state: "not-installed", ready: false, signIn: null }), { resolved: null, foundElsewhere: null });
    expect(r.ready).toBe(false);
    expect(r.fixes).toEqual(["Install Claude Code: run `npm install -g @anthropic-ai/claude-code`."]);
  });
  it("off PATH but found in a known folder names the folder", () => {
    const r = readinessOf(agent(), { resolved: null, foundElsewhere: "/Users/a/.local/bin" }, "/Users/a");
    expect(r.ready).toBe(false);
    expect(r.checks.find(c => c.id === "path")?.detail).toContain("~/.local/bin");
    expect(r.fixes).toEqual(["Add ~/.local/bin to the PATH Toolroll runs with, then restart Toolroll."]);
  });
  it("signed out gives the sign-in command", () => {
    const r = readinessOf(agent({ state: "signed-out", ready: false, signIn: "claude auth login" }), onPath);
    expect(r.fixes).toEqual(["Sign in: run `claude auth login`."]);
  });
  it("unknown is never ready", () => {
    const r = readinessOf(agent({ state: "unknown", ready: false }), onPath);
    expect(r.ready).toBe(false);
    expect(r.checks.find(c => c.id === "signed-in")?.detail).toContain("Couldn't tell");
    expect(r.fixes[0]).toMatch(/^Check again/);
  });
  it("an ACP agent still needing its one-time check gets the set-up fix", () => {
    const r = readinessOf(agent({ id: "grok", name: "Grok", ready: false, next: "Check it once first." }), { resolved: "/x/grok", foundElsewhere: null });
    expect(r.ready).toBe(false);
    expect(r.fixes).toEqual(["Check it once: run `toolroll agents check grok --model <model>`."]);
  });
  it("orders install, PATH, sign in, set up", () => {
    const r = readinessOf(agent({ id: "grok", name: "Grok", state: "signed-out", ready: false, signIn: "grok login", next: "Check it once first." }), { resolved: null, foundElsewhere: "/opt/homebrew/bin" });
    expect(r.fixes.map(f => f.split(" ")[0])).toEqual(["Add", "Sign", "Check"]);
    expect(new Set(r.fixes).size).toBe(r.fixes.length);
  });
  it("a routing choice alone does not block", () => {
    expect(readinessOf(agent({ ready: false, next: "To give it tasks, choose it in Settings → Models." }), onPath).ready).toBe(true);
  });
});

describe("locateBinary and dispatch", () => {
  const exec = (files: string[]) => (file: string) => files.includes(file);
  it("finds on PATH, then in known folders, never elsewhere", () => {
    expect(locateBinary("claude", { PATH: "/a:/b" }, "/h", exec(["/b/claude"]))).toEqual({ resolved: "/b/claude", foundElsewhere: null });
    expect(locateBinary("claude", { PATH: "/a" }, "/h", exec(["/h/.bun/bin/claude"]))).toEqual({ resolved: null, foundElsewhere: "/h/.bun/bin" });
    expect(locateBinary("claude", { PATH: "/a", NVM_BIN: "/h/.nvm/versions/node/v1/bin" }, "/h", exec(["/h/.nvm/versions/node/v1/bin/claude"])).foundElsewhere).toBe("/h/.nvm/versions/node/v1/bin");
    expect(locateBinary("claude", { PATH: "/a" }, "/h", exec(["/elsewhere/claude"]))).toEqual({ resolved: null, foundElsewhere: null });
  });
  it("dispatchReadiness reports not-ready with fixes", async () => {
    const detect = async () => ({ agents: [agent({ state: "signed-out", ready: false, signIn: "claude auth login" })] });
    const options = { env: { PATH: "/a" }, home: "/h", detect, isExecutable: (f: string) => f === "/a/claude" };
    expect(await dispatchReadiness("claude", options)).toEqual({ ready: false, message: "Claude Code isn't ready: Not signed in.", fixes: ["Sign in: run `claude auth login`."] });
    expect((await providersReadiness(options))[0]?.provider).toBe("claude");
    expect(await dispatchReadiness("nope", options)).toMatchObject({ ready: false });
  });
});
