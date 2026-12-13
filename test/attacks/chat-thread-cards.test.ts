/**
 * The thread window's cards (security review of V2-A2, src/server/chat-thread.ts): a message's cards are the lead's
 * proposals for that very turn, each within the viewer's project access, never one still drafting. A person narrowed
 * reading through a token limited to another project never receives that card, and no words of it; the deck and the
 * timeline's decisions already filter so, and the cards match.
 */
import { afterAll, beforeAll, expect, test } from "vitest";
import { mintApiToken } from "../../src/api-tokens.js";
import { trayWorld, type TrayWorld } from "../chat-tray-world.js";

let w: TrayWorld;
beforeAll(async () => { w = await trayWorld({ scoped: true }); }, 60_000);
afterAll(async () => { await w.close(); });

const SECRET_B = "Rotate the B signing keys";
const SECRET_DRAFT = "Half-written idea the lead has not offered";

test("a narrowed viewer's thread shows only the cards within their access, and never a drafting one", async () => {
  const { repoB } = w.scoped!;
  // The lead's turn proposed two more tasks: one in project B (offered), one still drafting in project A.
  const b = w.store.draftLeadProposal({ thread: w.thread, turn: w.turn, kind: "task", payload: { title: SECRET_B, repo: repoB }, ceilingDigest: "d" }, w.clock.now);
  w.store.promoteLeadProposals(w.turn);
  w.store.draftLeadProposal({ thread: w.thread, turn: w.turn, kind: "task", payload: { title: SECRET_DRAFT, repo: w.repo }, ceilingDigest: "d" }, w.clock.now);
  expect(w.store.getLeadProposal(b)?.state).toBe("pending");
  const read = async (auth: Record<string, string>) => {
    const res = await fetch(`${w.base}/engine/chat/thread/${encodeURIComponent(`lead:${w.thread}`)}`, { headers: { ...auth, accept: "application/json" } });
    const text = await res.text();
    // A project-limited token may be answered with the console's own page instead of the window (as the deck answers it);
    // the property holds either way: no card, no word from outside its access.
    const body = text.startsWith("{") ? JSON.parse(text) as { items: ({ kind: "message"; key: string; cards: { label: string; state: string; lines: string[] }[] } | { kind: string })[] } : { items: [] };
    return { status: res.status, text, body };
  };
  const cards = (body: Awaited<ReturnType<typeof read>>["body"]) => body.items.flatMap(one => one.kind === "message" && "cards" in one ? one.cards : []);
  // The operator sees both offered cards, never the drafting one.
  const full = await read({ cookie: w.cookies.alex });
  expect(full.status).toBe(200);
  expect(cards(full.body)).toHaveLength(2);
  expect(full.text).not.toContain(SECRET_DRAFT);
  // Through a token limited to project A: project B's card is gone, with every word of it.
  const minted = mintApiToken();
  w.store.createApiToken({ id: minted.id, account: "alex", name: "limited", secretHash: minted.hash, access: "act", expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "alex", projects: [w.repo] }, w.clock.now);
  const narrowed = await read({ authorization: `Bearer ${minted.token}` });
  expect(narrowed.status).toBe(200);
  expect(cards(narrowed.body).length).toBeLessThanOrEqual(1);
  expect(cards(narrowed.body).every(card => card.lines.join(" ").includes("Fix the two failing checks") || card.lines.length === 0)).toBe(true);
  expect(narrowed.text).not.toContain(SECRET_B);
  expect(narrowed.text).not.toContain(SECRET_DRAFT);
  expect(narrowed.text).not.toContain(repoB);
});
