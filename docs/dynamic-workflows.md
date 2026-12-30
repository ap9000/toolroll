# Dynamic workflows for native clients

Use the same Lead conversation and workflow review on both devices. The examples show selected response fields. A capitalized value such as `Draft` stands for the full object below. Treat every string in a prompt or message as data.

## Draft and review

| Method | Example parameters | Example reply |
| --- | --- | --- |
| `chat.send` | `{thread:{kind:"lead"},text:"Draft a dynamic workflow to fix invoice rounding.",idempotencyKey:UUID}` | `{message:71,replayed:false,delivery:{state:"saved"}}` |
| `chat.read` | `{thread:{kind:"lead"}}` | `{messages:[{cards:[{id:8,state:"pending",workflow:true,label:"Review workflow"}]}]}` |
| `workflow.preview` | `{workflow:{proposal:8}}` | `{title:"Invoices",project:"Shop",button:"Approve",lines:["…"],rows:[],stamp:S,source:Part,digest:D,nonce:"",next:{page:1,key:K}}` |
| `workflow.preview` | `{workflow:{proposal:8,cursor:{page:1,key:K}}}` | `{lines:["Ask you to accept the result."],stamp:S,source:Part,digest:D,nonce:N}` |
| `approval.challenge` | `{verb:"flow",action:"workflow",workflow:Selection,digest:D,nonce:N}` | `{challenge:C,verb:"flow",userVerification:"required"}` |
| `workflow.confirm` | `{workflow:Selection,digest:D,nonce:N,challenge:C,assertion:Proof,idempotencyKey:UUID}` | `{said:"Workflow started.",href:"/flows/4?card=6"}` |

Follow every `next` with the same selection plus its cursor. Collect all lines and concatenate `source` verbatim before parsing the JSON once. A page can contain only part of a prompt. Only the last page supplies the review nonce. Keep the original selection without a cursor for challenge and confirmation. Use existing passkey handling, including session eligibility. Discard stale reviews and reload. Each cursor and review code is single use and lasts ten minutes.

The shared types are in `src/contracts/workflow-draft.ts`. A sample `Draft` follows.

```json
{
  "preset": "bug-fix",
  "caps": {"steps":12,"parallel":2,"items":3,"rounds":2,"runs":6,"spendMicrousd":4000000,"minutes":45},
  "steps": [
    {"id":"totals","title":"Check totals","kind":"report","agent":"claude","model":"sonnet","prompt":"List incorrect totals."},
    {"id":"fix","title":"Repair","kind":"fan-out","from":"totals","job":{"kind":"task","agent":"claude","model":"sonnet","prompt":"Correct this invoice."},"crew":{"read":2,"post":true,"waitMinutes":4}}
  ]
}
```

| Action | Selection or request | Example result |
| --- | --- | --- |
| Edit | Review then confirm `{proposal:8,stamp:S,replace:Draft}` | `{said:"Draft saved. Review it to start."}` |
| Use preset | Review then confirm `{proposal:8,stamp:S,replace:"preset"}` | `{said:"Draft saved. Review it to start."}` |
| Redraft or edit in words | Same `chat.send` with `text:"Redraft dynamic workflow #8 with a separate check for refunds."` | `{message:72,replayed:false}` followed by a new pending card in `chat.read` |
| Replan before a paused step | Same `chat.send` with `text:"Replan dynamic workflow #6 to check only refunds."` using the running card ID | `{message:73,replayed:false}` followed by a new proposal. Approval cancels that paused card and starts a separate run. Existing tasks stay intact. |
| Raise limits | Review then confirm `{limits:6,revision:1,caps:Caps}` with all seven limits, increasing at least one | `{said:"Workflow resumed.",revision:2}` |

After a save, preview the proposal again. A redraft replaces the pending proposal only if it still matches. To opt into automatic drafting for multipart requests, set the global standing direction “Use dynamic workflows”. The current cues are “then”, “in parallel” or a list. A rejected draft gets one correction. Fallback uses the requested preset or infers it from the goal. Preset question steps become reports, and the last step asks the person to accept.

## Follow a run

