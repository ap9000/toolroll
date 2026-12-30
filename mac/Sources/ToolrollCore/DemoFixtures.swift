import Foundation
import ToolrollShared

public enum DemoFixtures {
    public static let workRows = WorkRowsResponse(
        version: 1,
        project: nil,
        projectName: "All projects",
        needsCount: 1,
        rows: [
            WorkRow(
                id: "t-auth-refresh",
                title: "Rotate refresh token cookie with strict SameSite",
                href: "/t/t-auth-refresh",
                project: "api-gateway",
                age: "4m",
                status: .needs,
                word: "Needs you",
                ask: "Approve plan revision r3 before central run executes migration.",
                chip: "Plan ready",
                group: "needs",
                rank: 1,
                detail: "3 files · touches auth cookie rotation"
            ),
            WorkRow(
                id: "t-handoff-rebase",
                title: "Multi-hop handoff rebase & candidate PR publication",
                href: "/t/t-handoff-rebase",
                project: "toolroll",
                age: "11m",
                status: .running,
                word: "Running",
                chip: "Checks passed",
                group: "running",
                rank: 2,
                detail: "Candidate cand-8a2f promoted to Run #14 · ready to open PR"
            ),
            WorkRow(
                id: "t-live-lease",
                title: "Verify WebSocket PTY takeover confirmation on reconnect",
                href: "/t/t-live-lease",
                project: "toolroll",
                age: "27m",
                status: .queued,
                word: "Queued",
                group: "queued",
                rank: 3,
                detail: "Waiting for central worker slot"
            ),
            WorkRow(
                id: "t-diff-stream",
                title: "Stream hunk diffs without touching repo working tree",
                href: "/t/t-diff-stream",
                project: "toolroll",
                age: "2h",
                status: .finished,
                word: "Finished",
                chip: "PR #486",
                group: "finished",
                rank: 4,
                detail: "All 42 checks green"
            ),
        ],
        room: "home",
        spend: SpendSummary(todayUsd: 4.82, planPercent: 34)
    )

    public static let presence = PresenceSnapshot(
        me: "alex",
        tasks: [
            "t-handoff-rebase": TaskPresence(
                viewers: ["sam", "maya"],
                terminalController: "sam",
                terminalProgram: "shell",
                terminalViewers: 2
            ),
            "t-auth-refresh": TaskPresence(
                viewers: ["maya"],
                terminalController: nil,
                terminalProgram: nil,
                terminalViewers: 0
            ),
        ],
        owners: [
            "t-auth-refresh": "alex",
            "t-handoff-rebase": "alex",
            "t-live-lease": "sam",
            "t-diff-stream": "maya",
        ],
        accounts: ["alex", "sam", "maya"]
    )

    public static func steps(for taskId: String, watch: WatchState = .done) -> StepCardsResponse {
        switch taskId {
        case SharedDemoFixtures.questionTask:
            return StepCardsResponse(
                task: StepTaskSummary(id: taskId, title: SharedDemoFixtures.questionTitle, project: "shop", state: "running"),
                headline: "Needs you", liveRun: nil, cards: [],
                question: TaskQuestion(id: 77, text: SharedDemoFixtures.question.sentence,
                    recap: "Rounding each item can change the total by a cent.", options: [
                        QuestionOption(id: "order", label: "Whole order", consequence: "Matches the receipt.", recommended: true),
                        QuestionOption(id: "item", label: "Each item", consequence: "Matches individual prices."),
                    ]))
        case "t-auth-refresh":
            return StepCardsResponse(
                task: StepTaskSummary(id: taskId, title: "Rotate refresh token cookie with strict SameSite", project: "api-gateway", state: "needs_approval"),
                headline: "Plan r3 is ready for approval.",
                liveRun: nil,
                cards: [
                    StepCard(
                        key: "plan",
                        label: "Plan",
                        state: "current",
                        mark: "needs",
                        sentence: "Update refresh cookie SameSite=Strict, add dual-read grace window for 24h, and run session rotation integration tests.",
                        at: "4m ago",
                        needsYou: true,
                        inChain: true,
                        agent: StepAgent(provider: "claude", model: AgentChatProvider.claude.label(for: AgentChatProvider.claude.defaultModelId)),
                        costUsd: 0.42,
                        terms: StepTerms(key: "plan", revision: "r3", summary: "Plan ready for approval")
                    ),
                    StepCard(
                        key: "checks",
                        label: "Checks",
                        state: "todo",
                        mark: "todo",
                        sentence: "Pending approval of plan r3.",
                        at: nil,
                        needsYou: false,
                        inChain: true
                    ),
                ]
            )
        case "t-handoff-rebase" where watch == .reviewing:
            let row = workRows.rows.first { $0.id == taskId }!
            return StepCardsResponse(
                task: StepTaskSummary(id: taskId, title: row.title, project: row.project, state: "running"),
                liveRun: 15,
                liveProgress: .init(title: "Reviewing · part 4 of 14", detail: reviewLines.last ?? "",
                                    startedAt: ISO8601DateFormatter().string(from: Date.now.addingTimeInterval(-480)), changes: false),
                steer: .init(canSteer: false, pause: false, stopRun: 15, stopLabel: "Stop"),
                cards: [
                    StepCard(key: "build", label: "Build", state: "done", mark: "done", sentence: "Rebased the changes", runs: [14]),
                    StepCard(key: "checks", label: "Checks", state: "done", mark: "done", sentence: "Quick check passed · 42 s"),
                    StepCard(key: "review", label: "Review", state: "current", mark: "live", sentence: "Reviewing, part 4 of 14",
                             agent: StepAgent(provider: "codex", model: nil), runs: [15]),
                    StepCard(key: "ready", label: "Ready", state: "todo", mark: "todo", sentence: "")
                ])
        case "t-handoff-rebase" where watch != .done:
            let row = workRows.rows.first { $0.id == taskId }!
            return StepCardsResponse(
                task: StepTaskSummary(id: taskId, title: row.title, project: row.project, state: "running"),
                liveRun: 15,
                steer: .init(canSteer: true, pause: true, stopRun: 15, stopLabel: "Stop"),
                cards: [StepCard(key: "run-15", label: "Rebase", state: "current", mark: "current",
                                 sentence: "Update the branch for review.", at: "16m ago", inChain: true,
                                 agent: StepAgent(provider: "claude", model: nil), runs: [15])],
                question: watch != .waiting ? nil : TaskQuestion(
                    id: 7, text: "Both branches renamed the same setting. Which name should stay?",
                    recap: "The checks pass either way, so this is about what people will see.",
                    options: [
                        QuestionOption(id: "session", label: "Keep “Session length”", consequence: "Matches the help pages.", recommended: true),
                        QuestionOption(id: "timeout", label: "Use “Sign-out timer”", consequence: "Shorter, but the help pages need an update."),
                    ])
            )
        default:
            return StepCardsResponse(
                task: StepTaskSummary(id: taskId, title: "Multi-hop handoff rebase & candidate PR publication", project: "toolroll", state: "done"),
                headline: "Run #14 passed typecheck, build, multiplayer-handoff (4/4) and local-handoff (3/3). Ready to open a pull request.",
                latestRun: 14,
                cards: [
                    StepCard(
                        key: "plan",
                        label: "Plan",
                        state: "done",
                        mark: "done",
                        sentence: "Track multi-hop parentCommit patch chains and expose Open PR on promoted Candidates.",
                        at: "28m ago",
                        inChain: true,
                        agent: StepAgent(provider: "codex", model: AgentChatProvider.codex.label(for: AgentChatProvider.codex.defaultModelId)),
                        costUsd: 0.65
                    ),
                    StepCard(
                        key: "run-14",
                        label: "Promoted Run #14",
                        state: "done",
                        mark: "done",
                        sentence: "Materialized Candidate cand-8a2f onto central branch tr/t-handoff-rebase/c-8a2f and verified diff-stat + terminal-diff.",
                        at: "6m ago",
                        inChain: true,
                        costUsd: 1.18,
                        runs: [14]
                    ),
                    StepCard(
                        key: "checks",
                        label: "Checks",
                        state: "done",
                        mark: "done",
                        sentence: "All 4 checks passed.",
                        at: "2m ago",
                        inChain: true,
                        runs: [14]
                    ),
                ]
            )
        }
    }

