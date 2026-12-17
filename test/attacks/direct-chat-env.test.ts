/**
 * Attack: read the server's secrets from inside a Direct Chat. The chat's agent (and every command it runs) used to
 * start with Toolroll's whole environment minus a short denylist, so a provider API key, a database URL or any token
 * the server was started with reached it. Guard: an allowlisted environment (direct-chat.ts buildSanitizedChildEnv,
 * over the plain settings every agent launch keeps, agent-fence.ts plainAgentEnv): home and temp, and where the
 * provider's own CLI keeps its sign-in; nothing else.
 */
import { NO_OS_FENCE } from "../inside-fence.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { buildSanitizedChildEnv, DIRECT_CHAT_PROVIDERS } from "../../src/agent-thread/direct-host.js";
import { attackChatWorld } from "../direct-chat-attack-world.js";
import { useScratch } from "./harness.js";

/** Secrets a server is commonly started with: provider keys, tokens, Toolroll's own settings, a database address. */
const SECRETS: Record<string, string> = {
  ANTHROPIC_API_KEY: "sk-ant-planted", OPENAI_API_KEY: "sk-planted", GEMINI_API_KEY: "gem-planted", OPENROUTER_API_KEY: "or-planted",
  GH_TOKEN: "ghp_planted", GITHUB_TOKEN: "gho_planted", AWS_SECRET_ACCESS_KEY: "aws-planted", DATABASE_URL: "postgres://u:p@db/x",
  TOOLROLL_SESSION_SECRET: "tr-planted", STRIPE_SECRET_KEY: "sk_live_planted", SSH_AUTH_SOCK: "/tmp/agent.sock", NODE_OPTIONS: "--title=planted-node-options",
  GIT_CONFIG_PARAMETERS: "'core.hookspath'='/tmp/hooks'", SOME_CUSTOM_SECRET: "custom-planted",
};
const ALLOWED = new Set(["PATH", "LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "TERM", "TZ", "USER", "LOGNAME", "SHELL", "COLORTERM",
  "HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GIT_TERMINAL_PROMPT"]);
/** What a launched turn adds: its commit identity (git-identity.ts), never a secret. */
const TURN_ADDS = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];

describe("attack: the server's secrets reaching a Direct Chat agent", () => {
  test.each(DIRECT_CHAT_PROVIDERS)("%s: only the allowlist, whatever the server was started with", provider => {
    const env = buildSanitizedChildEnv(provider, { PATH: "/usr/bin", HOME: "/synthetic-home", TMPDIR: "/tmp/x", LANG: "C", CLAUDE_CONFIG_DIR: "/c", CODEX_HOME: "/x", ...SECRETS });
    for (const name of Object.keys(env)) expect(ALLOWED.has(name), name).toBe(true);
    for (const [name, value] of Object.entries(SECRETS)) {
      expect(env[name], name).toBeUndefined();
      expect(Object.values(env).join("\n")).not.toContain(value);
    }
    // Each CLI's own sign-in location, and only its own.
    expect(env["CLAUDE_CONFIG_DIR"]).toBe(provider === "claude" ? "/c" : undefined);
    expect(env["CODEX_HOME"]).toBe(provider === "codex" ? "/x" : undefined);
  });

  const scratch = useScratch("direct-chat-env");
  test.skipIf(NO_OS_FENCE).each(["claude", "codex"] as const)("%s: the real child gets only its environment, with secrets planted in the host", async provider => {
    const w = attackChatWorld(scratch());
    try {
      for (const [name, value] of Object.entries(SECRETS)) vi.stubEnv(name, value);
      const made = await w.start(provider, "1", { env: true });
      if (!made.ok) throw new Error(made.error);
      expect((await w.settle(made.thread.id, made.turn.id)).status).toBe("completed");
      const env = JSON.parse(readFileSync(join(made.thread.clonePath, "environment.json"), "utf8")) as Record<string, string>;
      for (const value of Object.values(SECRETS)) expect(Object.values(env).join("\n"), provider).not.toContain(value);
      expect(env["GIT_CONFIG_PARAMETERS"] ?? "", "only the fence's own git setting").not.toContain("hookspath");
      expect([env["GIT_AUTHOR_EMAIL"], env["GIT_COMMITTER_EMAIL"]]).toEqual(["direct-chat@toolroll.local", "direct-chat@toolroll.local"]);
      // The fence adds its proxy settings (sandbox-runtime: every tool's *_PROXY, git's proxy sign-in method and SSH
      // route, Java's proxy agent, its own marker), and macOS its text encoding. No planted name has PROXY in it, and
      // planted values are checked above, whatever the name.
      const fenceAdded = (name: string) => /proxy/i.test(name) || ["GIT_CONFIG_PARAMETERS", "GIT_SSH_COMMAND", "JAVA_TOOL_OPTIONS", "SANDBOX_RUNTIME", "__CF_USER_TEXT_ENCODING"].includes(name);
      expect(Object.keys(SECRETS).filter(fenceAdded)).toEqual(["GIT_CONFIG_PARAMETERS"]);
      const extra = new Set([...TURN_ADDS, "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy", "TMP", "TEMP", "TMPPREFIX", "CLAUDE_CODE_TMPDIR", "PWD", "SHLVL", "_"]);
      for (const name of Object.keys(env)) expect(ALLOWED.has(name) || extra.has(name) || fenceAdded(name), name).toBe(true);
    } finally { vi.unstubAllEnvs(); await w.stop(); }
  });
});