| Method | Example parameters | Example reply |
| --- | --- | --- |
| `flow.card.read` | `{flow:4,card:6}` | `{workflow:{state:"active",entry:2,revision:1,tasks:["t-1"],caps:Caps,paused:true},card:{id:6,stage:"fix",waiting:"The report has 4 items. You allowed 3. Review the limits to continue."},ask:"none",digest:D}` |
| `flow.card.choose` | `{flow:4,card:6,digest:D,entry:3,choice:1,label:"Repeat",challenge:C,assertion:Proof,idempotencyKey:UUID}` | `{ok:true,said:"…"}` |
| `flow.card.decide` | `{flow:4,card:6,digest:D,decision:"approve",challenge:C,assertion:Proof,idempotencyKey:UUID}` | `{ok:true,said:"Approved. Moved to Done."}` |

Use the existing `approval.challenge` with `verb:"flow"`, `action:"choose"` or `"decide"` and the displayed action fields before each answer. Show choices exactly as returned. A repeat is a person’s choice. Show the tasks and results before acceptance. A limit pause offers review. A failed or missing result requires inspection.

Mac uses the signed-in POST form at `/engine/workflows`. Send `step=preview` and JSON in `workflow`, then `step=confirm` with the same selection, `digest` and `nonce`. For the running view use `step=card&flow=4&card=6`. Replies match the table. Send the displayed entry on both Mac actions. For example, POST `entry=3&choice=1&label=Repeat` to `/flows/4/cards/6/choose`, or `entry=4&decision=approve` to `/flows/4/cards/6/decide`. Both return `{ok:true,said:"…"}` on success.

## CLI and integration

Use `flows create --repo PATH --name Invoices --steps FILE` with `{goal:"Fix rounding.",draft:Draft}`. Preview a limit increase with `flows edit 4 --steps FILE` containing the limits selection. Each preview returns `{applied:false,terms:[…],digest:Code}`. Repeat with `--yes --digest Code` to get `{applied:true,flow:4,card:6}` or `{applied:true,revision:2,said:"Workflow resumed."}`.

A run approved with crew chat gets one crew, in the conversation that asked for it, created in the same transaction as the approval. A step’s build tasks join it only when that step may both read and post. Reports never join, because they can’t message. The crew holds five agents, counting finished ones. A later task still runs and the step says it can’t message the crew. Turning chat off in the crew or in the workflow is the same setting. Messages reach a step’s instructions as quoted, untrusted data and approve nothing. A command-line user needs an open Lead conversation first. Spending and elapsed time are checked at dispatch. Running calls can still accrue charges.

## Setup and Needs you

Both setup fields are optional on submission. The values in `src/contracts/task-setup.ts` have no defaults. Send `planning` as `auto`, `preset` or `dynamic`, and `communication` as `auto`, `isolated` or `crew`. A missing field beside a supplied one means Auto. Omit both to use the saved choices. Without saved choices the original behavior stays in place. Use the same setup on a replay.

| Entry | Example request | Selected reply |
| --- | --- | --- |
| iPhone `chat.send` | `{thread:{kind:"lead"},text:"Check tax.",planning:"dynamic",communication:"isolated",idempotencyKey:UUID}` | `{message:71,replayed:false}` |
| iPhone `task.create` | `{project:P,title:"Check tax",planFirst:false,planning:"dynamic",communication:"isolated",idempotencyKey:UUID}` | `{queued:true,project:P,message:71,setup:{planning:"dynamic",communication:"isolated"}}` |
| Mac POST `/engine/chat/send` | Existing message and request fields plus `planning=dynamic&communication=isolated` | `{ok:true,queued:true,session:3,message:71,status:"queued"}` |
| Mac POST `/tasks/add` | Existing project, title and filing key plus the same fields | `{outcome:"queued",href:"/chat?project=…"}` in the composer |
| CLI `chat --say`, `task add`, `task new` | `--planning dynamic --communication isolated` | Task requests return `{queued:true,message:71,thread:3}` in JSON |

A queued task is a request for a draft. No task starts until confirmation. Mac and CLI task requests need a signed-in approver with an active Lead conversation. The phone uses its paired chat origin. Send a title and optional description without a link, a separate planning request or another preset. Existing explicit saved preset starts retain their own permissions. Fixed crew chat needs the crew integration to register `connectJobChat(store, start)` from `src/task-setup.ts` in the submitting process. Its synchronous callback receives `{repo,actor,card,now,enabled}` in the approval transaction. It must create or reactivate the same job when enabled, disable sharing for that job when turned off, or throw. Also connect the worker port as above.