    public static func candidates(for taskId: String, watch: WatchState = .done) -> CandidatesListResponse {
        if taskId == "t-handoff-rebase", watch == .done {
            return CandidatesListResponse(
                ok: true,
                taskId: taskId,
                currentBaseCommit: "1ed67ca1",
                candidates: [
                    HandoffCandidate(
                        id: "cand-8a2f4b10",
                        author: "alex",
                        createdAt: "2026-11-21T18:10:00Z",
                        files: ["src/handoff-cli.ts", "src/multiplayer-handoff.ts", "src/browser/multiplayer-bar.tsx"],
                        note: "Add handoff rebase/status/clean + Open PR button",
                        stale: false,
                        promotedAt: "2026-11-21T18:12:00Z",
                        promotedBy: "alex",
                        runId: 14,
                        branch: "tr/t-handoff-rebase/c-8a2f",
                        headCommit: "f753020f",
                        checkStatus: "passed",
                        liveCheckState: "passed",
                        publication: nil,
                        canOpenPr: true
                    ),
                    HandoffCandidate(
                        id: "cand-3d9c1104",
                        author: "sam",
                        createdAt: "2026-11-21T18:16:00Z",
                        files: ["src/handoff-cli.ts"],
                        note: "Polish handoff clean --force safety prompt",
                        stale: false,
                        promotedAt: nil,
                        canOpenPr: false
                    ),
                    HandoffCandidate(
                        id: "cand-0a7e9012",
                        author: "maya",
                        createdAt: "2026-11-21T17:40:00Z",
                        files: ["src/local-handoff.ts"],
                        note: "Earlier patch before base advanced",
                        stale: true,
                        promotedAt: nil,
                        canOpenPr: false
                    ),
                ]
            )
        }
        return CandidatesListResponse(ok: true, taskId: taskId, currentBaseCommit: "7ca335c4", candidates: [])
    }

    public static func diff(for taskId: String) -> ResultDiffResponse {
        ResultDiffResponse(
            task: taskId,
            run: 14,
            totals: DiffTotals(files: 2, added: 38, removed: 6),
            files: [
                DiffFileEntry(path: "src/handoff-cli.ts", added: 26, removed: 4, status: "modified"),
                DiffFileEntry(path: "src/multiplayer-handoff.ts", added: 12, removed: 2, status: "modified"),
            ]
        )
    }

    public static func diffFile(path: String) -> ResultDiffFileResponse {
        ResultDiffFileResponse(
            path: path,
            hunks: [
                DiffHunk(
                    header: "@@ -142,8 +142,14 @@ export async function runHandoffCommand(argv: string[])",
                    lines: [
                        DiffLine(kind: "ctx", text: "  if (sub === \"status\") return await runHandoffStatus(rest);", oldLine: 142, newLine: 142),
                        DiffLine(kind: "del", text: "  if (sub === \"rebase\") return await rebaseSingleHop(rest);", oldLine: 143, newLine: nil),
                        DiffLine(kind: "add", text: "  if (sub === \"rebase\") {", oldLine: nil, newLine: 143),
                        DiffLine(kind: "add", text: "    // Apply chronological patchChain when central base moved ahead.", oldLine: nil, newLine: 144),
                        DiffLine(kind: "add", text: "    return await runHandoffRebase(rest);", oldLine: nil, newLine: 145),
                        DiffLine(kind: "add", text: "  }", oldLine: nil, newLine: 146),
                        DiffLine(kind: "add", text: "  if (sub === \"clean\") return await runHandoffClean(rest);", oldLine: nil, newLine: 147),
                        DiffLine(kind: "ctx", text: "  throw new Error(`Unknown handoff command: ${sub}`);", oldLine: 144, newLine: 148),
                    ]
                )
            ]
        )
    }

