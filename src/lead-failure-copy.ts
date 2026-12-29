/**
 * Shared plain-English copy for stopped, timed-out, and failed Lead turns. Kept free of store/engine imports so
 * `store.ts`, `lead.ts`, `lead-queue.ts`, `lead-join.ts`, and `companion/chat.ts` all report the exact same words.
 */
import type { LeadFailureDetail } from "./lead-latency-schema.js";

export function leadTimeoutNotice(keptProposals: boolean): string {
  return "The reply took too long and was stopped. " + (keptProposals ? "Review the proposals below." : "Send your message again.");
}

/** What stands in the thread for an answer its person stopped. */
export const LEAD_STOPPED_NOTICE = "You stopped this answer.";

/** Why a reply did not finish, in the same three parts: what happened, what it means, one next step. */
export const LEAD_FAILURE_COPY = {
  stopped: LEAD_STOPPED_NOTICE,
  superseded: "A newer conversation replaced this reply before it finished. Nothing it proposed was kept. Send your message again if you still need an answer.",
  conversationEnded: "This conversation ended before the reply finished. Nothing it proposed was kept. Start a new chat if you still need an answer.",
  rotated: "Your sign-in changed while the lead was answering, so the reply stopped. Nothing it proposed was kept. Sign in again, then send your message again.",
  crashed: "Toolroll restarted before this reply finished. Send your message again if you still need an answer.",
  takenBack: "You took this message back.",
  ended: "Your access changed while the lead was answering, so the reply stopped. Nothing it proposed was kept. Sign in again or restore access, then send your message again.",
  tooLong: leadTimeoutNotice(false),
  secretRead: "Something the lead read looked like a password or key, so it stopped before sending it anywhere. Nothing was kept. Remove the password or key from that task or note, then ask again.",
  secretReply: "The lead's reply contained something that looked like a password or key, so it was thrown away. Nothing was kept. Ask again, without asking for a password or key.",
  notStarted: "The reply couldn't be started. Nothing was kept or charged. Send your message again.",
  notInstalled: "The chat app the lead uses isn't installed on this computer, so it couldn't answer. Nothing was kept. Install it, or choose another provider in Settings → Lead.",
  invalidFormat: "The chat provider couldn't produce the required format. Toolroll discarded the reply. Try again.",
  unreadable: "Toolroll couldn't read the answer. Try again.",
  providerFailed: "The chat provider failed. Try again.",
  signIn: "The chat provider couldn't answer; its sign-in may have expired. Nothing was kept. Sign in to it again on this computer, then send your message again.",
  refused: "The chat provider turned the request down. Try again in a minute.",
  lost: "The chat provider stopped responding. Send your message again.",
  overReserved: "The reply exceeded its spending limit. Try a smaller request.",
  empty: "The lead sent back an empty answer. Nothing was kept. Send your message again.",
  unusable: "The lead's answer couldn't be used, so it was thrown away. Nothing was kept. Send your message again.",
  cutOff: "The reply was cut off before it finished (output limit reached). Nothing it proposed was kept. Ask me to continue or retry with a narrower request.",
  declined: "The chat provider declined to answer that request. Nothing was kept. Rephrase your message and try again.",
} as const;

/** A failed turn's saved reason as plain words, for a surface that reads the turn back later (a restart, a delivery retry).
 * Its saved detail (v158), when known, names the exact cause the person saw live ("not installed", "sign-in expired"). */
export function leadFailureText(reason: string | null, detail: LeadFailureDetail | null = null): string {
  if (reason === "provider-error" && detail === "lost") return LEAD_FAILURE_COPY.lost;
  if (reason === "provider-error" && detail === "not-installed") return LEAD_FAILURE_COPY.notInstalled;
  if (reason === "provider-error" && detail === "sign-in") return LEAD_FAILURE_COPY.signIn;
  switch (reason) {
    case "over-reservation": case "over-budget": return LEAD_FAILURE_COPY.overReserved;
    case "timeout": return LEAD_FAILURE_COPY.tooLong;
    case "crashed": return LEAD_FAILURE_COPY.crashed;
    case "malformed-reply": return LEAD_FAILURE_COPY.unreadable;
    case "secret-refused": return LEAD_FAILURE_COPY.secretReply;
    case "revoked": return LEAD_FAILURE_COPY.ended;
    case "rotated": return LEAD_FAILURE_COPY.rotated;
    case "ended": return LEAD_FAILURE_COPY.conversationEnded;
    case "taken-back": return LEAD_FAILURE_COPY.takenBack;
    case "stopped": return LEAD_FAILURE_COPY.stopped;
    case "superseded": return LEAD_FAILURE_COPY.superseded;
    case "provider-error": return detail === "refused" ? LEAD_FAILURE_COPY.refused : LEAD_FAILURE_COPY.providerFailed;
    case "max-tokens": case "over-cap": return LEAD_FAILURE_COPY.cutOff;
    case "refusal": return LEAD_FAILURE_COPY.declined;
    case null: default: return "The lead's reply didn't finish. Nothing it proposed was kept. Send your message again.";
  }
}