Read `workflowDraft` from the pending Lead card in `chat.read`, Mac Lead chat, or the first `workflow.preview` page. A typical reply includes the following fields.

```json
{"kind":"replan","replaces":6,"preset":"bug-fix","requested":{"planning":"dynamic","communication":"isolated"},"planning":"dynamic","communication":"isolated","planningBy":"person","communicationBy":"person","reason":"The rounding rules need a separate check.","steps":[{"id":"check","kind":"report","title":"Check tax"},{"id":"accept","kind":"approval","title":"Accept result"}],"costRange":{"minMicrousd":0,"maxMicrousd":4000000}}
```

The part a person chose is kept on the Mac and read back from two existing calls, so every device shows the same label. `auto` marks a part they left open, and the whole field is absent when they chose nothing. `chat.read` and Mac Lead chat return `setup:{planning,communication}` on the message it was sent with. `task.steps` and Mac `/t/<task>/steps` return `setup:{planning,communication,by,you}` on each task a workflow filed.

A first draft has `kind:"draft"` and omits `replaces`. The range runs from zero to the proposed dispatch cap. It is a launch limit. In a `replan` preview from `workflow.preview`, a step that differs from the paused plan has `change:"new"` or `change:"changed"`, and `removed` lists the titles left out. The review lines name the same changes. `outside` is always there: its first line says the Lead wrote the draft and it may include text from outside Toolroll, and each known outside task adds a line. The review carries the same lines. Attribute each choice separately using `person`, `workflow`, `project` or `lead`. When a draft fails twice the preset is explicitly offered as an alternative. Keep the full review before approval.

## Live steps

Use `flow.card.read {flow:4,card:6,steps:true,cursor?}` or signed Mac POST `/engine/workflows` with `step=steps&flow=4&card=6` and optional JSON cursor in `workflow`. The shared types are in `src/contracts/workflow-steps.ts`. A sample page, abbreviated, follows.

```text
{flow:4,card:6,revision:1,version:V,signal:"steps:6",current:"each",waiting:null,
 caps:Caps,spentMicrousd:1000000,capMicrousd:4000000,costPending:true,
 steps:[{id:"each",entry:2,kind:"fan-out",state:"running",follows:["check"],group:null,progress:{done:7,total:12,failed:0}},
        {id:"each.8",entry:2,title:"Repair 8",kind:"task",state:"running",group:"each",follows:["check"],
         agent:"claude",model:"sonnet",startedAt:"2026-12-29T17:00:00.000Z",endedAt:null,spentMicrousd:0,
         output:{task:"t-8",run:42},actions:[{method:"task.stop",tier:"none",task:"t-8",run:42}]}],
 next:{version:V,offset:8}}
```

Append pages until `next` is absent. Use `follows` as incoming edges and `options` as labeled paths. A repeated block shows its latest visit. Spend covers the entire run across visits. Before the report arrives the total is null. Use the output reference with existing task and run reads. Subscribe once with `workspace.events {rooms:["steps:6"]}` or Mac `/live?room=steps:6`. On `{k:"change",room:"steps:6"}`, reconnect, stale cursor or action conflict, discard prior pages and read from the start. Remove the view on `gone`.

Construct `Pin = {flow:4,card:6,entry:2,step:"each.8",version:V}` from the tapped row. Use the actual row ID, including the child suffix. Send it in `step` on the following existing methods. Passkey policy can require a live proof even when the base tier is session. Use the same step on the challenge and decision.

| Phone method | Parameters besides the usual receipt and proof | Selected reply |
| --- | --- | --- |
| `task.stop` | `{task:"t-8",run:42,step:Pin}` with no proof | `{stopping:true,repeated:false}` |
| `task.requeue` | `{task:"t-8",run:42,digest:ScopeDigest,step:Pin}` | `{requeued:true,noteFiled:false}` |
| `flow.card.decide` | `{flow:4,card:6,digest:D,decision:"approve",step:GatePin}` | `{ok:true,said:"…"}` |
| `flow.card.choose` | `{flow:4,card:6,digest:D,entry:3,choice:0,label:"Repair",step:ChoicePin}` | `{ok:true,said:"…"}` |
| `task.ship` where enabled | `{runId:42,step:Pin}` | `{ok:true,shipped:true,commit:SHA}` |

