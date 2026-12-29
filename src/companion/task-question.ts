import { createHash } from "node:crypto";
import { QUESTION_MAX } from "../agent-board.js";
import { launchHoldSentence } from "../launch-failures.js";
import { STORAGE_HOLD_PREFIX } from "../needs-you.js";
import { askingAgent } from "../provider-auth.js";
import type { Store } from "../store.js";
import { phoneChatText } from "./direct-chat.js";

function taskDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// A live ask belongs to one attempt. A later review must still show the question on its source build.
export function taskQuestion(store: Store, ref: number, repo: string | null, run: number | null) {
  if (run === null) return null;
  const row = store.handle.prepare(`SELECT q.id, q.question, q.key, q.closed_how, q.attempt_key
    FROM agent_question q JOIN run r ON r.id=q.run AND r.task_ref=q.task_ref AND r.attempt_key=q.attempt_key
    WHERE q.run=? AND q.task_ref=? AND r.role='builder'
    AND (q.closed_at IS NOT NULL OR r.outcome IS NULL)
    ORDER BY q.closed_at IS NOT NULL, q.closed_how='answered', CASE WHEN q.closed_at IS NULL THEN q.id ELSE -q.id END LIMIT 1`).get(run, ref);
  if (!row) return null;
  const id = Number(row["id"]), text = phoneChatText(String(row["question"]), QUESTION_MAX);
  const closed = row["closed_how"] === "answered" ? "Someone answered this question."
    : row["closed_how"] === "ended" ? "The build ended without an answer." : null;
  const agent = askingAgent(store, run);
  return { id, run, text, agent, closed, digest: taskDigest([ref, repo, run, id, row["attempt_key"], row["key"], row["question"], text, agent]) };
}

// unhold releases these together, including the launch streak. Pin all of them, even a renewed hold with the same id.
export function phoneHold(store: Store, ref: number, repo: string | null, at: Date) {
  const rows = store.handle.prepare(`SELECT id, owner_kind, owner_id, held_at, until, reason FROM hold
    WHERE task_ref=? AND (owner_kind='operator' OR (owner_kind='backoff' AND owner_id IN (?, ?)))
    ORDER BY id LIMIT 4`).all(ref, `storage:${ref}`, `launch:${ref}`);
  const active = rows.filter(row => row["until"] === null || String(row["until"]) > at.toISOString());
  if (!active.length || rows.length > 3) return null;
  const reason = active.map(row => {
    const words = String(row["reason"]);
    if (row["owner_kind"] === "operator") return words;
    return words.startsWith(STORAGE_HOLD_PREFIX) ? words.slice(STORAGE_HOLD_PREFIX.length) : launchHoldSentence(words);
  }).join("\n");
  return { id: Number(active[0]!["id"]), reason: phoneChatText(reason, 2000), digest: taskDigest([ref, repo, rows, reason]) };
}
