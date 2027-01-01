import { expect, test } from "vitest";
import { agentFaceContract } from "../scripts/agent-faces.mjs";
import { avatarAccessories, avatarColors, avatarShapes } from "./team-contract.js";
import { openStore } from "./store.js";
import { TeamLeads } from "./team-leads.js";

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
