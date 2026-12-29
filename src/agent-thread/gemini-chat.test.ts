/**
 * One Gemini in Direct Chat (gemini-chat.ts): a new Gemini chat runs inside Toolroll's sandbox (`antigravity`, agy over
 * ACP) once Gemini's check stands on this computer, else on `agy -p` (`gemini`); the models offered follow that way, a
 * model from the other way's list is refused, chats of both kinds keep their id and keep working, both are named Gemini,
 * and the lead's set_model takes the same way.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { geminiWorld, OFFERED } from "../../test/gemini-world.js";
import { executeLeadTool, type LeadToolContext } from "../lead-tools.js";
import { verifyApproverStanding } from "../principal.js";
import { recordAgyCatalog } from "../model-catalog.js";
import { openStore } from "../store.js";
import { cleanTempDirs } from "./_test-kit.js";
import { acpChatModels } from "./acp-chat.js";
import { directChatPostureOf, directChatProviderLabel } from "./direct-host.js";
import { directChatPickerProvider, directChatTargetOf, geminiChatAllowed, oneGeminiModels } from "./gemini-chat.js";
import { geminiAgyModels, listDirectChatSubscriptionModels, resolveAgyModelForEffort } from "./providers.js";

const T0 = new Date("2026-12-02T10:00:00.000Z");

describe("one Gemini in Direct Chat", () => {
  const dirs: string[] = [];
  afterEach(() => cleanTempDirs(dirs));

  test("a background check updates picker and admission together, scoped to the store", () => {
    const store = openStore(":memory:");
    try {
      recordAgyCatalog([{ id: "gemini-example-low", label: "Example (Low)" }], store);
      const listed = oneGeminiModels(listDirectChatSubscriptionModels(store), () => null);
      expect(listed.filter(m => m.provider === "gemini")).toMatchObject([{ id: "gemini-example", efforts: ["low"] }]);
      expect(directChatTargetOf(store, "gemini", "").ok).toBe(true);
      expect(geminiAgyModels().some(m => m.id === "gemini-example")).toBe(false);
    } finally { store.close(); }
  });

  test("Gemini Helium is offered before agy's list is captured, with four efforts, and each runs as its exact agy id", () => {
    const store = openStore(":memory:");
    try {
      // The known list: Helium replaces Gemini 4 Hydrogen, defaults to high, and offers low through xhigh.
      const known = geminiAgyModels();
      expect(known.find(m => m.id === "gemini-helium")).toEqual({ provider: "gemini", id: "gemini-helium", label: "Gemini Helium", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high", contextWindow: 1_000_000 });
      expect(known.some(m => m.id === "gemini-4-hydrogen")).toBe(false);
      for (const effort of ["low", "medium", "high", "xhigh"] as const) expect(resolveAgyModelForEffort("gemini-helium", effort)).toBe(`gemini-helium-${effort}`);
      expect(resolveAgyModelForEffort("gemini-helium", null)).toBe("gemini-helium-high");
      expect(resolveAgyModelForEffort("gemini-helium", "max")).toBe("gemini-helium-xhigh");
      expect(resolveAgyModelForEffort("gemini-helium-low", "medium")).toBe("gemini-helium-medium");
      // Unchanged for the others, and a chat saved on Hydrogen still runs.
      expect(resolveAgyModelForEffort("gemini-4-carbon", "xhigh")).toBe("gemini-4-carbon-high");
      expect(resolveAgyModelForEffort("gemini-4-hydrogen", "max")).toBe("gemini-4-hydrogen-xhigh");
      expect(directChatTargetOf(store, "gemini", "gemini-helium")).toEqual({ ok: true, provider: "gemini", modelId: "gemini-helium" });
      expect(directChatTargetOf(store, "gemini", "gemini-helium-xhigh")).toEqual({ ok: true, provider: "gemini", modelId: "gemini-helium-xhigh" });

      // Once agy lists it: one Gemini Helium entry from its variants, with agy's exact ids per effort.
      recordAgyCatalog(["low", "medium", "high", "xhigh"].map(e => ({ id: `gemini-helium-${e}`, label: `Gemini Helium (${e === "xhigh" ? "Extra High" : e[0]!.toUpperCase() + e.slice(1)})` })), store);
      expect(oneGeminiModels(listDirectChatSubscriptionModels(store), () => null).filter(m => m.provider === "gemini")).toEqual([
        { provider: "gemini", id: "gemini-helium", label: "Gemini Helium", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high", contextWindow: 1_000_000 },
      ]);
      expect(resolveAgyModelForEffort("gemini-helium", "xhigh", store)).toBe("gemini-helium-xhigh");
      expect(directChatTargetOf(store, "gemini", "")).toEqual({ ok: true, provider: "gemini", modelId: "gemini-helium" });
    } finally { store.close(); }
  });

  const world = () => geminiWorld(dirs, T0);

  test("a chat handed to Antigravity while its reply is being read keeps the reply", async () => {
    const w = world();
    try {
      const made = await w.start();
      if (!made.ok) throw new Error(made.error);
      expect(made.thread.provider).toBe("gemini");
      // The turn's own process commits the change and answers after the host read the chat, before it reads the log.
      const table = w.custody.table.bind(w.custody);
      let handed = false;
      w.custody.table = () => {
        if (!handed) {
          handed = true;
          w.store.handle.prepare("UPDATE direct_chat_thread SET provider = 'antigravity' WHERE id = ?").run(made.thread.id);
          mkdirSync(dirname(made.turn.logPath), { recursive: true });
          writeFileSync(made.turn.logPath, [{ kind: "session", id: "ses_1" }, { kind: "text", delta: "The answer" }, { kind: "done" }]
            .map(one => `${JSON.stringify({ acpTurn: 1, ...one })}\n`).join(""));
          w.custody.rows.clear();
        }
        return table();
      };
      w.host.reconcileRunningTurns();
      expect(handed).toBe(true);
      expect(w.host.getThread("alex", made.thread.id)!.turns.at(-1)).toMatchObject({ status: "completed", assistantText: "The answer" });
    } finally { w.host.close(); w.store.close(); }
  });

  test("a checked Gemini keeps agy -p when local services are blocked, with that route's models", () => {
    const w = world();
    try {
      w.checkGemini();
      w.store.setProjectNetwork(w.repo, { mode: "allowlist", hosts: [], loopback: "proxy-only" }, "test", T0);
      // A saved list still tests the old provider contract. Current native launches use open access.
      const restricted = { projectNetwork: () => ({ mode: "allowlist" as const, hosts: [], loopback: "proxy-only" as const }) };
      expect(geminiChatAllowed(restricted, w.repo, "darwin")).toBe(false);
      expect(geminiChatAllowed(w.store, w.repo, "darwin")).toBe(process.platform !== "win32");
      expect(geminiChatAllowed(w.store, null, "darwin")).toBe(true);
      expect(geminiChatAllowed(w.store, w.repo, "linux")).toBe(true);
      expect(directChatTargetOf(w.store, "gemini", "", null, false)).toEqual({ ok: true, provider: "gemini", modelId: "gemini-4-neon-high" });
      expect(directChatTargetOf(w.store, "antigravity", "", null, false)).toEqual({ ok: true, provider: "gemini", modelId: "gemini-4-neon-high" });
      expect(oneGeminiModels([], acpChatModels(w.store), false).map(m => m.id)).toEqual(geminiAgyModels().map(m => m.id));
      w.store.setProjectNetwork(w.repo, { mode: "allowlist", hosts: [], loopback: "any" }, "test", T0);
      expect(geminiChatAllowed(w.store, w.repo, "darwin")).toBe(true);
      expect(oneGeminiModels([], acpChatModels(w.store), geminiChatAllowed(w.store, w.repo, "darwin")).map(m => m.id)).toEqual(OFFERED);
    } finally { w.host.close(); w.store.close(); }
  });

  test("a new Gemini chat runs on agy -p until Gemini is checked here, then uses the checked agent; the models follow", async () => {
    const w = world();
    try {
      // Not checked: agy's own list under Gemini, nothing under antigravity; the chat is `gemini` on agy's default.
      const agy = geminiAgyModels().map(m => m.id);
      expect(w.geminiModels().filter(m => m.provider === "gemini").map(m => m.id)).toEqual(agy);
      expect(w.geminiModels().filter(m => m.provider === "antigravity")).toEqual([]);
      const plain = await w.start();
      if (!plain.ok) throw new Error(plain.error);
      expect([plain.thread.provider, plain.thread.modelId]).toEqual(["gemini", "gemini-4-neon-high"]);
      expect(w.cli.at(-1)?.[0]).toBe("/fake/agy");
      w.finish();
      // A model only Gemini's check offers is refused on agy -p, plainly, and nothing is made.
      const wrong = await w.start("gemini-4-preview");
      expect(wrong).toEqual({ ok: false, status: 400, error: `Gemini doesn't offer gemini-4-preview in this chat. Choose one of its models: ${agy.join(", ")}.` });
      expect(w.threads()).toEqual({ n: 1 });

      // Checked here: its models under Gemini (no efforts; agy's label where agy names it), still nothing under antigravity.
      w.checkGemini();
      expect(w.geminiModels().filter(m => m.provider === "gemini")).toEqual([
        { provider: "gemini", id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: [], defaultEffort: null, contextWindow: null },
        { provider: "gemini", id: "gemini-4-preview", label: "gemini-4-preview", efforts: [], defaultEffort: null, contextWindow: null },
      ]);
      expect(w.geminiModels().filter(m => m.provider === "antigravity")).toEqual([]);
      const fenced = await w.start();
      if (!fenced.ok) throw new Error(fenced.error);
      expect([fenced.thread.provider, fenced.thread.modelId, fenced.thread.effort]).toEqual(["antigravity", "gemini-4-neon", null]);
      expect(w.specs.at(-1)).toMatchObject({ provider: "antigravity", model: "gemini-4-neon" });
      expect(w.fenced).toEqual(["antigravity"]);
      w.finish();
      // agy's id with its effort is the base the check offered; a model only agy -p lists is refused, naming the offered.
      const withEffort = await w.start("gemini-4-neon-high");
      expect(withEffort.ok && [withEffort.thread.provider, withEffort.thread.modelId]).toEqual(["antigravity", "gemini-4-neon"]);
      w.finish();
      expect(await w.start("gemini-3.8-flash")).toEqual({ ok: false, status: 400, error: "Gemini doesn't offer gemini-3.8-flash in this chat. Choose one of its models: gemini-4-neon, gemini-4-preview." });

      // Both chats keep their id and keep working; both are Gemini, and a picker shows both under Gemini.
      const kept = await w.send(plain.thread.id);
      if (!kept.ok) throw new Error(kept.error);
      expect(w.host.getThreadRecord("alex", plain.thread.id)?.provider).toBe("gemini");
      expect(w.cli.filter(one => one[0] === "/fake/agy")).toHaveLength(2);
      w.finish();
      const again = await w.send(fenced.thread.id);
      if (!again.ok) throw new Error(again.error);
      expect(w.specs.at(-1)).toMatchObject({ provider: "antigravity", model: "gemini-4-neon" });
      w.finish();
      for (const id of ["gemini", "antigravity"] as const) {
        expect([directChatProviderLabel(id), directChatPickerProvider(id)]).toEqual(["Gemini", "gemini"]);
        expect(directChatPostureOf(id).detail).not.toMatch(/ACP/);
      }
      expect(directChatPostureOf("antigravity").detail).toContain(process.platform === "win32" ? "copy of the project" : "can use this computer and the network");
      expect(directChatPostureOf("gemini")).toMatchObject(process.platform === "win32"
        ? { sandboxed: false, detail: expect.stringContaining("CLI’s own sandbox") }
        : { sandboxed: true, detail: expect.stringContaining("can use this computer and the network") });
      // Every other agent sits under its own id.
      expect(directChatPickerProvider("claude")).toBe("claude");
    } finally { w.host.close(); w.store.close(); }
  });

  test("switching or handing a chat to Gemini takes the same way; a model from the other list changes nothing", async () => {
    const w = world();
    try {
      const plain = await w.start();
      if (!plain.ok) throw new Error(plain.error);
      w.finish();
      const id = plain.thread.id, row = () => { const t = w.host.getThreadRecord("alex", id)!; return [t.provider, t.modelId]; };
      // Not checked: a Gemini switch stays on agy -p and takes agy's models only.
      expect(w.host.switchModel({ owner: "alex", threadId: id, provider: "gemini", modelId: "gemini-4-carbon" }).ok).toBe(true);
      expect(row()).toEqual(["gemini", "gemini-4-carbon"]);
      expect(w.host.switchModel({ owner: "alex", threadId: id, provider: "gemini", modelId: "gemini-4-preview" })).toMatchObject({ ok: false, status: 400 });
      expect(row()).toEqual(["gemini", "gemini-4-carbon"]);
      // Checked: the chat keeps agy -p for a model agy lists (a change of model or effort only keeps working)...
      w.checkGemini();
      expect(w.host.switchModel({ owner: "alex", threadId: id, provider: "gemini", modelId: "gemini-3.8-flash", effort: "low" }).ok).toBe(true);
      expect(row()).toEqual(["gemini", "gemini-3.8-flash"]);
      // ...a model neither offers is refused, naming the check's, and nothing changes...
      expect(w.host.switchModel({ owner: "alex", threadId: id, provider: "gemini", modelId: "gemini-9-unknown" })).toMatchObject({ ok: false, status: 400, error: expect.stringContaining("Choose one of its models: gemini-4-neon, gemini-4-preview.") });
      expect(row()).toEqual(["gemini", "gemini-3.8-flash"]);
      // ...and a model the check offered moves it inside Toolroll's sandbox.
      expect(w.host.switchModel({ owner: "alex", threadId: id, provider: "gemini", modelId: "gemini-4-preview" }).ok).toBe(true);
      expect(row()).toEqual(["antigravity", "gemini-4-preview"]);
      // Asked by its own id (an older client), antigravity still takes only what its check offered.
      expect(w.host.switchModel({ owner: "alex", threadId: id, provider: "antigravity", modelId: "gemini-4-carbon" })).toMatchObject({ ok: false, status: 400 });
      expect(row()).toEqual(["antigravity", "gemini-4-preview"]);
      // A handoff to Gemini, with no model: the check's first.
      const handed = w.host.handoffThread({ owner: "alex", threadId: id, toAgent: "gemini" });
      expect(handed.ok && [handed.toAgent, handed.toModel]).toEqual(["antigravity", "gemini-4-neon"]);
      // The check revoked: Gemini is agy -p again, so the check's model is refused and agy's is taken.
      w.store.revokeAcpAttestation("antigravity", "laptop", "alex", T0);
      expect(directChatTargetOf(w.store, "gemini", "gemini-4-preview").ok).toBe(false);
      expect(w.host.switchModel({ owner: "alex", threadId: id, provider: "gemini", modelId: "gemini-4-neon-high" }).ok).toBe(true);
      expect(row()).toEqual(["gemini", "gemini-4-neon-high"]);
      // Other agents pass through untouched.
      expect(directChatTargetOf(w.store, "claude", "opus")).toEqual({ ok: true, provider: "claude", modelId: "opus" });
    } finally { w.host.close(); w.store.close(); }
  });

  test("the lead's set_model takes the same way, and refuses a model from the other list", async () => {
    const w = world();
    try {
      w.store.saveApprover("alex", "h".repeat(64), T0);
      const verified = verifyApproverStanding(w.store, "alex", w.store.accountOf("alex")!.generation, [w.repo]);
      if (!verified.ok) throw new Error(verified.reason);
      const ctx: LeadToolContext = { store: w.store, who: verified.who, now: T0, step: 1, readDecisions: new Map(), draft: () => null, view: () => ({ ok: true, body: {} }) };
      const insert = w.store.handle.prepare(`INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, effort, created_at, updated_at)
        VALUES (?, 'alex', ?, 'Chat', ?, ?, 'toolroll/chat-x', 'abc123', ?, ?, '', ?, ?)`);
      insert.run("dc-claude", verified.who.generation, w.repo, join(w.root, "c1"), "claude", "opus", T0.toISOString(), T0.toISOString());
      insert.run("dc-fenced", verified.who.generation, w.repo, join(w.root, "c2"), "antigravity", "gemini-4-neon", T0.toISOString(), T0.toISOString());
      const setModel = (chat: string, args: Record<string, string>) => executeLeadTool(ctx, "manage_direct_chat", { chat, operation: "set_model", ...args });
      const row = (chat: string) => w.store.handle.prepare("SELECT provider, model_id FROM direct_chat_thread WHERE id = ?").get(chat);
      expect(setModel("dc-claude", { provider: "gemini", model: "gemini-4-preview" })).toMatchObject({ ok: false, message: expect.stringContaining("Gemini doesn't offer gemini-4-preview") });
      expect(row("dc-claude")).toEqual({ provider: "claude", model_id: "opus" });
      expect(setModel("dc-claude", { provider: "gemini" }).ok).toBe(true);
      expect(row("dc-claude")).toEqual({ provider: "gemini", model_id: "gemini-4-neon-high" });
      w.checkGemini();
      // Naming Gemini on a chat already inside Toolroll's sandbox keeps it there and keeps its model.
      expect(setModel("dc-fenced", { provider: "gemini" }).ok).toBe(true);
      expect(row("dc-fenced")).toEqual({ provider: "antigravity", model_id: "gemini-4-neon" });
      expect(setModel("dc-fenced", { provider: "gemini", model: "gemini-4-carbon" }).ok).toBe(false);
      expect(setModel("dc-claude", { provider: "gemini", model: "gemini-4-preview" }).ok).toBe(true);
      expect(row("dc-claude")).toEqual({ provider: "antigravity", model_id: "gemini-4-preview" });
    } finally { w.host.close(); w.store.close(); }
  });
});