    public static func approvalCard(for taskId: String) -> ApprovalCard? {
        try? SharedDemoFixtures.approvalCard(task: taskId)
    }

    public static let folders = Set(workRows.rows.compactMap(\.project)).sorted().map { name in
        ComposerAttachment(kind: .folder, path: "/demo/\(name)", displayName: name, subtitle: "Sample folder")
    }

    public static let agents = AgentsReadResponse(
        version: 1,
        checkedAt: "just now",
        agents: [
            AgentRow(id: "claude", name: "Claude Code", state: "signed-in", how: "subscription", ready: true,
                     chat: .init(supported: true, ready: true)),
            AgentRow(id: "codex", name: "Codex", state: "signed-in", how: "subscription", ready: true,
                     chat: .init(supported: true, ready: true)),
            AgentRow(id: AgentChatProvider.gemini.id, name: AgentChatProvider.gemini.displayName, state: "signed-out",
                     setup: AgentSetup(canSignIn: true),
                     chat: .init(supported: true, ready: false, mark: "Sign in", reason: "Sign in to Gemini on a connected Mac.")),
            AgentRow(id: "opencode", name: "OpenCode", state: "not-installed", ready: false, setup: AgentSetup(install: "brew install opencode", canInstall: true)),
        ],
        firstTask: FirstTaskAgent(id: "claude", name: "Claude Code"),
        lines: ["Claude Code and Codex are signed in and ready to run."]
    )

    public static let models: ModelsReadResponse = {
        let providers: [AgentChatProvider] = [.claude, .codex]
        let choices = providers.map { provider in
            ModelChoice(provider: provider.id, label: provider.displayName,
                        models: AgentChatProvider.fallbackCatalogModels.filter { $0.provider == provider }.map {
                            ModelOption(value: "\(provider.id)|\($0.modelId)", label: $0.label)
                        })
        }
        let roles: [(String, String, AgentChatProvider)] = [
            ("plan", "Planner", .claude), ("build", "Builder", .codex), ("review", "Reviewer", .claude),
        ]
        return ModelsReadResponse(
            version: 1, canChange: true, digest: "demo-models-digest", defaultAgent: AgentChatProvider.claude.id,
            roles: roles.map { key, label, provider in
                ModelRoleSummary(key: key, label: label, current: "\(provider.id)|\(provider.defaultModelId)",
                                 words: provider.label(for: provider.defaultModelId), choices: choices)
            },
            presets: providers.map { provider in
                let value = "\(provider.id)|\(provider.defaultModelId)"
                return AgentPreset(agent: provider.id, name: agents.agents.first { $0.id == provider.id }?.name ?? provider.displayName,
                                   words: provider.label(for: provider.defaultModelId),
                                   fields: Dictionary(uniqueKeysWithValues: roles.map { ($0.0, value) }))
            }
        )
    }()

    public static let reviewLines = ["Part 3 of 14", "Reading Account.swift", "Running a check", "Writing findings",
                                     "2 possible problems so far", "Part 4 of 14", "Reading Settings.swift, Session.swift"]

    public enum WatchState: String, CaseIterable, Sendable {
        case working, waiting, quiet, offline, done, reviewing
    }

    public static func watch(_ state: WatchState) -> (tile: LiveFleetTile, overview: TaskOverviewResponse) {
        let id = "t-handoff-rebase"
        let row = workRows.rows.first { $0.id == id }!
        let line: String
        switch state {
        case .reviewing: line = "Reviewing, part 4 of 14"
        case .working: line = "Checking whether changes to the sign-in page conflict with the new account settings before rebasing · item 2 of 3 · 8 s ago"
        case .waiting: line = "Waiting for your answer · 2 min ago"
        case .quiet: line = "Quiet · Read the code · 6 min ago"
        case .offline: line = "Worker offline · 13 min ago"
        case .done: line = "Saved the rebased changes · 1 min ago"
        }
        let done = state == .done
        let plan = state == .reviewing ? nil : OverviewChecklist(done: done ? 3 : 1, total: 3, items: [
            .init(text: "Compare branches", status: "done"),
            .init(text: "Rebase the changes", status: done ? "done" : "active"),
            .init(text: "Verify the result", status: done ? "done" : "todo"),
        ], summary: done ? "Plan · 3 of 3 done" : "Plan · 2 of 3 · Rebase the changes")
        let status = done ? "done" : state == .waiting ? "needs-you" : "working"
        let now = TaskNow(text: line, tone: done ? "done" : state == .working ? "working" : state == .waiting ? "needs" : "neutral", plan: plan)
        let tile = LiveFleetTile(runId: done ? 14 : 15, taskId: id, title: row.title, project: row.project, role: state == .reviewing ? "reviewer" : "builder", provider: state == .reviewing ? "codex" : "claude",
            state: status, now: line, current: now, subagentCount: state == .reviewing ? 0 : 2, changedFiles: state == .reviewing ? 0 : 4, insertions: 124, deletions: 18,
            startedAt: ISO8601DateFormatter().string(from: Date.now.addingTimeInterval(state == .reviewing ? -480 : -960)),
            endedAt: done ? ISO8601DateFormatter().string(from: Date().addingTimeInterval(-60)) : nil,
            why: state == .waiting ? "question" : state == .quiet ? "quiet" : nil, local: true)
        let overview = TaskOverviewResponse(taskId: id, title: row.title, project: row.project, state: done ? "done" : "running",
            runId: tile.runId, now: now, nowDoing: done ? nil : OverviewNowDoing(phase: "agent-running", label: line), checklist: plan)
        return (tile, overview)
    }

    public static let liveRunRecords: [LiveAgentRecord] = [
        LiveAgentRecord(k: "say", at: "14:02", textLines: ["Checking multi-hop handoff patch chains and verifying candidate materialization."]),
        LiveAgentRecord(k: "step", at: "14:02", stepId: "s1", kind: "read", target: "src/handoff-cli.ts"),
        LiveAgentRecord(k: "done", at: "14:02", stepId: "s1", ok: true),
        LiveAgentRecord(k: "step", at: "14:03", stepId: "s2", kind: "bash", target: "vitest run src/local-handoff.test.ts"),
        LiveAgentRecord(k: "done", at: "14:03", stepId: "s2", ok: true, out: ["3 passed (3)"]),
    ]

