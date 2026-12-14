import type { Store } from "../store.js";
import type { Command } from "./wire.js";

type Consent = Extract<Command, { type: "consent" }>;
export function consentSheet(launchId: string, decisionId: string, window: Consent["window"],
  provider: string, task: string | null): Consent {
  const [agent, company] = provider === "claude" ? ["Claude Code", "Anthropic"]
    : provider === "codex" ? ["Codex", "OpenAI"] : ["Codex", "OpenRouter"];
  const work = task ? "task #" + task : "this chat turn";
  return {
    type: "consent", launchId, decisionId, window,
    heading: `Allow ${agent} to view this window?`,
    notice: `Pictures and text of this window will be sent to ${company} while ${work} runs. Toolroll does not keep the pictures or the original screen text in the log. The agent may quote what it sees. ${company} keeps both under its API terms.`,
    exposure: "Everything visible in this window can be seen, including visible passwords, codes and sign-in forms the app doesn't mark as secure.",
    allowed: "Allowed: view only.",
    durations: { launch: task ? "Until this task ends" : "Until this turn ends", "15m": "For 15 minutes" },
    accept: "Allow viewing", cancel: "Cancel",
  };
}

// Only the Mac shows the title and can accept. The ordinary decision surface
// has exactly one narrowing action. No agent prose or window data is persisted.
export const cancelOption = (launchId: string) => "cu_" + launchId;

export function waitingDecision(store: Store, run: number, person: string, launchId: string, now: Date) {
  const id = cancelOption(launchId);
  const decision = store.saveDecision({ run, assignee: person, urgency: "blocking",
    question: "Waiting for you on the Mac: choose the window", recap: "The agent asked to view one window.",
    recommendation: id, options: [{ id, label: "Cancel", consequence: "Keep the window private.", reversible: false }],
  }, now);
  store.bumpWake();
  return decision;
}

export function closePicker(store: Store, launchId: string, now: Date) {
  const result = store.handle.prepare(`UPDATE decision SET state='answered',answered_at=?,answered_by='toolroll'
    WHERE run=(SELECT run_id FROM computer_use_launch WHERE launch_id=?) AND recommendation=? AND state='open'`)
    .run(now.toISOString(), launchId, cancelOption(launchId));
  if (result.changes) store.bumpWake();
}
