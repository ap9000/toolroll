# Finish where you read it

Baseline 4367a57dd. Counts are distinct recovery paths, grouping kinds with the same destination.
Locations are before slice 1. Swift names omit .swift, server names omit .ts. “Console” means
the Mac opens the local web control. A dash means the normal path already works.
The 37 paths comprise 25 FIX, 2 AUTO, 7 REMOTE and 3 PHYSICAL.
FIX covers missing and partial actions. AUTO needs no tap. REMOTE starts a host operation.

| Kind | Phone today | Mac today | Gap or existing control | Route |
|---|---|---|---|---|
| approval, replan, plan, approval ping | Review and sign | Review and approve | — TaskDetailView:1755 | FIX |
| answer, question (decision) | Choices and note if supplied | Same | task-status:297, TaskDetailView:1777,1874 missing detail | FIX |
| answer (live agent) | Question visible, no reply | Agents console reply | work-index:1435, companion/reads:515, TaskDetailView:1780 | FIX |
| Ended question | Stale ask or disappears | Result and revision | agent-board:377, TaskDetailView:407 | FIX |
| questions (queue full) | No question list here | Open decisions | needs-you:62, Presentation:30 | FIX |
| hold, launch, stopped run | Release, retry or resume with pins | Same | Presentation:46, TaskDetailView:2050 missing pins | FIX |
| plan-again, planning-stopped | Plan again with incident | Retry or edit | TaskDetailView:2017 lacks edit | FIX |
| stop-unproven | Read only | Check again | server/tasks:1313, Presentation:46 | AUTO |
| vanished, history, other | Retry pinned failures or archive | Reconcile or archive | TaskDetailView:2027 retry without pins | FIX |
| choose-project, define-task, fix-request | Create only | Place or edit | needs-you:73–77, NewTaskView:57 | FIX |
| choose-agent, add-requirement | Project defaults | Select or configure | needs-you:78,85, AgentsModelsView:223 | FIX |
| fix-dependency, earlier-version | See links | Repair edge or open predecessor | needs-you:79,95, TaskDetailView:1786 | FIX |
| connect-builder, start-builder, setup builder | Status | Start worker | needs-you:86–87, server/home-asks:188 | REMOTE |
| sign-in, setup agent, missing agent | Check | Install or authenticate | AgentsModelsView:199,223,396, ThreadStatus:241, AgentSettings:151 | REMOTE |
| review-result, result, rebuild | Inspect, complete, send back | Also rebuild changed plan | TaskDetailView:2283, needs-you:90 | FIX |
| finding, gate-review, batch | Read or open | Decide in console | TaskDetailView:1388, CompanionDecideDeck:180 | FIX |
| release, stopped release | Sign exact card | Also restart | CompanionRelease:74,86 | REMOTE |
| card, flow approval, choice, reply, skill | Sign, answer skill | Same plus draft edit | companion/actions:493, FlowDecisionView:131 | FIX |
| Flow helper question, tool call, browser, overdue reply | Read only | Console decision | companion/flow-card:82–96 | FIX |
| Workflow start, edit, adjust, incomplete review | Limited edits | Full editor or console | WorkflowSheet:266,440, WorkflowAdjustViews:137, WorkflowEditor:424,459, WorkflowIntentPage:286,389 | FIX |
| Lead ask, direct step, teammate | Reply, allow, deny | Same plus rules | companion/chat:618, WorkInboxView:2049 | FIX |
| Lead proposals | Task, next, reserve, hold, steer, reversible answer, allowed task/action cards, sign approval/accept/resume | Also console for other acts | lead-doors:882–894, ChatCardView:120,184,225 | FIX |
| roadmap, roadmap-change | Edit, promote with project | Choose project too | AppState:2965, CompanionRoadmap:707–737 | FIX |
| Setup project/task, no projects, project-access | List, new task | Add, retry folder | SettingsView:379, companion/work:181, server/home-asks:135,188 | FIX |
| Harness problem | Dismiss | Inspect system | WorkInboxView:2031,2049 | FIX |
| No Lead, people, memberships, chat disabled | Read or add Lead | Configure chat and roles | LeadChatView:1133,1428–32, CompanionDataSource:415 | FIX |
| Approvals, Fast, missing enrollment window | Register, set interval | Authorize setup | SettingsView:649, WorkInboxView:1637, AppState:4622,4753 | FIX |
| Lost acknowledgement, stale card, disconnect, expired session | Manual retry | Reload | CompanionApprovals:365–402, CompanionConnectionPolicy:227–249, LeadChatModel:683,1757,1770 | AUTO |
| Relay, remove device, saved action limit | Local removal | Revoke, configure | WorkInboxView:1865, AppState:3953, companion/chat:479 | FIX |
| Old server, unavailable features | Update when supported | Install/restart | CompanionDataSource:326–444, CompanionUpdate:473–515, BrowserViews:129 | REMOTE |
| Secrets, browser, terminal empty or locked | Use approved sessions | Configure access | DirectSecretEntry:70–115, TerminalsListView:64,130, InteractiveTerminalView:1121 | REMOTE |
| Large diff, checks, missing evidence | Partial read | Full result and rerun | DiffFileView:346, TaskDetailView:1314,1540,3229,3281 | FIX |
| PR, merge, landing in checked-out folder | Sign supported acts | Also finish checkout | FinishViews:59,193,310, CompanionApprovals:450, CompanionFinish:55–57,153–159 | REMOTE |
| Canvas empty, pins, stale captures | Capture configured targets | Configure and recapture | CanvasViews:218,236,243,355,361, CanvasDataSource:288 | REMOTE |
| Pair or re-pair after revocation/reset | Scan and compare | Confirm device | WelcomePairingView:42,385,467, CompanionPaths:46–48 | PHYSICAL |
| storage, protected folder or firewall consent | Retry after consent | System Settings | needs-you:70, server/home-asks:135 | PHYSICAL |
| Host powered off or unreachable without wake path | Show saved work | Power on | CompanionConnectionPolicy:142 | PHYSICAL |

