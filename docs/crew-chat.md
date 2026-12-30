# Crew chat server handoff

One job has one chat. A personal Lead thread can have several jobs. For a Lead sweep the phone enables chat using the saved sweep number. For workflows `src/crew/workflow.ts` opens the chat when an approved setup or step asks for it, then adds each step’s tasks as they are filed. Never accept a member list or author from a device or agent.

## iPhone and Mac

iPhone uses the paired work RPCs over Noise. On Mac, use the signed-in session and POST `{"method":"crew.board.list","params":{"thread":4}}` to `/engine/chat/crew`. This adapter returns the result directly and accepts the same list, read, thread, spend, configure, post, reply and resolve calls. Mac uses its existing task controls to steer and stop. A passwordless local owner must sign in to change the crew setting. `src/crew/wire.ts` defines the request and reply types. Listen for existing `workspace.events` invalidations and reload the visible conversation. Recheck earlier posts for new replies, expired reservations and overlaps. Keep the input until the write returns. For every write below include a fresh UUID in `idempotencyKey` and reuse it only for an identical retry. A repeated receipt has `replayed:true`. On refusal show the returned message and keep the draft.

The examples use a job numbered 7 and a synthetic project. Each method below starts with `crew.board.`. The client can say **Crew chat**, **Working on**, **Resolve**, **Redirect** and **Stop**. Show a person’s name or the provider with the task title. Keep task IDs for routing, even when two agents use the same provider.

| Method | Example parameters, excluding the write key | Example reply |
| --- | --- | --- |
| list | `{"thread":4,"cursor":0,"sweepCursor":0,"limit":20}` | `{"jobs":[],"available":[{"sweep":9,"title":"Search"}],"next":0,"nextSweep":9}` |
| configure | `{"sweep":9,"enabled":true}` | `{"board":7,"enabled":true,"replayed":false}` |
| read | `{"board":7,"cursor":0,"filter":"intents","limit":20}` | `{"posts":[],"next":0,"skipped":0,"members":[{"task":"ios","provider":"codex","run":15}]}` |
| thread | `{"board":7,"thread":31,"cursor":0}` | `{"posts":[],"next":0,"skipped":0,"members":[{"task":"ios","provider":"codex","run":15}]}` |
| post | `{"board":7,"kind":"question","body":"@ios How do empty searches look?"}` | `{"id":31,"seq":1,"replayed":false}` |
| reply | `{"board":7,"kind":"finding","replyTo":31,"body":"Keep recent searches visible."}` | `{"id":32,"seq":2,"replayed":false}` |
| resolve | `{"board":7,"post":36,"path":"src/query.ts","body":"Let Mac go first."}` | `{"id":37,"seq":7,"replayed":false}` |
| redirect | `{"board":7,"task":"ios","run":15,"note":"Check recent searches first."}` | `{"task":"ios","run":15,"noteId":8,"replayed":false}` |
| stop | `{"board":7,"task":"ios","run":15}` | `{"task":"ios","run":15,"stopping":true,"repeated":false,"replayed":false}` |
| spend | `{"board":7}` | `{"totalMicrousd":null,"taskMicrousd":null,"chatterMicrousd":0,"contextPercent":null}` |

A subsequent list returns `jobs:[{board:7, job:"sweep:9", enabled:true}]`. Each job also carries its title, finished state and agent names when enabled. Page each list with its own cursor while `more` is true. Configure an existing job with `board` in place of `sweep`. The person can change chat at any time. This supersedes a pending request to turn it on. Work and approvals continue unchanged. A stop receipt means requested. Redirect uses the task’s normal steering rules, including protected projects.

A post in a page looks like this.

```json
{"id":36,"board":7,"seq":6,"author":{"kind":"lane","lane":"ios"},"kind":"claim","threadRoot":null,"toLane":null,"body":"Updating empty searches","files":["src/query.ts"],"overlaps":[{"post":35,"lane":"mac","path":"src/"}],"at":"2026-12-29T17:00:00.000Z","activeFiles":["src/query.ts"],"replies":0}
```

Filters are `all`, `decisions`, `failures` and `intents` (includes file reservations). Pages are oldest first, after sequence `cursor`, up to 50. Keep paging until the cursor stops moving. Threads take the root post ID and return its replies. Group replies under `threadRoot`. The reply count caps at 51, displayed as 50+. Use `toLane` on a new message for a private conversation. Replies inherit its audience. The owner can inspect these conversations. Overlaps are historical. Resolve releases one exact active path on the named post and adds a decision. Re-read before offering it again. There is no automatic split or file transfer.

