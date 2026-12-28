import { briefly, isDatabaseBusy, type Store } from "../store.js";
import { expired, recordStep, settleStep, stepDigest, withdrawSteps } from "../turbo.js";
import { turboPaths } from "./turbo-paths.js";
import type { ChatTurnSpec } from "./chat-turn.js";

/** A step as its agent describes it. `use` is the agent's own id for it, `cwd` the folder it runs in, if it says. */
export type Step = { use: string; tool: string; input: Record<string, unknown>; cwd: string | null };
export type Answer = { allow: true } | { allow: false; message: string };
type Request = { id: string; answer: (answer: Answer) => void };
type Waiting = ReturnType<typeof recordStep> & { cwd: string | null; request?: Request };
const handled = "This step was already handled.";

/**
 * Where every Turbo step of one turn is judged, saved and answered, whichever agent takes it. An agent that asks once
 * calls `ask`. One that shows a step before it asks (Claude's hook) calls `look` first, and `ask` holds it to that: the
 * same step, the same input, the same folder if it names one, and only while the permission still applies. The gate closes the store it is given.
 */
export function turboGate(store: Store, turn: NonNullable<ChatTurnSpec["tools"]>, clone: string, clock: () => Date, idle: () => void, fail: () => void) {
  const automatic = new Map<string,{id:number; digest:string; cwd:string | null}>();
  const waiting = new Map<string, Waiting>();
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  function poll() {
    try { briefly(store,() => {
      for (const [use, step] of waiting) {
        const now = clock();
        if (expired(step.at, now)) settleStep(store,step.id,"expired",now);
        const row = store.handle.prepare("SELECT state,input_digest FROM turbo_step WHERE id=?").get(step.id);
        if (row?.["state"] === "pending") continue;
        if (!step.request && (row?.["state"] === "allowed" || row?.["state"] === "denied") && !expired(step.at,now)) continue;
        waiting.delete(use);
        step.request?.answer(row?.["state"] === "allowed" && row["input_digest"] === step.digest
          ? { allow:true } : { allow:false,message:row?.["state"] === "expired" ? "Nobody answered" : "Not allowed." });
      }
      if (!waiting.size) { clearInterval(timer); timer = undefined; idle(); }
    },25); } catch (error) { if (!isDatabaseBusy(error)) fail(); }
  }
  /** Allowed, refused (with why), or null: a person decides. */
  function judge({ use, tool, input, cwd: folder }: Step, request?: Request): Answer | null {
    const existing = waiting.get(use), prior = automatic.get(use);
    if (use.startsWith("turbo:recheck:") || existing?.request || (!request && (existing || prior)) ||
        (!existing && !prior && store.handle.prepare("SELECT 1 FROM turbo_step WHERE turn_id=? AND tool_use_id=?").get(turn.turnId,use)))
      return { allow:false,message:handled };
    const previous = existing ?? prior;
    if (previous && (previous.digest !== stepDigest(tool,input) || (folder !== null && folder !== previous.cwd))) {
      if (existing) settleStep(store,existing.id,"withdrawn",clock());
      waiting.delete(use);
      automatic.delete(use);
      idle();
      return { allow:false,message:"The requested step changed." };
    }
    const cwd = prior ? prior.cwd : folder;
    const step: Waiting = existing ?? { ...recordStep(store,turn,use,tool,input,turboPaths(clone,cwd),clock(),prior?.id),cwd };
    if (prior) automatic.delete(use);
    if (step.state === "denied") return { allow:false,message:handled };
    if (step.state === "auto") {
      if (!request) automatic.set(use,{id:step.id,digest:step.digest,cwd});
      return { allow:true };
    }
    if (request) step.request = request;
    waiting.set(use,step);
    idle();
    timer ??= setInterval(poll,500);
    return null;
  }
  // Work waits in order while another process holds the database, for about three seconds.
  const queue: { work: () => void; usesStore: boolean }[] = [];
  let retry: NodeJS.Timeout | undefined, tries = 0, draining = false;
  function drain() {
    // Work that an answer adds waits for the work it was added in.
    if (draining) return;
    draining = true;
    try { drainQueue(); } finally { draining = false; }
  }
  function drainQueue() {
    retry = undefined;
    while (queue.length && !closed) {
      const { work, usesStore } = queue[0]!, after = queue.length;
      try {
        if (usesStore) briefly(store,work,25);
        else work();
        queue.shift();
        tries = 0;
      } catch (error) {
        if (!isDatabaseBusy(error) || ++tries > 40) return fail();
        // It starts again whole, so what it added is added again.
        queue.length = after;
        // guard: space out retries of a busy database without holding a lock between them
        retry = setTimeout(drain,50);
        return;
      }
    }
  }
  return {
    pending: () => waiting.size > 0,
    /** Runs `work` after everything before it, again from its start if the database was busy: `look`, `ask` and `cancel` belong in it. */
    run(work: () => void, usesStore = true) { queue.push({ work,usesStore }); if (!retry) drain(); },
    look: (step: Step) => judge(step),
    ask(step: Step, id: string, answer: Request["answer"]) {
      const now = judge(step,{ id,answer });
      if (now) answer(now);
    },
    /** The agent no longer wants this answer, so nobody should be asked for it. */
    cancel(id: string) {
      for (const [use,step] of waiting) if (step.request?.id === id) { settleStep(store,step.id,"withdrawn",clock()); waiting.delete(use); }
      idle();
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(retry); clearInterval(timer);
      try { withdrawSteps(store,turn.turnId,clock()); } finally { store.close(); }
    },
  };
}