Only pairing needs an independent trusted display, OS consent requires the local system prompt,
and an offline machine has no channel to accept a command. Reconnect automatically when reachable.

## Notifications by destination

Both apps open the corresponding row above. Phone alerts and Live Activity use companion/push:625,692.
Progress and resolved events are AUTO. An alert never grants authority.

| Route | Kinds | Phone / Mac and gap |
|---|---|---|
| FIX | decision, agent-question, task-ask, lead-ask, flow-decision, flow-card, flow-message, flow-screenshots, direct-chat-step, youiyoux-requests | Answer paths above, WorkInboxView:2049 |
| FIX | plan-ready, plan-revised, plan-revision-blocked, plan-stale-source, stale-approval, approval-ping, approval-withdrawn, finding, acceptance-evidence, acceptance-ready, report-ready, result-screenshots, repair-evidence, repair-lineage, check-repair | Review paths above, TaskDetailView:2283 |
| FIX | task-held, run-stopped, build-fenced, build-failed, launch-blocked, commit-failure, attempts-exhausted, malformed-decision, malformed-plan, malformed-report, plan-attempts-exhausted, plan-failed, scout-failed, dispatch-stalled, assignment-handoff, git-incident, gap, routing | Recovery above, Presentation:46 |
| FIX | project-unreadable, secret-detected, api-token-expiry, budget-alert, nightly-failed, github-nightly-failed, backup-failed, agent-check-failed | Phone alert, Mac console diagnostics, WorkInboxView:2049 |
| FIX | release-ready, release-carried, pull-request-ready, pull-request-attention, merge, ci-failing, publication-failed | Release or finish above, FinishViews:59 |
| REMOTE | auth-expired, tool-sign-in, builder-restart, release-stopped, security-release, model-available, runtime-update | Host operations above, AgentsModelsView:223, CompanionRelease:86 |
| PHYSICAL | protected-storage | OS consent above, protected-storage:879 |
| AUTO | task-filed, task-queued, task-requeued, task-released, task-cancelled, scope-approved, run-started, run-phase, run-stopping, run-resumed, run-finished, check-progress, review-requested, review-finished, external-closed, external-skipped, fallback, runner-recovered, auth-restored | Both show progress, no action, store:9138 |
| AUTO | lead-say, lead-on-it, lead-lapsed, lead-update, turn-finished, direct-chat-finished, direct-chat-failed, teammate-reply, teammate-summary, teammate-weekly, evening-digest, release-auto, release-approved, version-live, publication-opened, pull-request-revision, pull-request-merged | Both open history, no acknowledgement, companion/push:625 |

## Remaining task handoffs

Keep only the existing secondary toolbar item (TaskDetailView, pin tP308NGFneWM in phone-complete.test).
Storage consent requires the operating system. Project removal owns its lock. Older hosts without a safe
control offer an update after checking for a usable settings or task link. Remove this fallback as those paths close.
Quota resets automatically or the person can change agents. Toolroll checks stops again. A new approval
clears stale and rule holds. Settings → Projects → Build rules can resume a paused rule or accept a newly
eligible one. An ended rule must earn a fresh offer.

## Delivery

1. Task answers, closed results, unblock, status and guard. Keep the existing Lead and skill reply paths.
2. 700–900 lines. Finish workflow review, tool calls, browser permission and overdue reply first in
   FlowDecisionView.swift, WorkflowSheet.swift, WorkflowAdjustViews.swift, companion/{flow-card,actions}.ts.
3. 600–900 lines. Settings, project setup, people, passkey bootstrap and service sign-ins in
   SettingsView.swift, AppState.swift, companion/{projects,actions}.ts. Renew and reconnect automatically.
4. 500–850 lines. Agent install, browser/device sign-in and worker restart in AgentsModelsView.swift,
   BrowserViews.swift, companion/agents.ts. Coordinate with agent and terminal branches.
5. 700–900 lines. Remaining cards, dependencies, updates, evidence, Canvas and finish in WorkInboxView.swift,
   TaskDetailView.swift, FinishViews.swift, CanvasViews.swift, companion/{reads,update,finish}.ts.
   Reconcile parallel chat changes and remove remaining nonphysical exceptions.

Each slice must preserve role and project scope, bind each privileged change to a fresh passkey,
and exercise light/dark desktop and phone, stale data, failure, long text and revision identity.