    public static let leadNeeds: [LeadMessage] = {
        func mention(_ id: Int, _ task: String, _ title: String, _ need: LeadTaskNeed?, control: Bool = false) -> LeadChatCard {
            LeadChatCard(id: id, kind: control ? "control" : "task", label: title, state: control ? "pending" : "confirmed",
                         links: [.init(label: "Open task", href: "/t/\(task)", task: task)],
                         taskHeadline: need == nil ? "Working" : "Needs you", taskNeed: need)
        }
        return [
            LeadMessage(id: 61, role: "assistant", text: "The refund totals can differ by a cent.", cards: [
                mention(61, SharedDemoFixtures.questionTask, SharedDemoFixtures.questionTitle, SharedDemoFixtures.question),
            ]),
            LeadMessage(id: 62, role: "assistant", text: "The plan keeps existing sessions signed in.", cards: [
                mention(62, "t-auth-refresh", "Rotate the refresh cookie with strict SameSite", SharedDemoFixtures.approval, control: true),
            ]),
            LeadMessage(id: 63, role: "assistant", text: "All four checks passed.", cards: [
                mention(63, "t-handoff-rebase", "Publish the pull request after rebasing", SharedDemoFixtures.result),
            ]),
            LeadMessage(id: 64, role: "assistant", text: "Here’s where checkout stands.", cards: [
                mention(64, "t-sync", "Sync inventory", nil, control: true),
                mention(65, "t-tax", "Check sales tax", SharedDemoFixtures.approval, control: true),
                mention(66, "t-receipt", "Check receipts", SharedDemoFixtures.result, control: true),
            ]),
        ]
    }()

    public static let leadChat = LeadChatResponse(
        leadName: "Lead",
        canSend: true,
        busy: false,
        messages: [
            LeadMessage(id: 1, role: "user", text: "What needs attention before we cut the release?", at: "18:05"),
            LeadMessage(
                id: 2,
                role: "assistant",
                text: "1 task needs your approval (`t-auth-refresh` plan r3). `t-handoff-rebase` Run #14 passed all checks and is ready to Open PR.",
                at: "18:05"
            ),
            LeadMessage(id: 3, role: "operator", text: "Compare how T3 Code and Orca handle follow-up messages while a reply runs.", at: "18:08"),
            LeadMessage(
                id: 4,
                role: "assistant",
                text: ChatReplyWords.stoppedNotice,
                at: "18:08",
                work: LeadWork(v: 1, ms: 18_400, parts: [
                    .say(id: "stop-s1", text: "Checking Toolroll's notes and recent work on follow-up messages."),
                    .work(id: "stop-w1", summary: "Searched past decisions, read “standing-orders”, checked recent tasks", calls: [
                        LeadWorkCall(id: "stop-c1", label: "Searched past decisions for follow-up steering and queue ordering", found: "2 notes", state: "succeeded"),
                        LeadWorkCall(id: "stop-c2", label: "Read “standing-orders” project notes and chat design docs", found: "checked", state: "succeeded"),
                        LeadWorkCall(id: "stop-c3", label: "Checked recent tasks for lead queue handling and stop behavior", found: "3 tasks", state: "succeeded"),
                    ]),
                ])
            ),
            LeadMessage(id: 5, role: "operator", text: "What are the next key improvements for Toolroll?", at: "18:10"),
            LeadMessage(id: 6, role: "operator", text: "Also check the recent GitHub commits for those projects.", at: "18:10"),
            LeadMessage(
                id: 7,
                role: "assistant",
                text: "Three improvements stand out:\n\n1. Let follow-up messages join a running answer at the next step.\n2. Keep work done before Stop.\n3. Add web and GitHub search for the Lead.",
                at: "18:11",
                work: LeadWork(v: 1, ms: 26_300, parts: [
                    .say(id: "join-s1", text: "Checking Toolroll's notes and open work first."),
                    .work(id: "join-w1", summary: "Read project notes, checked 2 tasks", calls: [
                        LeadWorkCall(id: "join-c1", label: "Read “standing-orders” notes", found: "found Orca note", state: "succeeded"),
                        LeadWorkCall(id: "join-c2", label: "Checked open tasks for chat improvements", found: "2 tasks", state: "succeeded"),
                    ]),
                    .message(id: "m6", message: 6, text: "Also check the recent GitHub commits for those projects."),
                    .say(id: "join-s2", text: "Got it — checking recent GitHub commits now too."),
                    .work(id: "join-w2", summary: "Searched GitHub commits for T3 Code and Orca, read latest releases and steering notes", calls: [
                        LeadWorkCall(id: "join-c3", label: "Searched GitHub commits for T3 Code steering and mid-turn input", found: "14 recent commits", state: "succeeded"),
                        LeadWorkCall(id: "join-c4", label: "Searched GitHub releases for Orca follow-up routing and batching", found: "latest release notes", state: "succeeded"),
                    ]),
                ])
            ),
            LeadMessage(id: 51, role: "assistant", text: "I drafted the policy and added a discount example.", at: "18:12",
                pageRefs: [.init(id: 1, latest: true, options: false), .init(id: 2, latest: false, options: true)]),
            LeadMessage(id: 52, role: "assistant", text: "Here’s where the checkout tasks stand.", at: "18:13",
                cards: LeadPage.taskExamples.enumerated().map { index, example in
                    LeadChatCard(id: 100 + index, kind: "control", label: example.0,
                        links: [.init(label: "Open task", href: "/t/checkout-\(index)", task: "checkout-\(index)")], taskHeadline: example.1)
                }),
            LeadMessage(id: 54, role: "assistant", text: "Here’s how I’d review returns.", at: "18:13",
                cards: [LeadChatCard(id: 154, kind: "action", label: "Create workflow", workflow: true)]),
            LeadMessage(id: 53, role: "assistant", text: "I added the refund calculation to both options.", at: "18:14",
                pageRefs: [.init(id: 3, latest: true, options: true)]),
        ],
        earlier: [
            LeadEarlierConversation(id: 901, title: "Fix the homepage corner on narrow screens", at: "2026-12-12T17:40:00.000Z"),
            LeadEarlierConversation(id: 900, title: "Draft the 0.9.178 release notes", place: "toolroll", at: "2026-12-11T09:15:00.000Z"),
        ]
    )

