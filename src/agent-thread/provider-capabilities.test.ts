import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { acpTurnLines } from "./acp-turn.js";
import { buildDirectChatSlashCatalog } from "./slash-commands.js";
import { cacheDiscoveredCapabilities, discoverFromTurnLine, parseAcpAvailableCommands, parseClaudeInitCapabilities, parseCodexCapabilities, providerCapabilities, readCachedCapabilities } from "./provider-capabilities.js";

const dirs: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), "caps-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("Claude init capability discovery", () => {
  const init = { type: "system", subtype: "init", session_id: "s", model: "sonnet", slash_commands: ["compact", "cost", "review", "usage"], models: [{ value: "opus", displayName: "Opus" }, { value: "sonnet", displayName: "Sonnet" }, "haiku"] };
  test("reads slash_commands and live models from the system/init event", () => {
    const found = parseClaudeInitCapabilities(init)!;
    expect(found.commands!.map(c => c.name)).toEqual(["compact", "cost", "review", "usage"]);
    expect(found.models).toEqual([{ id: "opus", label: "Opus" }, { id: "sonnet", label: "Sonnet" }, { id: "haiku", label: "haiku" }]);
    expect(discoverFromTurnLine(JSON.stringify(init), "claude")).toEqual(found);
  });
  test("ignores other events and malformed lines", () => {
    expect(parseClaudeInitCapabilities({ type: "system", subtype: "status" })).toBeNull();
    expect(parseClaudeInitCapabilities({ type: "system", subtype: "init" })).toBeNull();
    expect(discoverFromTurnLine("not json {", "claude")).toBeNull();
  });
  test("caches per provider and falls back to defaults when nothing was discovered", () => {
    const root = temp();
    expect(providerCapabilities(root, "claude", { models: [{ id: "opus", label: "Opus" }] })).toMatchObject({ source: "default", models: [{ id: "opus", label: "Opus" }] });
    cacheDiscoveredCapabilities(root, "claude", parseClaudeInitCapabilities(init)!, new Date("2026-12-21T12:00:00Z"));
    const caps = providerCapabilities(root, "claude");
    expect(caps.source).toBe("cached");
    expect(caps.models!.map(m => m.id)).toEqual(["opus", "sonnet", "haiku"]);
    // Another provider's cache is separate.
    expect(readCachedCapabilities(root, "codex")).toBeNull();
    // A later reading without models keeps the cached models.
    cacheDiscoveredCapabilities(root, "claude", { commands: [{ name: "compact", description: "" }] }, new Date());
    expect(readCachedCapabilities(root, "claude")!.models!.length).toBe(3);
    cacheDiscoveredCapabilities(root, "claude", parseClaudeInitCapabilities({ type: "system", subtype: "init", slash_commands: [] })!, new Date());
    expect(providerCapabilities(root, "claude").commands).toEqual([]);
  });
  test("provider commands join the / menu, and CLI-only screens stay terminal", () => {
    const catalog = buildDirectChatSlashCatalog({ provider: "claude", providerCommands: parseClaudeInitCapabilities(init)!.commands! });
    expect(catalog.find(c => c.name === "review")).toMatchObject({ kind: "provider" });
    expect(catalog.find(c => c.name === "usage")).toMatchObject({ kind: "terminal", opensInTerminal: true });
    expect(catalog.find(c => c.name === "compact")).toMatchObject({ kind: "builtin" });
  });
});

