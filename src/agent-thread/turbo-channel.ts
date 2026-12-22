import { dirname, basename, join } from "node:path";
import { lstatSync, realpathSync } from "node:fs";
import type { Store } from "../store.js";
import { expired, recordStep, settleStep, stepDigest, withdrawSteps } from "../turbo.js";
import type { ChatTurnSpec } from "./chat-turn.js";

// Never treat a dangling symlink or an unreadable ancestor as a new file.
export function resolveTurboPath(absolute: string): string | null {
  let dir = absolute;
  const suffix: string[] = [];
  while (true) {
    try {
      if (lstatSync(dir, { throwIfNoEntry: false })) return join(realpathSync.native(dir), ...suffix);
    } catch { return null; }
    if (dirname(dir) === dir) return null;
    suffix.unshift(basename(dir));
    dir = dirname(dir);
  }
}

export function isNewTurboFile(absolute: string) {
  return !lstatSync(absolute, { throwIfNoEntry: false });
}

type Frame = Record<string, unknown>;
const record = (v: unknown): v is Frame => !!v && typeof v === "object" && !Array.isArray(v);
type Waiting = ReturnType<typeof recordStep> & { request?: string; input?: unknown };
export const initError = "Claude didn’t start Turbo mode. The chat stopped before sending your message.";
export const channelError = "Toolroll couldn’t check this step. The chat stopped.";

export function turboChannel(store: Store, turn: NonNullable<ChatTurnSpec["tools"]>, clone: string, clock: () => Date,
  send: (frame: Frame) => void, prompt: () => void, idle: () => void, fail: (message: string) => void) {
  const waiting = new Map<string, Waiting>();
  let ready = false, closed = false;
  let timeout: NodeJS.Timeout | undefined, timer: NodeJS.Timeout | undefined;
  function reply(id: string, response: Frame) {
    send({ type:"control_response",response:{ subtype:"success",request_id:id,response } });
  }
  function poll() {
    try {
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
    } catch { fail(channelError); }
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
    if (!ready || !record(request) || typeof id !== "string" || !id) return fail(ready ? channelError : initError);
    const hook = request["subtype"] === "hook_callback";
    const body = hook ? request["input"] : request;
    if (!record(body) || (!hook && request["subtype"] !== "can_use_tool")) return fail(channelError);
    const use = request["tool_use_id"], tool = body["tool_name"], input = hook ? body["tool_input"] : body["input"];
    if (typeof use !== "string" || use.length > 512 || !use || typeof tool !== "string" || !record(input)) return fail(channelError);
    const existing = waiting.get(use);
    if (!existing && !hook && store.handle.prepare("SELECT 1 FROM turbo_step WHERE turn_id=? AND tool_use_id=?").get(turn.turnId,use)) {
      reply(id,{ behavior:"deny",message:"This step was already handled." });
      return;
    }
    if (existing && (hook || existing.request)) return fail(channelError);
    if (existing && existing.digest !== stepDigest(tool,input)) {
      settleStep(store,existing.id,"withdrawn",clock());
      waiting.delete(use);
      reply(id,{ behavior:"deny",message:"The requested step changed." });
      idle();
      return;
    }
    const step: Waiting = existing ?? recordStep(store,turn,use,tool,input,{ clone, resolvePath:resolveTurboPath, isNewFile:isNewTurboFile },clock());
    const auto = step.state === "auto";
    if (hook) reply(id,{ hookSpecificOutput:{ hookEventName:"PreToolUse",permissionDecision:auto ? "allow" : "ask",permissionDecisionReason:"Turbo mode" } });
    else if (auto) reply(id,{ behavior:"allow",updatedInput:input });
    else { step.request = id; step.input = input; }
    if (!auto) {
      waiting.set(use,step);
      idle();
      timer ??= setInterval(poll,500);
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
    handle(frame: Frame) { try { handle(frame); } catch { fail(channelError); } },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(timeout); clearInterval(timer);
      try { withdrawSteps(store,turn.turnId,clock()); } finally { store.close(); }
    },
  };
}