    public static let leadChatLiveWaiting: (chat: LeadChatResponse, live: LiveLeadTurn) = (
        chat: LeadChatResponse(
            leadName: "Lead",
            canSend: true,
            busy: true,
            queued: [
                LeadQueuedMessage(id: 21, text: "Include recent release notes too.", status: "queued", detail: "Will be read next"),
            ],
            messages: [
                LeadMessage(id: 20, role: "operator", text: "Summarize the top three follow-up chat improvements.", at: "18:15"),
                LeadMessage(id: 21, role: "operator", text: "Include recent release notes too.", at: "18:15"),
            ],
            session: 9
        ),
        live: LiveLeadTurn(
            room: "chat",
            turnId: 12,
            startedAt: Date().timeIntervalSince1970 * 1000 - 11_000,
            text: "",
            work: LeadWorkNow(
                parts: [
                    .say(id: "live-s1", text: "Checking Toolroll's notes and recent commits first."),
                    .work(id: "live-w1", summary: "Read project notes, checked 2 tasks", calls: [
                        LeadWorkCall(id: "live-c1", label: "Read “standing-orders” notes", found: "2 notes", state: "succeeded"),
                        LeadWorkCall(id: "live-c2", label: "Checked open chat tasks", found: "2 tasks", state: "succeeded"),
                    ]),
                ],
                now: "Searching GitHub commits"
            )
        )
    )

    public static let pastLeadChat = LeadChatResponse(
        leadName: "Lead",
        canSend: false,
        busy: false,
        messages: [
            LeadMessage(id: 801, role: "user", text: "The homepage corner clips on narrow screens. Can you file a fix?", at: "17:32"),
            LeadMessage(
                id: 802,
                role: "assistant",
                text: "Filed `t-home-corner`: round the hero card's corner at widths under 400 points and add a phone screenshot check. It's waiting for your approval.",
                at: "17:33"
            ),
        ],
        past: LeadPastConversation(id: 901, title: "Earlier conversation", endedAt: "2026-12-12T17:40:00.000Z")
    )

    public static let demoArtifactPngData: Data = Data(
        base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAGklEQVR42mP8z8DwnwEPYMQqzsDAwDBqIwAAA2kC/U32MuoAAAAASUVORK5CYII="
    ) ?? Data()

    public static let demoDirectChatId = "a1b2c3d4e5f64789abcd0123456789ab"

    public static let shelfChats: [AgentChatThread] = LiveShelfModel.sample.projects.flatMap(\.lanes).compactMap { lane in
        guard case .direct(let id) = lane.thread else { return nil }
        return AgentChatThread(id: id, title: lane.title, projectName: lane.project, provider: .codex,
                               running: true, messages: [AgentChatMessage(role: .user, text: lane.title),
                                                        AgentChatMessage(role: .assistant, text: lane.activity)])
    }

    public static let directChatThreads: [AgentChatThread] = [
        AgentChatThread(
            id: demoDirectChatId,
            title: "Polish dark-mode diff header spacing",
            projectName: "toolroll",
            branch: "toolroll/chat-a1b2c3d4",
            provider: .claude,
            modelId: AgentChatProvider.claude.defaultModelId,
            posture: DirectChatPosture.defaultFor(.claude),
            running: false,
            lastStatus: "completed",
            changedFilesCount: 2,
            mainDirtyFiles: ["README.md"],
            messages: [
                AgentChatMessage(
                    id: "demo-turn-1-user",
                    role: .user,
                    text: "Tighten the diff header padding and capture a screenshot of the updated view.",
                    timestamp: Date().addingTimeInterval(-420)
                ),
                AgentChatMessage(
                    id: "demo-turn-1-assistant",
                    role: .assistant,
                    text: "Tightened the diff header padding from `14pt` to `10pt` in `AgentChatView.swift` and aligned the file badge baseline with the branch pill. All changes are ready in your isolated clone `toolroll/chat-a1b2c3d4` — click **Ship** whenever you want Toolroll to verify checks and merge.",
                    tools: [
                        AgentChatToolEvent(id: "dt-1", ordinal: 1, name: "Read", detail: "ToolrollApp/AgentChatView.swift", status: "done"),
                        AgentChatToolEvent(id: "dt-2", ordinal: 2, name: "Edit", detail: "ToolrollApp/AgentChatView.swift", status: "done"),
                        AgentChatToolEvent(id: "dt-3", ordinal: 3, name: "Run", detail: "swift test --filter ToolrollCoreTests", status: "done"),
                    ],
                    artifacts: [
                        DirectChatArtifact(
                            id: "b2c3d4e5f64789abcd0123456789abcd",
                            kind: .output,
                            filename: "diff-header-preview.png",
                            mimeType: "image/png",
                            byteSize: 89,
                            url: "/engine/direct-chats/\(demoDirectChatId)/artifacts/b2c3d4e5f64789abcd0123456789abcd",
                            sourcePath: "screenshots/diff-header-preview.png",
                            createdAt: "2026-11-24T20:00:00.000Z"
                        ),
                    ],
                    timestamp: Date().addingTimeInterval(-360)
                ),
            ],
            attachments: [],
            ships: [],
            createdAt: Date().addingTimeInterval(-420),
            updatedAt: Date().addingTimeInterval(-360)
        ),
    ]