describe("Codex model/list and skills/list discovery", () => {
  test("parses model/list", () => {
    const found = parseCodexCapabilities({ id: 2, result: { data: [{ id: "gpt-6.2-sol", displayName: "GPT-6.2 Sol" }, { id: "hidden-one", hidden: true }, { model: "gpt-6-luna" }] } }, "model/list")!;
    expect(discoverFromTurnLine(JSON.stringify({ result: { data: [{ id: "model", name: "label" }] } }), "codex")?.skills).toBeUndefined();
    expect(found.models).toEqual([{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol" }, { id: "gpt-6-luna", label: "gpt-6-luna" }]);
  });
  test("parses skills/list, per folder or flat, skipping disabled skills", () => {
    const perFolder = parseCodexCapabilities({ result: { data: [{ cwd: "/r", skills: [{ name: "deploy", description: "Deploy it" }, { name: "old", enabled: false }] }] } }, "skills/list")!;
    expect(perFolder.skills).toEqual([{ name: "deploy", description: "Deploy it" }]);
    const flat = parseCodexCapabilities({ result: { skills: [{ name: "audit", description: "Audit" }] } })!;
    expect(flat.skills![0]!.name).toBe("audit");
  });
  test("falls back to defaults when unavailable or malformed", () => {
    expect(parseCodexCapabilities({ error: { code: -1 } }, "model/list")).toBeNull();
    expect(parseCodexCapabilities(null)).toBeNull();
    expect(parseCodexCapabilities({ result: { data: "nope" } })).toBeNull();
    const root = temp();
    expect(providerCapabilities(root, "codex", { models: [{ id: "gpt-6-astra", label: "GPT-6 Astra" }] })).toMatchObject({ source: "default", models: [{ id: "gpt-6-astra" }] });
  });
  test("caches models and skills together", () => {
    const root = temp();
    cacheDiscoveredCapabilities(root, "codex", parseCodexCapabilities({ result: { data: [{ id: "gpt-7" }] } }, "model/list")!, new Date());
    cacheDiscoveredCapabilities(root, "codex", parseCodexCapabilities({ result: { data: [{ cwd: "/", skills: [{ name: "deploy" }] }] } }, "skills/list")!, new Date());
    const caps = providerCapabilities(root, "codex");
    expect(caps.models![0]!.id).toBe("gpt-7");
    expect(caps.skills![0]!.name).toBe("deploy");
  });
});

describe("ACP available_commands discovery", () => {
  const update = { sessionUpdate: "available_commands_update", availableCommands: [{ name: "memory", description: "Manage memory." }, { name: "review", description: "Review", input: { hint: "[path]" } }] };
  test("parses available_commands_update, wrapped or bare", () => {
    expect(parseAcpAvailableCommands(update)!.commands).toEqual([{ name: "memory", description: "Manage memory." }, { name: "review", description: "Review", argsHint: "[path]" }]);
    expect(parseAcpAvailableCommands({ acp: update })).toEqual(parseAcpAvailableCommands(update));
    expect(parseAcpAvailableCommands({ method: "session/update", params: { update } })).toEqual(parseAcpAvailableCommands(update));
  });
  test("an ACP turn writes the command list to its log, and discovery reads it back", () => {
    const lines = acpTurnLines(update, new Map());
    expect(lines).toEqual([{ kind: "available_commands", availableCommands: update.availableCommands }]);
    expect(acpTurnLines({ ...update, availableCommands: update.availableCommands.map(one => ({ ...one, _meta: { private: true } })) }, new Map())).toEqual(lines);
    const found = discoverFromTurnLine(JSON.stringify({ acpTurn: 1, ...lines[0] }), "gemini")!;
    expect(found.commands!.map(c => c.name)).toEqual(["memory", "review"]);
    expect(buildDirectChatSlashCatalog({ provider: "gemini", providerCommands: found.commands! }).find(c => c.name === "review")?.argsHint).toBe("[path]");
  });
  test("falls back to defaults when unavailable or malformed", () => {
    expect(parseAcpAvailableCommands({ sessionUpdate: "available_commands_update", availableCommands: "x" })).toBeNull();
    expect(parseAcpAvailableCommands({ sessionUpdate: "plan" })).toBeNull();
    expect(providerCapabilities(temp(), "gemini")).toEqual({ provider: "gemini", source: "default", discoveredAt: null });
  });
});

test("only command reports contribute options for Pi and OpenRouter", () => {
  const commands = [{ name: "inspect" }, { name: "inspect" }, { name: "hidden", hidden: true }];
  expect(discoverFromTurnLine(JSON.stringify({ command: "get_commands", success: true, data: { commands } }), "pi")?.commands).toEqual([{ name: "inspect", description: "" }]);
  expect(discoverFromTurnLine(JSON.stringify({ result: { commands } }), "openrouter")?.commands).toHaveLength(1);
  expect(discoverFromTurnLine(JSON.stringify({ type: "message", data: { commands } }), "pi")).toBeNull();
});
