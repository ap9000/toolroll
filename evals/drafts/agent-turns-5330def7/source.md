# agent-turns-5330def7

Captured by `toolroll evals capture` from 5330def78141dab3d7ffbe314e3a193e84f4f13d: Release 0.9.208

- The fixture is src/agent-turns.ts, src/stream-scope.ts from 991f9aeb400c11ae4f946ebfff2ebcb13fbffc68, the commit before it.
- The hidden check is 23 calls made by src/agent-turns.test.ts.  With 17 calls a person added. The right answers are the fixed version's.

Expected: pass (the files stand alone, and the version before the fix fails every time).

## What the fix changed

The goal in case.json has to ask for each of these 12 answers, or no one could know it.

```text
toolCallsOf({"type":"assistant","message":{"content":[{"type":"server_tool_use","id":"srv_1","name":"web_search","input":{"query":"vitest"}},{"type":"web_search_tool_result","tool_use_id":"srv_1","content":[]}]}})
  should be {"opened":[{"id":"srv_1","kind":"tool"}],"closed":["srv_1"]}
  was {"opened":[],"closed":[]}
turnSignalOf({"type":"tool_result","tool_id":"g1","status":"success"})
  should be "busy"
  was null
toolCallsOf({"type":"tool_use","tool_id":"g1","tool_name":"google_web_search","parameters":{"query":"q"}})
  should be {"opened":[{"id":"g1","kind":"tool"}],"closed":[]}
  was {"opened":[],"closed":[]}
toolCallsOf({"type":"tool_result","tool_id":"g1","status":"success"})
  should be {"opened":[],"closed":["g1"]}
  was {"opened":[],"closed":[]}
toolCallsOf({"type":"assistant","message":{"content":[{"type":"server_tool_use","id":"srv_2","name":"web_search","input":{"query":"q"}}]}})
  should be {"opened":[{"id":"srv_2","kind":"tool"}],"closed":[]}
  was {"opened":[],"closed":[]}
toolCallsOf({"type":"assistant","message":{"content":[{"type":"web_search_tool_result","tool_use_id":"srv_2","content":[]}]}})
  should be {"opened":[],"closed":["srv_2"]}
  was {"opened":[],"closed":[]}
toolCallsOf({"type":"user","message":{"content":[{"type":"web_search_tool_result","tool_use_id":"srv_2","content":[]}]}})
  should be {"opened":[],"closed":["srv_2"]}
  was {"opened":[],"closed":[]}
toolCallsOf({"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{}},{"type":"server_tool_use","id":"srv_2","name":"web_search","input":{"query":"q"}},{"type":"tool_use","id":"t2","name":"Read","input":{}}]}})
  should be {"opened":[{"id":"t1","kind":"command"},{"id":"srv_2","kind":"tool"},{"id":"t2","kind":"tool"}],"closed":[]}
  was {"opened":[{"id":"t1","kind":"command"},{"id":"t2","kind":"tool"}],"closed":[]}
toolCallsOf({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1"},{"type":"web_search_tool_result","tool_use_id":"srv_2","content":[]}]}})
  should be {"opened":[],"closed":["t1","srv_2"]}
  was {"opened":[],"closed":["t1"]}
toolCallsOf({"type":"tool_use","tool_id":"g2","tool_name":"run_shell_command","parameters":{"command":"ls"}})
  should be {"opened":[{"id":"g2","kind":"command"}],"closed":[]}
  was {"opened":[],"closed":[]}
toolCallsOf({"type":"tool_use","tool_id":"g3","tool_name":"read_file","parameters":{}})
  should be {"opened":[{"id":"g3","kind":"tool"}],"closed":[]}
  was {"opened":[],"closed":[]}
toolCallsOf({"type":"tool_result","tool_id":"g2","status":"error"})
  should be {"opened":[],"closed":["g2"]}
  was {"opened":[],"closed":[]}
```

## What a person checks

- The goal asks for every answer listed above.
- Every demand in the goal has a hidden check. A demand none of them covers lets a wrong solution pass, and nothing here can notice that: read CALLS in oracle.mjs against the goal, one demand at a time. Capture again with `--calls <file>` to add calls (the fixed version answers them), or cut the demand.

## Status

Draft: no canonical campaign counts it. Once the goal is right, a person moves this folder to `evals/cases/`, lists it in `evals/manifest.json` and puts their name in `validatedBy`, in a release the owner approves.