    public static let directChatDiffs: [String: AgentChatGitDiff] = [
        demoDirectChatId: AgentChatGitDiff(
            changedFiles: [
                "mac/Sources/ToolrollApp/AgentChatView.swift",
                "mac/Sources/ToolrollApp/Theme.swift",
            ],
            diffText: """
            diff --git a/mac/Sources/ToolrollApp/AgentChatView.swift b/mac/Sources/ToolrollApp/AgentChatView.swift
            index 291a4bc..7f1d90a 100644
            --- a/mac/Sources/ToolrollApp/AgentChatView.swift
            +++ b/mac/Sources/ToolrollApp/AgentChatView.swift
            @@ -96,7 +96,7 @@ public struct AgentChatView: View {
                 private var diffPreviewDrawer: some View {
                     VStack(alignment: .leading, spacing: 8) {
                         HStack(spacing: 8) {
            -                Text("Working tree changes (\\(gitDiff.changedFiles.count))")
            +                Text("Isolated clone changes (\\(gitDiff.changedFiles.count))")
                                 .font(.system(size: 11.5, weight: .semibold))
                                 .foregroundStyle(ToolrollPalette.ink)
            """,
            dirty: true
        ),
    ]

    public static let roadmapColumnsSummary: [RoadmapColumnSummary] = [
        RoadmapColumnSummary(id: "inbox", name: "Inbox", role: "inbox", wipLimit: nil, position: 1000),
        RoadmapColumnSummary(id: "next_up", name: "Next up", role: "next_up", wipLimit: nil, position: 2000),
        RoadmapColumnSummary(id: "in_progress", name: "In progress", role: "in_progress", wipLimit: 3, position: 3000),
        RoadmapColumnSummary(id: "done", name: "Done", role: "done", wipLimit: nil, position: 4000),
    ]

    public static let roadmapProjects: [RoadmapProjectOption] = [
        RoadmapProjectOption(path: "/repos/api-gateway", name: "api-gateway"),
        RoadmapProjectOption(path: "/repos/toolroll", name: "toolroll"),
    ]

    public static let roadmapCards: [RoadmapCard] = [
        RoadmapCard(
            id: "rm-1",
            version: 2,
            boardId: "global",
            columnId: "inbox",
            repo: "/repos/api-gateway",
            projectName: "api-gateway",
            schemaId: "item@1",
            title: "Tighten webhook retry backoff with jitter",
            priority: 3,
            assignee: "alex",
            dueAt: "2026-12-22T00:00:00.000Z",
            labels: [RoadmapLabel(k: "area", v: "api"), RoadmapLabel(k: "kind", v: "reliability")],
            extraLabelsCount: 0,
            linkedTasks: [
                RoadmapLinkedTask(
                    taskId: "t-auth-refresh",
                    title: "Rotate refresh token cookie with strict SameSite",
                    relation: "promoted",
                    state: "queued",
                    statusWord: "Needs you",
                    statusTone: "needs",
                    needsYou: true,
                    href: "/t/t-auth-refresh"
                ),
            ],
            extraTasksCount: 0,
            needsYou: true,
            subItemsTotal: 2,
            subItemsDone: 1,
            blockedByCount: 0,
            commentsCount: 1,
            createdVia: "mac",
            contentProvenance: "person",
            actor: RoadmapActor(person: "alex", agent: nil),
            position: 1000,
            createdAt: "2026-12-09T10:00:00.000Z",
            updatedAt: "2026-12-10T08:00:00.000Z"
        ),
        RoadmapCard(
            id: "rm-2",
            version: 1,
            boardId: "global",
            columnId: "next_up",
            repo: "/repos/toolroll",
            projectName: "toolroll",
            schemaId: "bug@1",
            title: "Preserve scroll position after SSE board refresh",
            priority: 2,
            assignee: "sam",
            labels: [RoadmapLabel(k: "area", v: "mac")],
            extraLabelsCount: 0,
            linkedTasks: [],
            extraTasksCount: 0,
            needsYou: false,
            subItemsTotal: 0,
            subItemsDone: 0,
            blockedByCount: 1,
            commentsCount: 0,
            createdVia: "console",
            contentProvenance: "person",
            actor: RoadmapActor(person: "sam", agent: nil),
            position: 1000,
            createdAt: "2026-12-09T12:00:00.000Z",
            updatedAt: "2026-12-10T07:00:00.000Z"
        ),
        RoadmapCard(
            id: "rm-3",
            version: 1,
            boardId: "global",
            columnId: "done",
            repo: "/repos/toolroll",
            projectName: "toolroll",
            schemaId: "item@1",
            title: "Document release rehearsal rollback checklist",
            priority: 1,
            assignee: "maya",
            labels: [RoadmapLabel(k: "area", v: "docs")],
            extraLabelsCount: 0,
            linkedTasks: [],
            extraTasksCount: 0,
            needsYou: false,
            subItemsTotal: 0,
            subItemsDone: 0,
            blockedByCount: 0,
            commentsCount: 0,
            createdVia: "cli",
            contentProvenance: "person",
            actor: RoadmapActor(person: "maya", agent: nil),
            position: 1000,
            createdAt: "2026-12-08T10:00:00.000Z",
            updatedAt: "2026-12-09T16:00:00.000Z",
            completedAt: "2026-12-09T16:00:00.000Z"
        ),
    ]

    public static let roadmapBoard = RoadmapBoardResponse(
        version: 1,
        board: RoadmapBoardSummary(id: "global", repo: nil, name: "Roadmap", agentInboxColumnId: "inbox", statusSync: false),
        columns: [
            RoadmapColumnView(id: "inbox", name: "Inbox", role: "inbox", wipLimit: nil, position: 1000, totalCount: 1, shownCount: 1, hasMore: false, nextCursor: nil, items: [roadmapCards[0]]),
            RoadmapColumnView(id: "next_up", name: "Next up", role: "next_up", wipLimit: nil, position: 2000, totalCount: 1, shownCount: 1, hasMore: false, nextCursor: nil, items: [roadmapCards[1]]),
            RoadmapColumnView(id: "in_progress", name: "In progress", role: "in_progress", wipLimit: 3, position: 3000, totalCount: 0, shownCount: 0, hasMore: false, nextCursor: nil, items: []),
            RoadmapColumnView(id: "done", name: "Done", role: "done", wipLimit: nil, position: 4000, totalCount: 1, shownCount: 1, hasMore: false, nextCursor: nil, items: [roadmapCards[2]]),
        ],
        groups: nil,
        projects: roadmapProjects,
        latestSeq: 12,
        canEdit: true,
        totalCount: 3,
        shownCount: 3
    )

