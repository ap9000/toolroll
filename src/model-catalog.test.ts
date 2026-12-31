import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { configHelp } from "./cli-help.js";
import { checkModels, earlierModels, livePin, modelOptions, modelWords, parseAgyCatalog, recordAgyCatalog, reconcileStaleChatPricePin, recordCatalog, seenModel } from "./model-catalog.js";
import { PROVIDER_IDS } from "./provider.js";
import { register } from "./runner.js";
import { openStore } from "./store.js";
import { readGeminiSubscription, refreshSubscriptions } from "./subscription-usage.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const T0 = new Date("2026-12-04T12:00:00.000Z");

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

test("the short model list keeps four current families and at least one choice for each agent", () => {
  const choices = [
    { value: "default", label: "Default" },
    { value: "opus", label: "Opus (CLI default)" },
    { value: "preview", label: "Claude Opus 7 Preview" },
    { value: "test", label: "Experimental" },
    { value: "old", name: "Claude Opus 5.9", label: "Claude Opus 5.9 · $2" },
    { value: "new", name: "Claude Opus 5.10", label: "Claude Opus 5.10 · $3" },
    { value: "sonnet", label: "Claude Sonnet 5" },
    { value: "haiku", label: "Claude Haiku 5" },
    { value: "fable", label: "Claude Fable 5" },
    { value: "last", label: "Another family" },
  ];
  expect([...earlierModels(choices)]).toEqual(["default", "opus", "preview", "test", "old", "last"]);
  expect([...earlierModels(choices.slice(0, 3))]).toEqual(["opus", "preview"]);
  expect([...earlierModels([])]).toEqual([]);
  expect([...earlierModels(["GPT-4o", "GPT-5.4", "GPT-5.3"].map(label => ({ value: label, label })))]).toEqual(["GPT-5.3"]);
});

