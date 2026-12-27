import type { Store } from "../store.js";
import type { ChatTurnSpec } from "./chat-turn.js";
import { turboGate, type Answer } from "./turbo-gate.js";

type Frame = Record<string, unknown>;
const record = (v: unknown): v is Frame => !!v && typeof v === "object" && !Array.isArray(v);
export const initError = "Claude didn’t start Turbo mode. The chat stopped before sending your message.";
export const channelError = "Toolroll couldn’t check this step. The chat stopped.";

/** Claude's side of the step gate: its control channel, where a hook shows each step before Claude asks to run it. */
export function turboChannel(store: Store, turn: NonNullable<ChatTurnSpec["tools"]>, clone: string, clock: () => Date,
  send: (frame: Frame) => void, prompt: () => void, idle: () => void, fail: (message: string) => void) {
  const gate = turboGate(store,turn,clone,clock,idle,() => fail(channelError));
  let ready = false, closed = false;
  let timeout: NodeJS.Timeout | undefined;
  function reply(id: string, response: Frame) {
    send({ type:"control_response",response:{ subtype:"success",request_id:id,response } });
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
    if (ready && frame["type"] === "control_cancel_request" && typeof id === "string") return gate.cancel(id);
    if (!ready || !record(request) || typeof id !== "string" || !id) return fail(ready ? channelError : initError);
    const hook = request["subtype"] === "hook_callback";
    const body = hook ? request["input"] : request;
    if (!record(body) || (!hook && request["subtype"] !== "can_use_tool")) return fail(channelError);
    const use = request["tool_use_id"], tool = body["tool_name"], input = hook ? body["tool_input"] : body["input"];
    if (typeof use !== "string" || use.length > 512 || !use || typeof tool !== "string" || !record(input)) return fail(channelError);
    const hooked = (permissionDecision: string, permissionDecisionReason: string) =>
      reply(id,{ hookSpecificOutput:{ hookEventName:"PreToolUse",permissionDecision,permissionDecisionReason } });
    const answer = (a: Answer) => reply(id,a.allow ? { behavior:"allow",updatedInput:input } : { behavior:"deny",message:a.message });
    // Direct Chat is headless. There is no interactive question form, and
    // an approval is never an answer to a question.
    if (tool === "AskUserQuestion") {
      const message = "Ask the user directly in your chat reply.";
      return hook ? hooked("deny",message) : answer({ allow:false,message });
    }
    const cwd = hook && typeof body["cwd"] === "string" ? body["cwd"] : null;
    if (!hook) return gate.ask({ use,tool,input,cwd },id,answer);
    const seen = gate.look({ use,tool,input,cwd });
    if (seen?.allow === false) hooked("deny",seen.message);
    else hooked(seen ? "allow" : "ask","Turbo mode");
  }
  return {
    pending: gate.pending,
    ready: () => ready,
    start() {
      // guard: bound the initialize handshake before sending any user content
      timeout = setTimeout(() => fail(initError),20_000);
      send({ type:"control_request",request_id:"init1",request:{ subtype:"initialize",
        hooks:{ PreToolUse:[{ matcher:"*",hookCallbackIds:["g1"],timeout:20 }] } } });
    },
    // Initialization failures close the store synchronously, so frames only use it after the handshake has succeeded.
    handle(frame: Frame) { gate.run(() => handle(frame),ready); },
    close() {
      closed = true;
      clearTimeout(timeout);
      gate.close();
    },
  };
}
