import { briefly, isDatabaseBusy, type Store } from "../store.js";
import { turboPaths } from "./turbo-paths.js";
import { expired, recordStep, settleStep, stepDigest, withdrawSteps } from "../turbo.js";
import type { ChatTurnSpec } from "./chat-turn.js";

type Frame = Record<string, unknown>;
const record = (v: unknown): v is Frame => !!v && typeof v === "object" && !Array.isArray(v);
type Waiting = ReturnType<typeof recordStep> & { request?: string; input?: unknown };
export const initError = "Claude didn’t start Turbo mode. The chat stopped before sending your message.";
export const channelError = "Toolroll couldn’t check this step. The chat stopped.";

export function turboChannel(store: Store, turn: NonNullable<ChatTurnSpec["tools"]>, clone: string, clock: () => Date,
  send: (frame: Frame) => void, prompt: () => void, idle: () => void, fail: (message: string) => void) {
  const automatic = new Map<string,{id:number; digest:string; cwd:string | null}>();
  const waiting = new Map<string, Waiting>();
  let ready = false, closed = false;
  let timeout: NodeJS.Timeout | undefined, timer: NodeJS.Timeout | undefined;
  function reply(id: string, response: Frame) {
    send({ type:"control_response",response:{ subtype:"success",request_id:id,response } });
  }
  function poll() {
    try { briefly(store,() => {
      for (const [use, step] of waiting) {
        const now = clock();
        if (expired(step.at, now)) settleStep(store,step.id,"expired",now);
        const row = store.handle.prepare("SELECT state,input_digest FROM turbo_step WHERE id=?").get(step.id);
        if (row?.["state"] === "pending") continue;
        if (!step.request && (row?.["state"] === "allowed" || row?.["state"] === "denied") && !expired(step.at,now)) continue;
        waiting.delete(use);
        if (step.request) reply(step.request, row?.["state"] === "allowed" && row["input_digest"] === step.digest
          ? { behavior:"allow",updatedInput:step.input }
          : { behavior:"deny",message:row?.["state"] === "expired" ? "Nobody answered" : "Not allowed." });
      }
      if (!waiting.size) { clearInterval(timer); timer = undefined; idle(); }
    },25); } catch (error) { if (!isDatabaseBusy(error)) fail(channelError); }
  }
  function handle(frame: Frame) {
    if (closed) return;
    const request = frame["request"], id = frame["request_id"];
    if (frame["type"] === "control_response") {
      const response = frame["response"];
      if (ready) return;
      if (!record(response) || response["request_id"] !== "init1" || response["subtype"] !== "success") return fail(initError);
      clearTimeout(timeout);
      ready = true;
      prompt();
      return;
    }
    if (ready && frame["type"] === "control_cancel_request" && typeof id === "string") {
      // Claude no longer wants this answer, so nobody should be asked for it.
      for (const [use,step] of waiting) if (step.request === id) { settleStep(store,step.id,"withdrawn",clock()); waiting.delete(use); }
      idle();
      return;
    }
    if (!ready || !record(request) || typeof id !== "string" || !id) return fail(ready ? channelError : initError);
    const hook = request["subtype"] === "hook_callback";
    const body = hook ? request["input"] : request;
    if (!record(body) || (!hook && request["subtype"] !== "can_use_tool")) return fail(channelError);
    const use = request["tool_use_id"], tool = body["tool_name"], input = hook ? body["tool_input"] : body["input"];
    if (typeof use !== "string" || use.length > 512 || !use || typeof tool !== "string" || !record(input)) return fail(channelError);
    const deny = (message: string) => reply(id,hook
      ? { hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:message} }
      : { behavior:"deny",message });
    // Direct Chat is headless. There is no interactive question form, and
    // an approval is never an answer to a question.
    if (tool === "AskUserQuestion") return deny("Ask the user directly in your chat reply.");
    const existing = waiting.get(use), prior = automatic.get(use);
    if (use.startsWith("turbo:recheck:") || existing?.request || (hook && (existing || prior)) ||
        (!existing && !prior && store.handle.prepare("SELECT 1 FROM turbo_step WHERE turn_id=? AND tool_use_id=?").get(turn.turnId,use)))
      return deny("This step was already handled.");
    const previous = existing ?? prior;
    if (previous && previous.digest !== stepDigest(tool,input)) {
      if (existing) settleStep(store,existing.id,"withdrawn",clock());
      waiting.delete(use);
      automatic.delete(use);
      deny("The requested step changed.");
      idle();
      return;
    }
    const cwd = hook && typeof body["cwd"] === "string" ? body["cwd"] : prior?.cwd ?? null;
    const step: Waiting = existing ?? recordStep(store,turn,use,tool,input,turboPaths(clone,cwd),clock(),prior?.id);
    if (prior) automatic.delete(use);
    if (step.state === "denied") return deny("This step was already handled.");
    const auto = step.state === "auto";
    if (auto && hook) automatic.set(use,{id:step.id,digest:step.digest,cwd});
    if (hook) reply(id,{ hookSpecificOutput:{ hookEventName:"PreToolUse",permissionDecision:auto ? "allow" : "ask",permissionDecisionReason:"Turbo mode" } });
    else if (auto) reply(id,{ behavior:"allow",updatedInput:input });
    else { step.request = id; step.input = input; }
    if (!auto) {
      waiting.set(use,step);
      idle();
      timer ??= setInterval(poll,500);
    }
  }
  // Frames wait in order while another process holds the database, for about three seconds.
  const queue: Frame[] = [];
  let retry: NodeJS.Timeout | undefined, tries = 0;
  function drain() {
    retry = undefined;
    while (queue.length && !closed) {
      try {
        // Initialization failures close the store synchronously. Only enter the
        // short SQLite budget after the handshake has succeeded.
        if (!ready) handle(queue[0]!);
        else briefly(store,() => handle(queue[0]!),25);
        queue.shift();
        tries = 0;
      } catch (error) {
        if (!isDatabaseBusy(error) || ++tries > 40) return fail(channelError);
        // guard: space out retries of a busy database without holding a lock between them
        retry = setTimeout(drain,50);
        return;
      }
    }
  }
  return {
    pending: () => waiting.size > 0,
    ready: () => ready,
    start() {
      // guard: bound the initialize handshake before sending any user content
      timeout = setTimeout(() => fail(initError),20_000);
      send({ type:"control_request",request_id:"init1",request:{ subtype:"initialize",
        hooks:{ PreToolUse:[{ matcher:"*",hookCallbackIds:["g1"],timeout:20 }] } } });
    },
    handle(frame: Frame) { queue.push(frame); if (!retry) drain(); },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(timeout); clearTimeout(retry); clearInterval(timer);
      try { withdrawSteps(store,turn.turnId,clock()); } finally { store.close(); }
    },
  };
}