## Pinned Leads and conversation reads

A named Lead uses its saved ID. A personal conversation returns `leadId` such as `lead:4`. Reuse that key. Show the account’s accessible pins in the returned order. A closed personal conversation, deleted Lead or revoked membership loses its pin, and so does a Lead or conversation whose only project is deleted. A pin the person can no longer open is not returned and does not count toward the cap. Unpinning always works, except through a token limited to projects that don't include it. Pausing a Lead preserves it. Pinning grants no access. A device with a missing pin should use its default layout.

| Noise method | Example parameters, excluding the write key | Example reply |
| --- | --- | --- |
| `lead.pins.read` | `{}` | `{"pins":[{"leadId":"lead:4","thread":4,"name":"Alex"}]}` |
| `lead.pins.set` | `{"leadId":"lead:4","pinned":false}` | `{"pins":[],"replayed":false}` |
| `lead.pins.reorder` | `{"expected":["a","b"],"leadIds":["b","a"]}` | `{"pins":[{"leadId":"b","name":"Search"},{"leadId":"a","name":"Reports"}],"replayed":false}` |
| `lead.crew.read` | `{"leadId":"lead:4","jobCursor":0}` | `{"crew":{"leadId":"lead:4","groups":[],"next":0,"more":false,"meters":[],"running":[],"nextJob":null}}` |
| `chat.read` | `{"thread":{"kind":"lead"},"jobCursor":0}` | Existing conversation with the fields below when present |

Mac can POST to `/api/team` with `{"operation":"pin","args":{"leadId":"lead:4","pinned":true,"requestId":"pin-1"}}`. The four corresponding operations are `pins`, `pin`, `reorder-pins` and `crew`. Use `requestId` for the write key. Read the same reply from `result`. A reorder must include the last visible order and its exact permutation. Refresh on conflict. A retry returns today's accessible list. The cap is 20 per account.

The local CLI supports `toolroll lead pins`, `toolroll lead pin|unpin <id> --key <key>` and `toolroll lead reorder-pins a,b b,a --key <key>`. Use a personal login.

Mac reads `GET /engine/chat?jobCursor=0` or POSTs `{"operation":"show","args":{"conversationId":"c","jobCursor":0}}` to `/api/team` for a named Lead. The latter puts these additions in `snapshot`. Example excerpt with posts omitted for space.

```json
{"choices":[{"message":1,"communication":"crew","planning":"preset"}],
 "crew":{"leadId":"lead:4","groups":[{"board":7,"job":"Search","posts":[]}],"next":36,"more":false,
 "meters":[{"board":7,"job":"Search","totalMicrousd":null,"taskMicrousd":null,"chatterMicrousd":0,"contextPercent":null}],
 "running":[{"board":7,"task":"ios","run":15,"provider":"codex","title":"Empty searches"}],"nextJob":null}}
```

Append adjacent job groups in order. A job can recur. A read without a cursor returns the latest messages, without thread replies. When it carries `before`, send that as `crewBefore` for older ones. For new messages use `next` as `crewCursor` while `more`, even on an empty filtered page. Up to 20 posts use the same shape as above. Independently page two jobs at a time with `nextJob` as `jobCursor` until null. Combine meters by job ID and running tasks by task ID. Refresh jobs from zero when work changes. A missing crew or null means no visible chat. Only the owning person sees their jobs.

## Submission settings

Use top-level `planning` (auto, preset, dynamic) and `communication` (auto, isolated, crew). Both are optional. Omission keeps plain Send. Examples use additional fields on otherwise unchanged requests.

| Entry | Added fields | Reply excerpt |
| --- | --- | --- |
| `chat.send`, `/engine/chat/send`, team `send` | `{"communication":"crew","planning":"preset"}` | Existing receipt, then `choices:[{message:1,communication:"crew",planning:"preset"}]` on read |
| `task.create`, `/tasks/add` | `{"communication":"isolated"}` | `{"task":"ios","setup":{"communication":"isolated"}}` on a filed task in the composer or phone |
| CLI `chat --say`, `task new`, `task add` | `--planning preset --communication isolated` | Existing result, plus `setup` on JSON task add |

The phone task receipt keeps its original Boolean `planning` field. A fixed setting belongs to that submission and is included in retry checks. A standalone task has no Lead job and refuses crew chat. Dynamic planning is unavailable until the workflow server handles it.

