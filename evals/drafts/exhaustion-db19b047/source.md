# exhaustion-db19b047

Captured by `toolroll evals capture` from db19b047235f7f222a8e5406945d35747caff2ba: Release 0.9.197: work keeps going through quiet stretches, restarts and used-up plans

- The fixture is src/exhaustion.ts from 1c20d4f4723294e6e5d2217ebcf5b00f15f800a5, the commit before it.
- The hidden check is 23 calls made by src/exhaustion.test.ts. The right answers are the fixed version's.

Expected: pass (the file stands alone, and the version before the fix fails every time).

## What the fix changed

The goal in case.json has to ask for this answer, or no one could know it.

```text
classifyTerminal({"terminal":{"failed":true,"text":"You've hit your weekly limit · resets 12am (America/Los_Angeles)\n","code":null},"run":{"provider":"codex","authMode":"subscription","version":"2.1.290 (Claude Code)"}})
  should be "transient-throttle"
  was "not-exhausted"
```

## Status

Draft: no canonical campaign counts it. Once the goal is right, a person moves this folder to `evals/cases/`, lists it in `evals/manifest.json` and puts their name in `validatedBy`, in a release the owner approves.
