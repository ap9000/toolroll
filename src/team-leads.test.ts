import { expect, test, vi } from "vitest";
import { agentFaceContract } from "../scripts/agent-faces.mjs";
import { avatarAccessories, avatarColors, avatarShapes } from "./team-contract.js";
import { openStore } from "./store.js";
import { createTeamRuntime } from "./team-runtime.js";
import { LEAD_STARTER_PRESETS, TeamLeads } from "./team-leads.js";

test("Lead profiles follow membership and revisions, including ordered pin reads", () => {
  expect(agentFaceContract()).toEqual({ shapes: avatarShapes, colors: avatarColors, accessories: avatarAccessories });
  const store = openStore(":memory:");
  const now = new Date("2026-12-30T00:00:00Z");
  try {
    store.saveApprover("alex", "a".repeat(64), now);
    const actor = { name: "alex", generation: store.accountOf("alex")!.generation, via: "cookie" as const };
    const team = new TeamLeads(store, () => ["/design"]);
    const profile = { domain_summary: "Accessibility", avatar_shape: "clover", avatar_color: "berry", avatar_accessory: "sprout" };
    const created = team.execute(actor, { operation: "create-lead", args: { name: "Design", projects: ["/design"], ...profile } }, now);
    expect(created.snapshot?.leads).toMatchObject([{ ...profile, revision: 1 }]);
    const leadId = created.snapshot!.leads[0]!.id;
    const update = (changes: Record<string, unknown>) => ({
      operation: "update-lead" as const, args: { leadId, expectedRevision: 1, ...changes },
    });
    for (const change of [{ avatar_shape: "constructor" }, { avatar_color: null }, { avatar_accessory: "hat" },
      { domain_summary: "x".repeat(161) }, { domain_summary: "a\nb" }]) {
      expect(team.execute(actor, update(change), now).code).toBe("invalid");
    }
    expect(team.execute({ ...actor, via: "bearer" }, update({ avatar_shape: "cloud" }), now).code).toBe("forbidden");
    expect(team.execute(actor, update({ avatar_color: "teal" }), now).ok).toBe(true);
    expect(team.execute(actor, update({ avatar_color: "blue" }), now).code).toBe("conflict");
    const saved = { ...profile, avatar_color: "teal" };
    expect(team.snapshot(actor).leads).toMatchObject([{ ...saved, revision: 2 }]);
    expect(team.execute(actor, { operation: "pin", args: { leadId, pinned: true, requestId: "pin-design" } }, now)).toMatchObject({
      result: { pins: [{ ...saved, leadId, name: "Design" }] },
    });
    const revoked = new TeamLeads(store, () => []);
    expect(revoked.snapshot(actor).leads).toEqual([]);
    expect(revoked.execute(actor, { operation: "pins", args: {} }, now).result).toEqual({ pins: [] });
  } finally { store.close(); }
});

