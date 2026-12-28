// The hidden check's own answers (zero dependencies). Run only by the plane's oracle process, never inside a world or
// the fence. Captured by `toolroll evals capture`: each call the fix's test makes, and what the fixed version answers.
export const files = ["src/agent-turns.ts","src/stream-scope.ts"];
const CALLS = [
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"assistant","message":{"content":[{"type":"server_tool_use","id":"srv_1","name":"web_search","input":{"query":"vitest"}},{"type":"web_search_tool_result","tool_use_id":"srv_1","content":[]}]}}],"answer":{"value":{"opened":[{"id":"srv_1","kind":"tool"}],"closed":["srv_1"]}}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"item.started","item":{"id":"ws_1","type":"web_search","query":"q"}}],"answer":{"value":{"opened":[{"id":"ws_1","kind":"tool"}],"closed":[]}}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"item.completed","item":{"id":"ws_1","type":"web_search","query":"q"}}],"answer":{"value":{"opened":[],"closed":["ws_1"]}}},
  {"module":"src/agent-turns.ts","name":"turnSignalOf","args":[{"type":"tool_result","tool_id":"g1","status":"success"}],"answer":{"value":"busy"}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"tool_use","tool_id":"g1","tool_name":"google_web_search","parameters":{"query":"q"}}],"answer":{"value":{"opened":[{"id":"g1","kind":"tool"}],"closed":[]}}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"tool_result","tool_id":"g1","status":"success"}],"answer":{"value":{"opened":[],"closed":["g1"]}}},
];
export const inputs = () => CALLS.map(({ module, name, args }, at) => ({ at, module, name, args }));
export const expected = ({ at }) => CALLS[at].answer;
