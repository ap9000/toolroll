# reply-shape-c319be97

Captured by `toolroll evals capture` from c319be9770ac4039fdc427f16d9501262b65a46f: Release 0.9.119

- The fixture is src/html.ts, src/reply-shape.ts from 46fe04a10d95254bf51283d339fb5da595de3c00, the commit before it.
- The hidden check is 122 calls made by src/reply-shape.test.ts.  With 24 calls a person added. The right answers are the fixed version's. Left out: 4 calls whose data can't be written down, or to a function the fix added.

Expected: pass (the files stand alone, and the version before the fix fails every time).

## What the fix changed

The goal in case.json has to ask for each of these 12 answers, or no one could know it.

```text
shapeReply("Done. [Review it](/direct-chats/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)", {"appOrigin":"http://127.0.0.1:4180"})
  should be "Done. [Review it](http://127.0.0.1:4180/direct-chats/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)"
  was "Done. [Review it](/direct-chats/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)"
shapeReply("Done. [Review it](/direct-chats/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)", {})
  should be "Done. Review it"
  was "Done. [Review it](/direct-chats/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)"
shapeReply("Done. [Review it](/direct-chats/0123456789abcdef0123456789abcdef)", {"appOrigin":"https://so.example.com"})
  should be "Done. [Review it](https://so.example.com/direct-chats/0123456789abcdef0123456789abcdef)"
  was "Done. [Review it](/direct-chats/)"
shapeReply("Done. [Review it](/direct-chats/0123456789abcdef0123456789abcdef)", {"appOrigin":"https://so.example.com/"})
  should be "Done. [Review it](https://so.example.com/direct-chats/0123456789abcdef0123456789abcdef)"
  was "Done. [Review it](/direct-chats/)"
shapeReply("Done. [Review it](/direct-chats/0123456789abcdef0123456789abcdef)", {"appOrigin":[null,"ftp://files.example.com","https://so.example.com/","http://127.0.0.1:4180"]})
  should be "Done. [Review it](https://so.example.com/direct-chats/0123456789abcdef0123456789abcdef)"
  was "Done. [Review it](/direct-chats/)"
shapeReply("Done. [Review it](/direct-chats/0123456789abcdef0123456789abcdef)", {"appOrigin":["http://127.0.0.1:4180","https://so.example.com"]})
  should be "Done. [Review it](http://127.0.0.1:4180/direct-chats/0123456789abcdef0123456789abcdef)"
  was "Done. [Review it](/direct-chats/)"
shapeReply("Done. [Review it](/direct-chats/0123456789abcdef0123456789abcdef)", {"appOrigin":[null]})
  should be "Done. Review it"
  was "Done. [Review it](/direct-chats/)"
shapeReply("Done. [Review it](/direct-chats/0123456789abcdef0123456789abcdef)", {"appOrigin":["ftp://files.example.com"]})
  should be "Done. Review it"
  was "Done. [Review it](/direct-chats/)"
shapeReply("Done. [Review it](/direct-chats/0123456789abcdef0123456789abcdef)", {"appOrigin":null})
  should be "Done. Review it"
  was "Done. [Review it](/direct-chats/)"
shapeReply("Done. [Review it](/direct-chats/0123456789abcdef0123456789abcdef)")
  should be "Done. Review it"
  was "Done. [Review it](/direct-chats/)"
shapeReply("[One](/direct-chats/0123456789abcdef0123456789abcdef) and [two](/direct-chats/fedcba9876543210fedcba9876543210)", {"appOrigin":"https://so.example.com"})
  should be "[One](https://so.example.com/direct-chats/0123456789abcdef0123456789abcdef) and [two](https://so.example.com/direct-chats/fedcba9876543210fedcba9876543210)"
  was "[One](/direct-chats/0123456789abcdef0123456789abcdef) and [two](/direct-chats/fedcba9876543210fedcba9876543210)"
shapeReply("[One](/direct-chats/0123456789abcdef0123456789abcdef) and [two](/direct-chats/fedcba9876543210fedcba9876543210)")
  should be "One and two"
  was "[One](/direct-chats/0123456789abcdef0123456789abcdef) and [two](/direct-chats/fedcba9876543210fedcba9876543210)"
```

## What a person checks

- The goal asks for every answer listed above.
- Every demand in the goal has a hidden check. A demand none of them covers lets a wrong solution pass, and nothing here can notice that: read CALLS in oracle.mjs against the goal, one demand at a time. Capture again with `--calls <file>` to add calls (the fixed version answers them), or cut the demand.

## Status

Draft: no canonical campaign counts it. Once the goal is right, a person moves this folder to `evals/cases/`, lists it in `evals/manifest.json` and puts their name in `validatedBy`, in a release the owner approves.