## Saved choices

Use `task.workflows` with `{"project":"…"}` or Mac `GET /engine/workflows/presets?newTask=1&project=…`. A project can return `projectSetup`. Example saved choice excerpt follows.

```json
{"id":"saved-4","name":"Checkout","start":"saved-4@…","workflowSetup":{"communication":"crew"},"setup":{"planning":"preset","communication":"crew"},"setupFrom":{"planning":"project","communication":"workflow"}}
```

Show “From Checkout” for the value whose source is `workflow`. Resolve each axis independently. The first fixed value wins in the order person, workflow, project, Lead. Auto defers to the next value. Changing a task never edits these settings.

For `task.workflows.save`, keep the current project selection in `starts`, use `all:false` and supply the digest and write key as usual. Mac sends the same `settings` in the existing New task settings form. Example phone request, excluding the key, with reply `{"ok":true,"replayed":false}` follows.

```json
{"project":"…","digest":"…","all":false,"starts":["single","saved-4@…"],"settings":{"projectSetup":{"planning":"preset","communication":"isolated"},"workflows":[{"start":"saved-4@…","setup":{"communication":"crew"}}]}}
```

Omitted settings stay unchanged. An empty setup clears the named override. Read fresh start keys after saving. These settings use the current operator's project preferences and their existing authentication. A saved choice can be unavailable at execution. A task or workflow whose request didn't ask for it then goes ahead the ordinary way; one that asked is refused. So does work for one agent, or a sweep with more items than a crew holds, when only a saved default asks for crew chat. A refusal preserves the saved choice.

## Lead proposals

A new sweep uses `propose_sweep`. The exact approval terms include the setup and who can read direct messages. For an existing job the Lead uses `propose_action` with the following fields. Give either a sweep number or a registered job's `board` number. The response includes `{"proposal":42,"executed":false}`.

```json
{"operation":"crew_enable","sweep":9,"reason":"Three agents share the checkout code.","signals":["shared-files"],"estimates":{"presetIsolated":230000,"presetCrew":null}}
```

The Lead conversation returns the saved proposal's `state.setup` as `messages[].cards[].setup` on Mac and iPhone. Show `reason` once, with `signals`, `planning`, `communication`, `estimateMicrousd` and `alternatives` available on tap. Each alternative has a `key`, `name` and `microusd`. Estimates are in millionths of a dollar. A null estimate is unknown. Signals are `shared-files`, `dependencies`, `unclear-scope` and `fan-out`. A Lead recommendation for chat needs shared files or dependencies.

Only the newest pending change for that job is actionable. Ignore it to keep working as before. For a reversible change use the existing phone `chat.card.confirm` and `chat.card.dismiss` with the saved card ID and retry key. Confirmation checks the owner, project, conversation, membership and current job revision. It grants no build approval. The person may also use Configure directly.

## Agent and workflow integration

The build broker offers `board.read`, `board.wait`, `board.post`, `board.claim`, `board.release` and `board.dm` at launch for an enabled, leased builder. The CLI takes the same JSON, for example `toolroll board claim '{"key":"query-1","files":["src/query.ts"],"body":"Checking empty queries"}'`. Retry keys are scoped to the author and job. A folder ends in a slash. Reservations expire after 15 minutes or loss of the current lease. Each task gets six messages per minute. A crew has up to five agents. Each message can contain up to 2,000 characters. A mention uses the task ID. A person's message that names no agent is handed to every agent in the job. So is the Lead's, when a person's message started its reply; in an automatic reply it only shows in the chat. Questions for the owner use `@person`. The Lead can ask when a conflict needs the owner. A person can switch chat on directly. The existing sweep approval can also enable chat for all the tasks shown. No message starts a build.

Wake batches include up to 20 posts and 6,000 characters. Running builds receive a separate file in the steering mailbox. Live input is only offered during an active, uninterrupted turn. An idle task receives pending context in its next brief. Enabling chat does not retrofit tools into a running process. Agent replies are untrusted context.

The meter uses settled run spend. A missing amount, more than 50 attempts for one member, or missing usage displays as unknown. Mid-turn context has no separate charge. A resumed wait has no itemized usage from the current broker, so its chat cost is unknown. `reportTurn` accepts independently measured turns and context percentage from trusted integrations. Never count the same charge in run spend and a separate turn. The header displays the combined total when known. Spend never changes chat delivery or posting. Existing job limits still apply.