    public static func roadmapDetail(for id: String) -> RoadmapItemDetailResponse {
        let card = roadmapCards.first(where: { $0.id == id }) ?? roadmapCards[0]
        let item = RoadmapItem(
            id: card.id,
            version: card.version,
            boardId: card.boardId,
            columnId: card.columnId,
            repo: card.repo,
            projectName: card.projectName,
            schemaId: card.schemaId,
            title: card.title,
            priority: card.priority,
            assignee: card.assignee,
            dueAt: card.dueAt,
            labels: card.labels,
            extraLabelsCount: card.extraLabelsCount,
            linkedTasks: card.linkedTasks,
            extraTasksCount: card.extraTasksCount,
            needsYou: card.needsYou,
            subItemsTotal: card.subItemsTotal,
            subItemsDone: card.subItemsDone,
            blockedByCount: card.blockedByCount,
            commentsCount: card.commentsCount,
            createdVia: card.createdVia,
            contentProvenance: card.contentProvenance,
            actor: card.actor,
            position: card.position,
            createdAt: card.createdAt,
            updatedAt: card.updatedAt,
            completedAt: card.completedAt,
            archivedAt: card.archivedAt,
            body: "Add capped exponential backoff with jitter to outbound webhook delivery and surface dead-letter counts in status.",
            bodyBlocks: [],
            links: [],
            allLabels: card.labels,
            allLinkedTasks: card.linkedTasks,
            fields: [:],
            retiredFieldValues: nil,
            sourceRef: nil,
            archiveReason: nil,
            archivedBy: nil
        )
        return RoadmapItemDetailResponse(
            version: 1,
            item: item,
            columns: roadmapColumnsSummary,
            subItems: [],
            deps: [],
            comments: [
                RoadmapComment(
                    id: 1,
                    body: "Confirmed 15-minute ceiling with the billing team.",
                    blocks: [],
                    actor: RoadmapActor(person: "alex", agent: nil),
                    contentProvenance: "person",
                    createdAt: "2026-12-10T08:05:00.000Z"
                ),
            ],
            activity: [
                RoadmapEvent(
                    seq: 12,
                    boardId: "global",
                    itemId: card.id,
                    repo: card.repo,
                    kind: "created",
                    actor: card.actor,
                    detail: [:],
                    createdAt: card.createdAt
                ),
            ],
            projects: roadmapProjects,
            canEdit: true,
            canPromote: true
        )
    }

    public static let decideDeck = DecideDeckResponse(
        version: 1,
        generatedAt: "2026-12-10T09:00:00.000Z",
        project: nil,
        projectName: "All projects",
        totalCount: 3,
        needsYouCount: 2,
        roadmapInboxCount: 1,
        canAct: true,
        undoWindowMs: 4000,
        room: "home",
        cards: [
            DecideCard(
                id: "task:t-auth-refresh",
                kind: "approve-plan",
                source: "task",
                title: "Rotate refresh token cookie with strict SameSite",
                summary: "Update refresh cookie SameSite=Strict, add dual-read grace window for 24h, and run session rotation integration tests.",
                project: "api-gateway",
                repo: "/repos/api-gateway",
                age: "4m",
                at: "2026-12-10T08:56:00.000Z",
                href: "/t/t-auth-refresh",
                chip: "Plan ready",
                chipTone: "needs",
                facts: ["3 files touched", "Subscription usage", "Checks configured"],
                caveats: [],
                swipeAllowed: true,
                blockCode: nil,
                reason: nil,
                requiresAuth: "none",
                mainChoice: DecideChoice(
                    id: "approve",
                    label: "Approve plan",
                    consequence: "Starts the build on the approved plan.",
                    tone: "primary",
                    destructive: false,
                    swipeAllowed: true,
                    requiresAuth: "none",
                    opensPrompt: "none",
                    actKind: "approve-plan",
                    endpoint: "/t/t-auth-refresh/approve",
                    taskId: "t-auth-refresh",
                    digest: "demo-digest-r3",
                    withAcceptance: false
                ),
                otherChoices: [
                    DecideChoice(
                        id: "replan",
                        label: "Send back",
                        consequence: "Asks the planner to update the plan with your note.",
                        tone: "neutral",
                        destructive: false,
                        swipeAllowed: true,
                        requiresAuth: "none",
                        opensPrompt: "note",
                        actKind: "replan",
                        endpoint: "/t/t-auth-refresh/plan",
                        taskId: "t-auth-refresh",
                        digest: "demo-digest-r3",
                        withAcceptance: false
                    ),
                ],
                upChoice: nil,
                taskId: "t-auth-refresh",
                roadmapItemId: nil,
                roadmapBoardId: nil,
                roadmapVersion: nil,
                isPaid: false,
                hasSecurityFinding: false,
                alreadyAnswered: false,
                hasUnansweredRequiredQuestion: false
            ),
            DecideCard(
                id: "roadmap:rm-1",
                kind: "roadmap-inbox",
                source: "roadmap",
                title: "Tighten webhook retry backoff with jitter",
                summary: "Add capped exponential backoff with jitter to outbound webhook delivery.",
                project: "api-gateway",
                repo: "/repos/api-gateway",
                age: "1h",
                at: "2026-12-10T08:00:00.000Z",
                href: "/roadmap/rm-1",
                chip: "Inbox",
                chipTone: "neutral",
                facts: ["rm-1", "Priority High", "api-gateway"],
                caveats: [],
                swipeAllowed: true,
                blockCode: nil,
                reason: nil,
                requiresAuth: "none",
                mainChoice: DecideChoice(
                    id: "move-next",
                    label: "Move to Next up",
                    consequence: "Moves rm-1 from Inbox to Next up.",
                    tone: "primary",
                    destructive: false,
                    swipeAllowed: true,
                    requiresAuth: "none",
                    opensPrompt: "none",
                    actKind: "roadmap-move",
                    endpoint: "/engine/roadmap/items/rm-1/move",
                    roadmapItemId: "rm-1",
                    roadmapVersion: 2,
                    targetColumnId: "next_up",
                    withAcceptance: false
                ),
                otherChoices: [
                    DecideChoice(
                        id: "archive",
                        label: "Archive",
                        consequence: "Archives rm-1 out of Inbox.",
                        tone: "neutral",
                        destructive: false,
                        swipeAllowed: true,
                        requiresAuth: "none",
                        opensPrompt: "none",
                        actKind: "roadmap-archive",
                        endpoint: "/engine/roadmap/items/rm-1",
                        roadmapItemId: "rm-1",
                        roadmapVersion: 2,
                        withAcceptance: false
                    ),
                ],
                upChoice: DecideChoice(
                    id: "promote",
                    label: "Turn into task",
                    consequence: "Creates a Toolroll task linked to rm-1.",
                    tone: "primary",
                    destructive: false,
                    swipeAllowed: true,
                    requiresAuth: "none",
                    opensPrompt: "none",
                    actKind: "roadmap-promote",
                    endpoint: "/engine/roadmap/items/rm-1/promote",
                    roadmapItemId: "rm-1",
                    roadmapVersion: 2,
                    digest: "/repos/api-gateway",
                    withAcceptance: false
                ),
                taskId: nil,
                roadmapItemId: "rm-1",
                roadmapBoardId: "global",
                roadmapVersion: 2,
                isPaid: false,
                hasSecurityFinding: false,
                alreadyAnswered: false,
                hasUnansweredRequiredQuestion: false
            ),
            DecideCard(
                id: "task:t-security-review",
                kind: "finding",
                source: "task",
                title: "Review trust-boundary finding on token parser",
                summary: "Automated review flagged an unchecked header path. Open the card to inspect evidence before deciding.",
                project: "api-gateway",
                repo: "/repos/api-gateway",
                age: "18m",
                at: "2026-12-10T08:42:00.000Z",
                href: "/t/t-security-review",
                chip: "Security finding",
                chipTone: "needs",
                facts: ["1 trust-boundary finding"],
                caveats: ["Can't be dismissed by swipe alone."],
                swipeAllowed: false,
                blockCode: "security-finding",
                reason: "Closing a security or trust-boundary finding requires opening the card.",
                requiresAuth: "none",
                mainChoice: DecideChoice(
                    id: "open",
                    label: "Open card",
                    consequence: "Inspect the finding details.",
                    tone: "neutral",
                    destructive: false,
                    swipeAllowed: false,
                    blockCode: "security-finding",
                    reason: "Closing a security or trust-boundary finding requires opening the card.",
                    requiresAuth: "none",
                    opensPrompt: "card",
                    actKind: "open",
                    taskId: "t-security-review",
                    withAcceptance: false
                ),
                otherChoices: [],
                upChoice: nil,
                taskId: "t-security-review",
                roadmapItemId: nil,
                roadmapBoardId: nil,
                roadmapVersion: nil,
                isPaid: false,
                hasSecurityFinding: true,
                alreadyAnswered: false,
                hasUnansweredRequiredQuestion: false
            ),
        ]
    )
}

