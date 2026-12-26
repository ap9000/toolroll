import { executeLeadTool, type LeadToolContext } from "../src/lead-tools.js";
import { pageRefsFor } from "../src/lead-pages.js";
import { createPage, pageProjectId } from "../src/pages.js";
import { verifyApproverStanding } from "../src/principal.js";
import type { Store } from "../src/store.js";

export function editedReply(store: Store, repo: string, approver: string, now: Date, slug = "receipt") {
  const approverGeneration = store.accountOf(approver)!.generation;
  const checked = verifyApproverStanding(store, approver, approverGeneration, [repo], "personal");
  if (!checked.ok) throw Error(checked.reason);
  const { who } = checked, credentialKey = "k".repeat(64);
  const session = store.mintLeadSession({ approver, approverGeneration, credentialKey, ceilingMicrousd: 10000,
    ceilingDigest: who.ceilingDigest, termsDigest: "t".repeat(64) }, now);
  const thread = store.openLeadThread(approver, who, now).thread.id;
  const turn = store.openLeadTurn({ approver, principal: who, session, thread, credentialKey, reservedMicrousd: 10,
    dailyTurns: 50, weeklyCeilingMicrousd: 10000, deadlineMs: 1000 }, now);
  if (!turn.ok || !store.startLeadTurn(turn.id, now).ok) throw Error("Couldn’t start the Lead");
  const body = "## Discounts\nOne per order.";
  const made = createPage(repo, slug, { actor: approver, rationale: "Review", now, title: "Receipt totals", body });
  if (!made.ok) throw Error(made.message);
  const ctx: LeadToolContext = { store, who, thread, turn: turn.id, now, step: 1, readDecisions: new Map(), draft: () => null };
  const read = executeLeadTool(ctx, "page_read", { slug });
  if (!read.ok) throw Error(read.message);
  const [section] = (read.body as { sections: object[] }).sections;
  ctx.step++;
  const result = executeLeadTool(ctx, "page_edit", { slug, ...section, expected_digest: made.page.digest,
    operation: "replace", value: "Two per order.", rationale: "Update policy" });
  if (!result.ok) throw Error(result.message);
  const reply = String(pageRefsFor(store, approver, [repo], [turn.id]).get(turn.id)![0]!.id);
  return { reply, project: pageProjectId(repo)!, slug, body };
}