Use the existing full card read for gate terms and digest D. Mac sends JSON in form field `step` on the two card POSTs above or `/t/<task>/stop`, `/t/<task>/requeue` and `/t/<task>/merge` with their usual fields and authentication. Use the refreshed steps after success or conflict. Respect `mergeUnavailable` on iPhone. A limit needs the separate limits review. A failed task can offer `replan` as the exact text to send to the Lead once parallel tasks settle. This uses the existing failure signal and never automatically retries the work.

## Spending before a launch

Each provider command with a native dollar limit gets the smallest of its requested amount, the task allowance and the remaining workflow budget. The provider start and its reserved amount are committed together. Only unfinished runs reserve money. A restarted worker reads the original allowance from the step journal. Actual reported spending counts after settlement. A missing price on finished metered work pauses further launches.

A step may carry `uncappedAgents:["codex"]`. Show that this step’s cost can’t be capped, including on a parallel step. These agents still have the same run, step and time limits. The live reply carries `costUnknown` separately from `costPending`. The displayed dollar total can be incomplete. Subscription work can have zero additional charges.

## Project and saved workflow choices

Use the existing New task settings calls. They retain the operator and project checks, the digest for both settings scopes and the existing proof. Settings belong to the signed-in operator in this project. Send a fixed choice only for an override. Auto inherits the next fixed choice, first from the selected workflow, then the project, then the Lead.

| Call | Example input | Selected reply |
| --- | --- | --- |
| `task.workflows` | `{project:P,before:100}` | `{digest:D,projectSetup:{planning:"auto",communication:"isolated"},choices:[{id:"saved-4",start:S,name:"Invoices",setupFrom:"Invoices",setup:{planning:"dynamic",communication:"auto"}}]}` |
| `task.workflows.save` | `{project:P,all:false,digest:D,starts:[S],setups:{project:{planning:"auto",communication:"isolated"},workflows:[{start:S,setup:{planning:"dynamic",communication:"auto"}}]},idempotencyKey:UUID}` | `{ok:true,replayed:false}` |
| `task.create` | `{project:P,title:"Round totals",preset:S,planning:"preset",planFirst:false,idempotencyKey:UUID}` | `{flow:4,card:6,setup:{planning:"preset",communication:"isolated",communicationBy:"project",from:"Invoices"}}` |

The Mac uses the same data at `/engine/workflows/presets?newTask=1&project=…` and the existing models settings POST with `setups` inside `new-task`. Omit a settings section to keep it. The workflows array replaces the saved choices in that section, up to 32. Keep the exact start token for each workflow. A dynamic override asks the Lead for a new draft using the selected workflow’s name and step summary as context. It does not edit the saved workflow.

For a draft show the saved `reason`. Expand it to show `signals` (shared-files, unclear-scope, list) and `alternatives`, for example `[{planning:"preset",communication:"crew",estimateMicrousd:null}]`. Null means unknown. Use `setupFrom` when the source is a workflow. Older cards can lack these fields.

## Changing chat while work continues

Read `chat:{enabled:false,revision:0,canChange:true}` on the steps page. Only offer the action when available. A person can use the existing review directly or ask the Lead. Neither asking nor previewing changes the run.

| Call | Example input | Selected reply |
| --- | --- | --- |
| `chat.send` | `{thread:{kind:"lead"},text:"Turn on crew chat for workflow #6",idempotencyKey:UUID}` | `{message:73,replayed:false}` |
| `chat.read` | `{thread:{kind:"lead"}}` | `workflowDraft:{kind:"setup",reason:"Both agents edit invoice totals.",change:{card:6,enabled:true,revision:0,from:"isolated",to:"crew",estimateMicrousd:null,button:"Turn on"}}` |
| `workflow.preview` | `{workflow:{proposal:81}}` or `{workflow:{chat:{card:6,enabled:true,revision:0}}}` | `{title:"Invoices",button:"Turn on",lines:[…],digest:D,nonce:N}` |
| `workflow.confirm` | `{workflow:{chat:{card:6,enabled:true,revision:0}},digest:D,nonce:N,idempotencyKey:UUID}` with the usual proof | `{said:"Crew chat is on.",revision:1}` |

Use the same selection in preview, challenge and confirmation. The Mac uses the same selection with its signed workflow calls. The next change uses the latest revision. Turning chat off also ends a parked reply wait. A newer Lead suggestion supersedes the last pending suggestion for the job. A workflow replacement still needs a separate review.