public extension DemoFixtures {
    static let turboChats: [AgentChatThread] = {
        let push = TurboRequest(id: 3, digest: String(repeating: "b", count: 64), title: "git push",
            reason: "This would send work off this computer. The chat has no connection to GitHub; use Ship instead.",
            detail: #"{"tool":"Bash","input":{"command":"git push"}}"#, hidden: false, askedAt: "2026-12-20T14:02:00Z")
        let scopes = [TurboScope(id: "read", label: "Read files"), TurboScope(id: "edit", label: "Edit files"),
                      TurboScope(id: "checks", label: "Run tests and builds"), TurboScope(id: "git", label: "Local git")]
        return [
            AgentChatThread(id: String(repeating: "d", count: 32), title: "Fix discount rounding", projectName: "Shop",
                branch: "toolroll/chat-discount", provider: .claude,
                guardrails: DirectChatGuardrails(state: "on", governed: true, scopes: scopes, line: "Turbo mode on",
                    canPause: true, canResume: false, autoCount: 2, pending: [push]),
                running: true, messages: AgentChatThread.messagesFromTurns([
                    DirectChatTurnDTO(id: "demo-discount", seq: 1,
                        userPrompt: "Fix rounding on discounted orders and push the change if the tests pass.",
                        status: "running", assistantText: "Discounts now round to the nearest cent. All 12 checkout tests passed.",
                        createdAt: "2026-12-20T14:00:00Z")
                ])),
            AgentChatThread(id: String(repeating: "e", count: 32), title: "Review the sign-in flow", projectName: "Portal",
                branch: "toolroll/chat-login", provider: .claude,
                guardrails: DirectChatGuardrails(state: "paused", governed: true, scopes: scopes, line: "Turbo mode paused",
                    canPause: false, canResume: true, autoCount: 0),
                messages: [AgentChatMessage(role: .user, text: "Where should we show the expired link message?"),
                           AgentChatMessage(role: .assistant, text: "Keep it above the email field so people can request a new link.")]),
            AgentChatThread(id: String(repeating: "f", count: 32), title: "Explain the checkout tests", projectName: "Shop",
                branch: "toolroll/chat-checkout", provider: .codex,
                guardrails: DirectChatGuardrails(state: "on", governed: false, scopes: scopes, line: "Codex runs without asking",
                    note: "Turbo mode covers Claude chats only for now.", canPause: true, canResume: false, autoCount: 0),
                messages: [AgentChatMessage(role: .user, text: "Which discounts do our tests cover?"),
                           AgentChatMessage(role: .assistant, text: "They cover fixed amounts, percentages and free shipping.")])
        ]
    }()

    static let turboHistory = [
        TurboStep(id: 2, summary: "Ran npm test", scopeLabel: "Run tests and builds", outcome: "auto", at: "2026-12-20T14:01:00Z"),
        TurboStep(id: 1, summary: "Edited src/discount.ts", scopeLabel: "Edit files", outcome: "auto", at: "2026-12-20T14:00:00Z")
    ]
}
