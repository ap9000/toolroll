import { describe, expect, test } from "vitest";
import {
  buildDirectChatSlashCatalog,
  filterDirectChatSlashCommands,
  formatDirectChatContextMeter,
  formatSlashSkillPrompt,
  isTerminalOnlySlashCommand,
  parseDirectChatSlashCommand,
} from "./slash-commands.js";

describe("parseDirectChatSlashCommand", () => {
  test("parses built-ins, args, and normalizes command case", () => {
    expect(parseDirectChatSlashCommand("/compact")).toEqual({
      name: "compact",
      rawName: "compact",
      args: "",
      raw: "/compact",
    });
    expect(parseDirectChatSlashCommand("  /Model   claude-sonnet-4-6  ")).toEqual({
      name: "model",
      rawName: "Model",
      args: "claude-sonnet-4-6",
      raw: "/Model   claude-sonnet-4-6",
    });
    expect(parseDirectChatSlashCommand("/review-code check auth.ts\nand tests")).toEqual({
      name: "review-code",
      rawName: "review-code",
      args: "check auth.ts\nand tests",
      raw: "/review-code check auth.ts\nand tests",
    });
  });

  test("ignores file paths, comments, bare slash, and ordinary prompts", () => {
    expect(parseDirectChatSlashCommand("/src/server/direct-chat.ts")).toBeNull();
    expect(parseDirectChatSlashCommand("/Users/alex/repo")).toBeNull();
    expect(parseDirectChatSlashCommand("// comment")).toBeNull();
    expect(parseDirectChatSlashCommand("/")).toBeNull();
    expect(parseDirectChatSlashCommand("please run /compact later")).toBeNull();
  });
});

describe("buildDirectChatSlashCatalog", () => {
  test("includes built-ins, skills, provider commands, and opensInTerminal entries identically across providers, with /secret only where a card can open", () => {
    for (const provider of ["claude", "codex", "gemini"] as const) {
      const catalog = buildDirectChatSlashCatalog({
        provider,
        skills: [
          { name: "review-code", description: "Review changed files for regressions" },
          { name: "model", description: "Collides with built-in and should be deduplicated" },
        ],
        providerCommands: [
          { name: "/init", description: "Initialize project guide" },
        ],
      });
      expect(catalog.map(c => c.name)).toEqual([
        "compact",
        "model",
        "effort",
        ...(provider === "gemini" ? [] : ["secret"]),
        "swarm",
        "goal",
        "loop",
        "review-code",
        "init",
        "usage",
        "config",
        "permissions",
      ]);
      const skill = catalog.find(c => c.name === "review-code");
      expect(skill?.kind).toBe("skill");
      expect(skill?.usage).toBe("/review-code [prompt]");
      const terminalCmds = catalog.filter(c => c.opensInTerminal);
      expect(terminalCmds.map(c => c.name)).toEqual(["usage", "config", "permissions"]);
      expect(isTerminalOnlySlashCommand("usage")).toBe(true);
      expect(isTerminalOnlySlashCommand("compact")).toBe(false);
    }
  });

  test("filters catalog ranking prefix matches ahead of substring and description matches", () => {
    const catalog = buildDirectChatSlashCatalog({
      provider: "claude",
      skills: [
        { name: "code-model", description: "Inspect data model" },
        { name: "review-pr", description: "Review pull request" },
      ],
    });
    const matches = filterDirectChatSlashCommands(catalog, "mod");
    expect(matches.map(c => c.name)).toEqual(["model", "code-model"]);
    expect(filterDirectChatSlashCommands(catalog, "")).toHaveLength(catalog.length);
  });
});

describe("formatSlashSkillPrompt", () => {
  test("builds a provider-neutral skill invocation prompt", () => {
    expect(formatSlashSkillPrompt({ name: "review-code", description: "Find bugs" }, "src/auth.ts")).toBe(
      '[Invoke skill "review-code" — Find bugs. Follow its instructions from the supplied skills directory.]\n\nsrc/auth.ts',
    );
    expect(formatSlashSkillPrompt({ name: "review-code" }, "")).toContain("Run the review-code skill");
  });
});

describe("formatDirectChatContextMeter", () => {
  test("formats real usage into compact percentage and token counts", () => {
    expect(formatDirectChatContextMeter({ contextTokens: 84_000, contextWindow: 200_000 })).toEqual({
      percent: 42,
      contextTokens: 84_000,
      contextWindow: 200_000,
      compactTokens: "84k / 200k",
      label: "42% · 84k / 200k",
    });
    expect(formatDirectChatContextMeter({ contextTokens: 1_500, contextWindow: 1_000_000 })?.label).toBe("0% · 1.5k / 1M");
    expect(formatDirectChatContextMeter({ contextTokens: 250_000, contextWindow: 200_000 })?.percent).toBe(100);
  });

  test("returns null instead of inventing numbers when context usage or window is absent", () => {
    expect(formatDirectChatContextMeter(null)).toBeNull();
    expect(formatDirectChatContextMeter(undefined)).toBeNull();
    expect(formatDirectChatContextMeter({ contextTokens: 0, contextWindow: 200_000 })).toBeNull();
    expect(formatDirectChatContextMeter({ contextTokens: 42_000, contextWindow: null })).toBeNull();
  });
});