describe("ACP and Antigravity model catalog options", () => {
  test("parseAgyCatalog preserves exact listed model IDs (never invents unlisted base IDs), strips ANSI, and skips partner models", () => {
    const out = [
      "Fetching available models...",
      "\x1b[32mgemini-4-neon-low\tGemini 4 Neon (Low)\x1b[0m",
      "gemini-4-neon-high\tGemini 4 Neon (High)",
      "gemini-4-carbon  Gemini 4 Carbon",
      "claude-sonnet-4-5\tClaude Sonnet 4.5",
    ].join("\n");
    expect(parseAgyCatalog(out)).toEqual([
      { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
    ]);

    // Even when two variants share the same un-suffixed label, never emit an unlisted base ID like "gemini-4-neon".
    const sharedLabel = [
      "gemini-4-neon-low\tGemini 4 Neon",
      "gemini-4-neon-high\tGemini 4 Neon",
    ].join("\n");
    const parsed = parseAgyCatalog(sharedLabel);
    expect(parsed).toEqual([
      { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
    ]);
    expect(parsed.map(one => one.id)).not.toContain("gemini-4-neon");
  });

  test("Gemini Helium: a versionless id parses from agy and OpenRouter, keeps its four efforts' labels, and reads as Gemini Helium", async () => {
    // agy 1.6 lists every effort; it may name xhigh "Extra High" and may omit a label. Nothing is doubled or invented.
    expect(parseAgyCatalog([
      "gemini-helium-low\tGemini Helium (Low)", "gemini-helium-medium\tGemini Helium (Medium)",
      "gemini-helium-high\tGemini Helium", "gemini-helium-xhigh\tGemini Helium (Extra High)", "gemini-helium-xhigh\tdup",
    ].join("\n"))).toEqual([
      { id: "gemini-helium-low", label: "Gemini Helium (Low)" }, { id: "gemini-helium-medium", label: "Gemini Helium (Medium)" },
      { id: "gemini-helium-high", label: "Gemini Helium (High)" }, { id: "gemini-helium-xhigh", label: "Gemini Helium (Extra High)" },
    ]);
    expect(parseAgyCatalog("gemini-helium-xhigh  Gemini Helium")).toEqual([{ id: "gemini-helium-xhigh", label: "Gemini Helium (Extra High)" }]);

    const store = openStore(":memory:");
    try {
      // Before any capture: the known name for the base id and its variants; unknown ids stay as typed.
      expect(modelWords(store, "antigravity", "gemini-helium")).toBe("Gemini Helium");
      expect(modelWords(store, "gemini", "gemini-helium")).toBe("Gemini Helium");
      expect(modelWords(store, "antigravity", "gemini-4-hydrogen-high")).toBe("Gemini 4 Hydrogen");
      expect(modelWords(store, "antigravity", "gemini-unknown")).toBe("gemini-unknown");
      // Captured variants only: the base id reads as the model, a variant as agy labelled it.
      recordAgyCatalog([{ id: "gemini-helium-high", label: "Gemini Helium (High)" }], store);
      expect(modelWords(store, "antigravity", "gemini-helium")).toBe("Gemini Helium");
      expect(modelWords(store, "antigravity", "gemini-helium-high")).toBe("Gemini Helium (High)");

      // OpenRouter's google/gemini-helium is a Gemini model with its live price and release date, New for two weeks.
      const now = new Date("2026-12-21T12:00:00.000Z");
      const listed = [
        { id: "google/gemini-helium", name: "Google: Gemini Helium", context_length: 1_000_000, supported_parameters: ["tools"], pricing: { prompt: "0.0000015", completion: "0.0000075" }, created: Date.parse("2026-12-18T00:00:00Z") / 1000 },
        { id: "google/gemini-helium-tts", name: "Google: Gemini Helium TTS", context_length: 32_000, supported_parameters: [], pricing: { prompt: "0.000001", completion: "0.00001" }, created: Date.parse("2026-12-18T00:00:00Z") / 1000 },
      ];
      await checkModels(store, now, { path: "", fetcher: (async () => new Response(JSON.stringify({ data: listed }), { status: 200 })) as typeof fetch });
      expect(seenModel(store, "gemini", "gemini-helium")).toMatchObject({ name: "Gemini Helium", inputUsd: 1.5, outputUsd: 7.5, context: 1_000_000 });
      expect(seenModel(store, "gemini", "gemini-helium-tts")).toBeNull();
      expect(modelOptions(store, "gemini", now)).toEqual([{ value: "gemini-helium", name: "Gemini Helium", label: "Gemini Helium · $1.5 / $7.5 per 1M tokens · New", isNew: true }]);
    } finally { store.close(); }
  });

  test("modelOptions returns captured agy models first, else passing check models, and passing check models for other ACP agents", async () => {
    const root = tempDir("so-model-cat-");
    const dbPath = join(root, "orders.db");
    const binDir = join(root, "bin");
    const agyBin = join(binDir, "agy");
    const fs = await import("node:fs");
    fs.mkdirSync(binDir, { recursive: true });
    writeFileSync(agyBin, "#!/bin/sh\nexit 0\n");
    chmodSync(agyBin, 0o755);

    const store = openStore(dbPath);
    try {
      register(store, { name: "mac-1", host: "mac", capacity: 2, repos: ["/repo"], now: T0, newToken: () => "tok" });
      // Before check or agy models capture: empty (free-text fallback handles initial choice).
      expect(modelOptions(store, "antigravity", T0)).toEqual([]);
      expect(modelOptions(store, "opencode", T0)).toEqual([]);

      // Passing checks supply attested models for any ACP provider (including antigravity fallback).
      const launch = { file: "/opt/bin", prefix: [], bindings: [{ role: "launcher" as const, path: "/opt/bin", sha256: "a".repeat(64), dev: 1, ino: 2, ctimeMs: 3, size: 4 }] };
      store.recordAcpAttestation({
        provider: "opencode", runner: "mac-1", launch, agent: { name: "OpenCode", version: "1.0" }, cliVersion: "1.0",
        models: ["openai/gpt-5", "anthropic/claude-sonnet-5"], checks: ["session-ok", "session-stop"], recordedBy: "alex",
      }, T0);
      store.recordAcpAttestation({
        provider: "antigravity", runner: "mac-1", launch, agent: { name: "Antigravity", version: "1.5" }, cliVersion: "1.5",
        models: ["gemini-4-neon", "gemini-4-preview"], checks: ["session-ok", "session-stop"], recordedBy: "alex",
      }, T0);
      expect(modelOptions(store, "opencode", T0)).toEqual([
        { value: "openai/gpt-5", label: "openai/gpt-5", isNew: false },
        { value: "anthropic/claude-sonnet-5", label: "anthropic/claude-sonnet-5", isNew: false },
      ]);
      expect(modelOptions(store, "antigravity", T0)).toEqual([
        { value: "gemini-4-neon", label: "gemini-4-neon", isNew: false },
        { value: "gemini-4-preview", label: "gemini-4-preview", isNew: false },
      ]);

      // checkModels captures `agy models` output; modelOptions then lists exact listed IDs + any extra attested models.
      await checkModels(store, T0, {
        path: binDir,
        fetcher: (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as typeof fetch,
        runner: async (cmd, args) => {
          if (cmd.endsWith("/agy") && args[0] === "models") {
            return { code: 0, stdout: "gemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-carbon\tGemini 4 Carbon\n", stderr: "" };
          }
          return { code: 1, stdout: "", stderr: "" };
        },
      });
      expect(modelOptions(store, "antigravity", T0)).toEqual([
        { value: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)", isNew: false },
        { value: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", isNew: false },
        { value: "gemini-4-carbon", label: "Gemini 4 Carbon", isNew: false },
        { value: "gemini-4-neon", label: "gemini-4-neon", isNew: false },
        { value: "gemini-4-preview", label: "gemini-4-preview", isNew: false },
      ]);
      const bridge = openStore(dbPath);
      try {
        recordAgyCatalog([{ id: "gemini-hydrogen", label: "Gemini Hydrogen" }], bridge);
        expect(modelOptions(store, "antigravity", T0)[0]?.value).toBe("gemini-hydrogen");
      } finally { bridge.close(); }
    } finally {
      store.close();
    }

    // Reopening the database still reads the persisted exact agy model IDs.
    const reopened = openStore(dbPath);
    try {
      expect(modelOptions(reopened, "antigravity", T0).map(one => one.value)).toEqual([
        "gemini-hydrogen", "gemini-4-neon", "gemini-4-preview",
      ]);
    } finally {
      reopened.close();
    }
  });

  test("refreshSubscriptions persists agy models for modelOptions even before any ACP check", async () => {
    const root = tempDir("so-model-sub-");
    const dbPath = join(root, "orders.db");
    const agy = join(root, "agy");
    writeFileSync(agy, "#!/bin/sh\nif [ \"$1\" = \"models\" ]; then\n  echo \"gemini-4-neon  Gemini 4 Neon\"\n  echo \"gemini-4-argon  Gemini 4 Argon\"\n  exit 0\nfi\nexit 1\n");
    chmodSync(agy, 0o755);

    const reading = await readGeminiSubscription({ command: agy, now: T0 });
    expect(reading.models).toEqual([
      { id: "gemini-4-neon", label: "Gemini 4 Neon" },
      { id: "gemini-4-argon", label: "Gemini 4 Argon" },
    ]);

    const store = openStore(dbPath);
    try {
      await refreshSubscriptions(store, dbPath, {
        skipCodex: true, forceClaude: false, forceGemini: true, now: T0,
        readers: { gemini: async () => reading },
      });
      expect(modelOptions(store, "antigravity", T0)).toEqual([
        { value: "gemini-4-neon", label: "Gemini 4 Neon", isNew: false },
        { value: "gemini-4-argon", label: "Gemini 4 Argon", isNew: false },
      ]);
    } finally {
      store.close();
    }
  });

  test("configHelp lists every provider accepted by config set", () => {
    const help = configHelp(PROVIDER_IDS);
    expect(help).toContain(`Providers: ${PROVIDER_IDS.join(", ")}.`);
    for (const provider of ["antigravity", "pi", "opencode", "cursor", "grok"]) {
      expect(help).toContain(provider);
    }
  });

  test("reconcileStaleChatPricePin replaces superseded fallback pins once (live cache first, else corrected fallback) and leaves non-stale pins alone", () => {
    // 1. Without cached live price: claude-opus-5 $15/$75 -> $5/$25 once with one policy ledger entry.
    const s1 = openStore(":memory:");
    try {
      s1.setChatConfig({ provider: "anthropic-api", model: "claude-opus-5", dailyTurns: 50, weeklyCeilingMicrousd: 100_000_000, priceInMicrousd: 15, priceOutMicrousd: 75 }, "alex", T0);
      expect(reconcileStaleChatPricePin(s1, T0)).toBe(true);
      expect(s1.getChatConfig()).toMatchObject({ provider: "anthropic-api", model: "claude-opus-5", priceInMicrousd: 5, priceOutMicrousd: 25, updatedBy: "system" });
      expect(reconcileStaleChatPricePin(s1, T0)).toBe(false);
      const entries = s1.actionLedger({ repos: null, instance: true, source: "policy" }).filter(e => e.action === "lead price pin corrected");
      expect(entries).toHaveLength(1);
    } finally { s1.close(); }

    // 2. With cached live price: claude-sonnet-5 $3/$15 -> cached live exact $1.5/$8 once.
    const s2 = openStore(":memory:");
    try {
      s2.setChatConfig({ provider: "anthropic-api", model: "claude-sonnet-5", dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, priceInMicrousd: 3, priceOutMicrousd: 15 }, "alex", T0);
      recordCatalog(s2, [{ source: "claude", id: "claude-sonnet-5", name: "Claude Sonnet 5", inputUsd: 1.5, outputUsd: 8, context: 200_000, tools: true, releasedAt: T0.toISOString() }], T0);
      expect(s2.getChatConfig()).toMatchObject({ provider: "anthropic-api", model: "claude-sonnet-5", priceInMicrousd: 1.5, priceOutMicrousd: 8 });
      expect(reconcileStaleChatPricePin(s2, T0)).toBe(false);
      expect(s2.actionLedger({ repos: null, instance: true, source: "policy" }).filter(e => e.action === "lead price pin corrected")).toHaveLength(1);
    } finally { s2.close(); }

    // 3. Non-stale custom/live pins and subscription rows are untouched.
    const s3 = openStore(":memory:");
    try {
      s3.setChatConfig({ provider: "anthropic-api", model: "claude-opus-5", dailyTurns: 50, weeklyCeilingMicrousd: 100_000_000, priceInMicrousd: 4, priceOutMicrousd: 20 }, "alex", T0);
      expect(reconcileStaleChatPricePin(s3, T0)).toBe(false);
      expect(s3.getChatConfig()).toMatchObject({ priceInMicrousd: 4, priceOutMicrousd: 20, updatedBy: "alex" });
      s3.setChatConfig({ provider: "claude-subscription", model: "default", dailyTurns: 0, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
      expect(reconcileStaleChatPricePin(s3, T0)).toBe(false);
      expect(s3.actionLedger({ repos: null, instance: true, source: "policy" }).filter(e => e.action === "lead price pin corrected")).toHaveLength(0);
    } finally { s3.close(); }

    // 4. Stale removed fallback (openai/gpt-5.2 $2/$8): uses live price when cached, else clears to NULL (fail closed) once.
    const s4 = openStore(":memory:");
    try {
      s4.setChatConfig({ provider: "openrouter-api", model: "openai/gpt-5.2", dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, priceInMicrousd: 2, priceOutMicrousd: 8 }, "alex", T0);
      expect(reconcileStaleChatPricePin(s4, T0)).toBe(true);
      expect(s4.getChatConfig()).toMatchObject({ provider: "openrouter-api", model: "openai/gpt-5.2", priceInMicrousd: null, priceOutMicrousd: null });
      expect(reconcileStaleChatPricePin(s4, T0)).toBe(false);
      // With live OpenRouter price cached, stale $2/$8 updates to exact $1.75/$14 (no rounding of catalog prices).
      s4.setChatConfig({ provider: "openrouter-api", model: "openai/gpt-5.2", dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, priceInMicrousd: 2, priceOutMicrousd: 8 }, "alex", T0);
      recordCatalog(s4, [{ source: "openrouter", id: "openai/gpt-5.2", name: "OpenAI: GPT-5.2", inputUsd: 1.75, outputUsd: 14, context: 400_000, tools: true, releasedAt: T0.toISOString() }], T0);
      expect(livePin(s4, "openrouter-api", "openai/gpt-5.2")).toEqual({ inMicrousd: 1.75, outMicrousd: 14 });
      expect(s4.getChatConfig()).toMatchObject({ provider: "openrouter-api", model: "openai/gpt-5.2", priceInMicrousd: 1.75, priceOutMicrousd: 14 });
    } finally { s4.close(); }

    // 5. A cached catalog entry that repeats a known-superseded price is treated as stale and must not defeat correction.
    const s5 = openStore(":memory:");
    try {
      const stamp = T0.toISOString();
      s5.handle.prepare(
        `INSERT INTO model_seen (source, id, name, input_usd, output_usd, context, tools, released_at, first_seen_at, last_seen_at)
         VALUES ('claude', 'claude-opus-5', 'Claude Opus 5', 15, 75, 200000, 1, ?, ?, ?)`,
      ).run(stamp, stamp, stamp);
      s5.setChatConfig({ provider: "anthropic-api", model: "claude-opus-5", dailyTurns: 50, weeklyCeilingMicrousd: 100_000_000, priceInMicrousd: 15, priceOutMicrousd: 75 }, "alex", T0);
      expect(livePin(s5, "anthropic-api", "claude-opus-5")).toBeNull();
      expect(reconcileStaleChatPricePin(s5, T0)).toBe(true);
      expect(s5.getChatConfig()).toMatchObject({ provider: "anthropic-api", model: "claude-opus-5", priceInMicrousd: 5, priceOutMicrousd: 25, updatedBy: "system" });
      expect(reconcileStaleChatPricePin(s5, T0)).toBe(false);
      // Repeating a stale catalog write keeps the corrected pin and records no duplicate ledger entry.
      recordCatalog(s5, [{ source: "claude", id: "claude-opus-5", name: "Claude Opus 5", inputUsd: 15, outputUsd: 75, context: 200_000, tools: true, releasedAt: stamp }], T0);
      expect(s5.getChatConfig()).toMatchObject({ provider: "anthropic-api", model: "claude-opus-5", priceInMicrousd: 5, priceOutMicrousd: 25 });
      expect(s5.actionLedger({ repos: null, instance: true, source: "policy" }).filter(e => e.action === "lead price pin corrected")).toHaveLength(1);

      // Same for removed fallback openai/gpt-5.2 ($2/$8): stale catalog repeating $2/$8 clears pin (fail closed) once.
      s5.handle.prepare(
        `INSERT INTO model_seen (source, id, name, input_usd, output_usd, context, tools, released_at, first_seen_at, last_seen_at)
         VALUES ('openrouter', 'openai/gpt-5.2', 'OpenAI: GPT-5.2', 2, 8, 400000, 1, ?, ?, ?)`,
      ).run(stamp, stamp, stamp);
      s5.setChatConfig({ provider: "openrouter-api", model: "openai/gpt-5.2", dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, priceInMicrousd: 2, priceOutMicrousd: 8 }, "alex", T0);
      expect(livePin(s5, "openrouter-api", "openai/gpt-5.2")).toBeNull();
      expect(reconcileStaleChatPricePin(s5, T0)).toBe(true);
      expect(s5.getChatConfig()).toMatchObject({ provider: "openrouter-api", model: "openai/gpt-5.2", priceInMicrousd: null, priceOutMicrousd: null });
      expect(reconcileStaleChatPricePin(s5, T0)).toBe(false);
    } finally { s5.close(); }
  });
});

test("a stopping watch cancels a model check in flight: a probe that never answers ends at once and nothing is recorded as checked", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-model-stop-")));
  const binDir = join(dir, "bin");
  const fs = await import("node:fs");
  fs.mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, "claude"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(binDir, "claude"), 0o755);
  const store = openStore(join(dir, "orders.db"));
  const stop = new AbortController();
  let probes = 0;
  try {
    const started = Date.now();
    const checking = checkModels(store, new Date("2026-12-06T00:00:00.000Z"), {
      path: binDir,
      signal: stop.signal,
      fetcher: (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as typeof fetch,
      // A version probe that answers only when cancelled, as a hung CLI would.
      runner: async (_command, _args, options) => {
        probes++;
        await new Promise<void>(resolve => options.signal?.addEventListener("abort", () => resolve(), { once: true }));
        return { code: 1, stdout: "", stderr: "cancelled" };
      },
    });
    await expect.poll(() => probes).toBe(1);
    stop.abort();
    const result = await checking;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result).toMatchObject({ ok: false, problem: "the check was stopped" });
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM model_watch").get()).toMatchObject({ n: 0 });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