test.each(LEAD_STARTER_PRESETS)("the $name Lead drafts all four kinds of work under the thread's project and chat limit", async starter => {
  const store = openStore(":memory:"), now = new Date("2026-12-30T00:00:00Z");
  store.saveApprover("alex", "a".repeat(64), now);
  for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "fixture", now);
  const actor = { name: "alex", generation: store.accountOf("alex")!.generation };
  const config = { provider: "claude-subscription" as const, model: "default", dailyTurns: 2, weeklyCeilingMicrousd: 0,
    priceInMicrousd: 0, priceOutMicrousd: 0, updatedAt: now.toISOString(), updatedBy: actor.name };
  const title = "Check invoice totals", goal = "Correct invoice rounding.";
  const calls = [
    [{ name: "find_tools", args: { query: "propose_sweep, propose_flow, propose_direct_chat" } }],
    [{ name: "propose_sweep", args: { repo: "r1", title, brief: goal, communication: "crew", signals: ["shared-files"], reason: "Shared invoice parser",
      items: [{ title: "Totals", item: "Check sums." }, { title: "Rates", item: "Check tax." }],
      acceptance: [{ id: "c1", statement: "Show the calculation.", evidence: ["check"] }] } },
    { name: "propose_flow", args: { repo: "r1", operation: "create", name: "Triage", template: "triage" } },
    { name: "propose_direct_chat", args: { repo: "r1", operation: "start", prompt: "Read the invoice parser." } },
    { name: "propose_direct_chat", args: { repo: "r2", operation: "start", prompt: "Outside the conversation." } }],
    [],
  ];
  let drafted = false;
  const runtime = createTeamRuntime({ store, repos: () => ["/shop", "/other"], evidenceRoot: "/shop", clock: () => now,
    provider: () => ({ config, key: null }), subscriptionRunner: async request => {
      const dynamic = request.tools.length === 1 && request.tools[0]?.name === "orchestrate_workflow";
      const next = dynamic && !drafted ? [{ name: "orchestrate_workflow", args: { repo: "r1", title, goal, draft: { preset: "bug-fix",
        caps: { steps: 12, parallel: 2, items: 3, rounds: 2, runs: 6, spendMicrousd: 4_000_000, minutes: 45 },
        steps: [{ id: "totals", title, agent: "claude", model: "sonnet", kind: "task", prompt: goal }] } } }] : calls.shift() ?? [];
      drafted ||= dynamic;
      return { ok: true, answer: { text: next.length ? "" : "Ready to review.", calls: next.map((one, i) => ({ ...one, id: "call" + i })),
        tokensIn: 1, tokensOut: 1, reportedCostMicrousd: null } };
    } });
  try {
    const create = { operation: "create-lead" as const, args: { preset: starter.name, projects: ["/shop"] } };
    expect((await runtime.execute({ ...actor, via: "bearer" }, create)).ok).toBe(false);
    const lead = (await runtime.execute(actor, create)).snapshot!.leads[0]!;
    expect(lead).toMatchObject({ name: starter.name, avatar_shape: starter.face.shape, avatar_color: starter.face.color,
      avatar_accessory: starter.face.accessory, domain_summary: starter.domainSummary, instructions: starter.instructions });
    const room = { operation: "create-conversation" as const, args: { leadId: lead.id, title, visibility: starter.name === "Design" ? "team" : "private", projects: ["/shop"] } };
    expect((await runtime.execute(actor, { ...room, args: { ...room.args, projects: ["/other"] } })).ok).toBe(false);
    const view = (await runtime.execute(actor, room)).snapshot!, { id: conversationId, threadId } = view.selected!;
    const send = (text: string, requestId: string) => runtime.execute(actor, { operation: "send", args: { conversationId, text, requestId } });
    expect((await send(starter.firstRunPrompt, "initial")).code).toBe("grant-needed");
    expect((await runtime.execute(actor, { operation: "authorize", args: { conversationId, termsDigest: view.chatAuthorization!.termsDigest } })).ok).toBe(true);
    for (const [i, text] of ["Draft a sweep, a triage flow and a thread.", "Draft a dynamic workflow to check invoices."].entries()) {
      expect((await send(text, "work-" + i)).ok).toBe(true);
      await runtime.pass();
      await vi.waitFor(() => expect(runtime.domain.snapshot(actor, conversationId).messages.at(-1)?.status).toBe("answered"));
    }
    const proposals = store.listLeadProposals(threadId);
    expect(proposals.map(p => String(p.payload.operation)).sort((a, b) => a.localeCompare(b))).toEqual(["direct_chat_start", "flow_create", "flow_create", "sweep_file"]);
    expect(proposals.every(p => p.state === "pending" && p.payload.repo === "/shop")).toBe(true);
    expect(proposals.find(p => p.payload.operation === "sweep_file")?.payload.request).toMatchObject({ communication: "crew" });
    expect(drafted).toBe(true);
    expect(store.listFlows(["/shop"])).toEqual([]);
    expect((await runtime.execute(actor, { operation: "show", args: { conversationId } })).snapshot?.chatAuthorization?.waitingReason).toMatch(/daily/i);
  } finally { await runtime.close(); store.close(); }
});
