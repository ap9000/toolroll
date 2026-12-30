import { CREW_LIMITS as L } from "../contracts/crew.js";
import type { Crew } from "./board.js";

export function spend(crew: Crew, board: number) {
  const b = crew.db.prepare("SELECT * FROM crew_board WHERE id=?").get(board)!;
  let known = Number(b.task_cost), unknown = Number(b.unknown_task) > 0;
  for (const m of crew.members(board)) {
    const rows = crew.db.prepare(`SELECT r.cost_unknown,r.tokens_in,r.tokens_out,r.cost_usd,s.microusd FROM run r
      LEFT JOIN run_spend s ON s.run=r.id WHERE r.task_ref=? ORDER BY r.id DESC LIMIT ?`).all(m.task_ref, L.page + 1);
    if (rows.length > L.page) unknown = true;
    for (const r of rows) {
      if (r.cost_unknown || r.microusd == null || (r.tokens_in == null && r.tokens_out == null && r.cost_usd == null)) unknown = true;
      else known += Number(r.microusd);
    }
  }
  const chat = Number(b.chatter);
  return { totalMicrousd: unknown || b.unknown_chat ? null : known+chat, taskMicrousd: unknown ? null : known, chatterMicrousd: b.unknown_chat ? null : chat,
    contextPercent: b.context_percent as number | null };
}

// Only a distinct turn caused by a message counts. Mid-turn delivery has no separate provider charge.
export function reportTurn(crew: Crew, board: number, lane: string, turn: string, kind: "task" | "chatter", cost: number | null, context: number | null = null) {
  if ((cost !== null && (!Number.isSafeInteger(cost) || cost < 0)) || (context !== null && !(context >= 0 && context <= 100))) throw Error("Invalid usage.");
  crew.store.transact(() => {
    const b = crew.access(board, { kind: "lane", lane });
    if (!b?.enabled || !crew.db.prepare("INSERT OR IGNORE INTO crew_spend VALUES(?,?,?,?,?)").run(board, lane, turn, kind, cost).changes) return;
    const field = kind === "task" ? cost === null ? "unknown_task" : "task_cost" : cost === null ? "unknown_chat" : "chatter";
    crew.db.prepare(`UPDATE crew_board SET ${field}=${field}+?, context_percent=? WHERE id=?`).run(cost ?? 1, context, board);
  });
}
