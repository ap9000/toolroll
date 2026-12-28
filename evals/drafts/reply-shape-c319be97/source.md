# reply-shape-c319be97

Captured by `toolroll evals capture` from c319be9770ac4039fdc427f16d9501262b65a46f: Release 0.9.119

- The fixture is src/html.ts, src/reply-shape.ts from 46fe04a10d95254bf51283d339fb5da595de3c00, the commit before it.
- The hidden check is 98 calls made by src/reply-shape.test.ts. The right answers are the fixed version's. Left out: 4 calls whose data can't be written down, or to a function the fix added.

Expected: pass (the files stand alone, and the version before the fix fails every time).

## What the fix changed

The goal in case.json has to ask for each of these 2 answers, or no one could know it.

```text
shapeReply("Done. [Review it](/direct-chats/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)", {"appOrigin":"http://127.0.0.1:4180"})
  should be "Done. [Review it](http://127.0.0.1:4180/direct-chats/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)"
  was "Done. [Review it](/direct-chats/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)"
shapeReply("Done. [Review it](/direct-chats/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)", {})
  should be "Done. Review it"
  was "Done. [Review it](/direct-chats/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)"
```

## Status

Draft: no canonical campaign counts it. Once the goal is right, a person moves this folder to `evals/cases/`, lists it in `evals/manifest.json` and puts their name in `validatedBy`, in a release the owner approves.
