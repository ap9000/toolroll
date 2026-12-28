# agent-turns-5330def7

Captured by `toolroll evals capture` from 5330def78141dab3d7ffbe314e3a193e84f4f13d: Release 0.9.208

- The fixture is src/agent-turns.ts, src/stream-scope.ts from 991f9aeb400c11ae4f946ebfff2ebcb13fbffc68, the commit before it.
- The hidden check is 6 calls made by src/agent-turns.test.ts. The right answers are the fixed version's.

Expected: pass (the files stand alone, and the version before the fix fails every time).

## What the fix changed

The goal in case.json has to ask for each of these 4 answers, or no one could know it.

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
```

## Status

Draft: no canonical campaign counts it. Once the goal is right, a person moves this folder to `evals/cases/`, lists it in `evals/manifest.json` and puts their name in `validatedBy`, in a release the owner approves.
