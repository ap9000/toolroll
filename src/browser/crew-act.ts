import { keyed } from "./mutation-key.js";

/** One act on a crew. Null once it's done, else what to tell the person. */
export async function crewAct(csrf: string, method: string, params: Record<string, unknown>): Promise<string | null> {
  const failed = "Couldn’t confirm the change. Reload and check.";
  try {
    const response = await fetch("/engine/chat/crew", { method: "POST", credentials: "same-origin", signal: AbortSignal.timeout(20_000),
      headers: keyed({ "content-type": "application/json", accept: "application/json", "x-csrf-token": csrf }),
      body: JSON.stringify({ csrf, method, params: { ...params, idempotencyKey: crypto.randomUUID() } }) });
    const reply = await response.json() as { said?: unknown };
    return typeof reply.said === "string" ? reply.said : !response.ok || response.redirected ? failed : null;
  } catch { return failed; }
}
