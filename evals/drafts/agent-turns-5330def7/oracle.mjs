// The hidden check's own answers (zero dependencies). Run only by the plane's oracle process, never inside a world or
// the fence. Captured by `toolroll evals capture`: the calls the fix's test makes, any a person added,
// and what the fixed version answers to each.
export const files = ["src/agent-turns.ts","src/stream-scope.ts"];
const CALLS = [
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"assistant","message":{"content":[{"type":"server_tool_use","id":"srv_1","name":"web_search","input":{"query":"vitest"}},{"type":"web_search_tool_result","tool_use_id":"srv_1","content":[]}]}}],"answer":{"value":{"opened":[{"id":"srv_1","kind":"tool"}],"closed":["srv_1"]}}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"item.started","item":{"id":"ws_1","type":"web_search","query":"q"}}],"answer":{"value":{"opened":[{"id":"ws_1","kind":"tool"}],"closed":[]}}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"item.completed","item":{"id":"ws_1","type":"web_search","query":"q"}}],"answer":{"value":{"opened":[],"closed":["ws_1"]}}},
  {"module":"src/agent-turns.ts","name":"turnSignalOf","args":[{"type":"tool_result","tool_id":"g1","status":"success"}],"answer":{"value":"busy"}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"tool_use","tool_id":"g1","tool_name":"google_web_search","parameters":{"query":"q"}}],"answer":{"value":{"opened":[{"id":"g1","kind":"tool"}],"closed":[]}}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"tool_result","tool_id":"g1","status":"success"}],"answer":{"value":{"opened":[],"closed":["g1"]}}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"assistant","message":{"content":[{"type":"server_tool_use","id":"srv_2","name":"web_search","input":{"query":"q"}}]}}],"answer":{"value":{"opened":[{"id":"srv_2","kind":"tool"}],"closed":[]}}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"assistant","message":{"content":[{"type":"web_search_tool_result","tool_use_id":"srv_2","content":[]}]}}],"answer":{"value":{"opened":[],"closed":["srv_2"]}}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"user","message":{"content":[{"type":"web_search_tool_result","tool_use_id":"srv_2","content":[]}]}}],"answer":{"value":{"opened":[],"closed":["srv_2"]}}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"user","message":{"content":[{"type":"server_tool_use","id":"srv_2","name":"web_search","input":{"query":"q"}}]}}],"answer":{"value":{"opened":[],"closed":[]}}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{}},{"type":"server_tool_use","id":"srv_2","name":"web_search","input":{"query":"q"}},{"type":"tool_use","id":"t2","name":"Read","input":{}}]}}],"answer":{"value":{"opened":[{"id":"t1","kind":"command"},{"id":"srv_2","kind":"tool"},{"id":"t2","kind":"tool"}],"closed":[]}}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1"},{"type":"web_search_tool_result","tool_use_id":"srv_2","content":[]}]}}],"answer":{"value":{"opened":[],"closed":["t1","srv_2"]}}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"assistant","message":{"content":[{"type":"tool_result","tool_use_id":"t1"}]}}],"answer":{"value":{"opened":[],"closed":[]}}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"tool_use","tool_id":"g2","tool_name":"run_shell_command","parameters":{"command":"ls"}}],"answer":{"value":{"opened":[{"id":"g2","kind":"command"}],"closed":[]}}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"tool_use","tool_id":"g3","tool_name":"read_file","parameters":{}}],"answer":{"value":{"opened":[{"id":"g3","kind":"tool"}],"closed":[]}}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"tool_result","tool_id":"g2","status":"error"}],"answer":{"value":{"opened":[],"closed":["g2"]}}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"item.started","item":{"id":"c1","type":"command_execution"}}],"answer":{"value":{"opened":[{"id":"c1","kind":"command"}],"closed":[]}}},
  {"module":"src/agent-turns.ts","name":"toolCallsOf","args":[{"type":"message","role":"assistant","content":"hi"}],"answer":{"value":{"opened":[],"closed":[]}}},
  {"module":"src/agent-turns.ts","name":"turnSignalOf","args":[{"type":"tool_use","tool_id":"g2"}],"answer":{"value":"busy"}},
  {"module":"src/agent-turns.ts","name":"turnSignalOf","args":[{"type":"init"}],"answer":{"value":"busy"}},
  {"module":"src/agent-turns.ts","name":"turnSignalOf","args":[{"type":"result"}],"answer":{"value":"idle"}},
  {"module":"src/agent-turns.ts","name":"turnSignalOf","args":[{"type":"turn.completed"}],"answer":{"value":"idle"}},
  {"module":"src/agent-turns.ts","name":"turnSignalOf","args":[{"type":"error"}],"answer":{"value":null}},
];
export const inputs = () => CALLS.map(({ module, name, args }, at) => ({ at, module, name, args }));
export const expected = ({ at }) => CALLS[at].answer;
