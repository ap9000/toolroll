# Harness unhobbling plan

- **Baseline:** Toolroll `v0.9.152`
- **Reference article:** Lance Martin, [*Unhobbling agent harnesses*](https://claude.dev/blog/unhobbling-agent-harnesses/) (2026-12-08)
- **Assessment date:** 2026-12-08

---

## Executive Summary

Toolroll has a clean **security and trust architecture** (OS confinement, per-run egress allowlists, secret-isolated tool brokering, digest-bound human approvals, hardened git, and security tests) and has already made deliberate moves to remove older constraints (raising `CLAUDE_LIMITS.maxTurns` to `1_000`, switching builds to an idle watchdog, retiring the legacy per-criterion reviewer, removing the 40-turn cap and 5-decision attention budget, and keeping **Direct Chat** remarkably light and un-hobbled).

Where Toolroll **still heavily hobbles frontier models** is in its **unattended task pipeline** (`builder.ts`, `planner.ts`, `build-review.ts`), its **Lead agent** (`lead.ts`, `lead-contract.ts`, `lead-tools.ts`, `converse.ts`), and its own **`AGENTS.md`**:

1. **Zero resource/time visibility for any running LLM agent** — plus a live production bug where **Direct Chat ACP turns (`acp-turn.ts`) inherit a hidden 15-second hard SIGKILL**.
2. **Direct-API Lead hardcodes `MAX_OUTPUT_TOKENS = 2_048` and rejects `thinking` blocks as `"bad-block"`** — breaking Opus 5.5 always-on thinking on direct Anthropic/OpenRouter APIs.
3. **Native `effort` / thinking knobs are dead on all sealed builds, plans, scouts, and reviews** (`inheritedFrom()` only triggers when `model === null`, which never happens on sealed profiles).
4. **Heavy fixed process guidance & ritual overhead**: 13 stacked prompt layers and up to **10 ad-hoc worktree file protocols** on builders, a rigid 5-heading planner contract, a **16.8 KB `LEAD_CONTRACT`** + **79 Lead tools (43.4 KB fixed prefix)** + **4 mandatory multi-step pre-call gates** (`memoryUnsearched`, `capabilitiesUnread`, etc.), and a **22.4 KB `AGENTS.md`** loaded into every self-build (including a verbatim duplicated rule).
5. **Contradiction on model review**: `AGENTS.md:31` states *"There is no separate model-review stage"*, yet `src/build-review.ts` defaults **ON** whenever a `review` phase agent exists, loops up to **`AUTO_SEND_BACKS = 2`** times (3 full build+check+review cycles) on a diff-only scratch dir (`--tools Read`), gates Fast-mode `finishAutomatically`, and `captureReviewContext` still reads up to 32 MiB of git blobs per build for the retired criterion reviewer.
6. **No structured environment/harness problem-reporting channel for fenced unattended builds**: the existing host-side request store sits outside the build sandbox, so fenced builds cannot report environment blockers through it.

---

## 1. Extracted Checklist from *Unhobbling agent harnesses*

| # | Category | Anti-Pattern / Guidance | Article Recommendation |
|---|---|---|---|
| **1** | Patching gone gaps | **Verification rituals** — telling the agent to double-check/re-read its own work (~+23% cost, 0 gain) | Run deterministic checks on finished work against clear criteria; feed back specific failures with limited retries; delete self-check rituals. |
| **2** | Patching gone gaps | **Redundant review steps** — intermediate evaluators/reviewers steering build stages or tool calls (~+89% cost, 0 gain) | Drop intermediate quality review steps; keep a single final check on finished work. |
| **3** | Patching gone gaps | **Reasoning scaffolds** — `<brainstorm>` tags, scripted CoT, dedicated "think" tools (Opus 5.5 may even decline) | Remove scripted reasoning and think tools; rely on native interleaved thinking. |
| **4** | Prescribing "how" | **Fixed process guidance** — hardcoded step orders, bulky rule walls, rigid advance decisions (Claude Code cut >80% of system prompt; FLT used 1/3 output tokens) | Give goal, reasons behind it, and completion criteria; stop prescribing steps unless order/completeness truly matters; prune outdated rules; state *when* and *why* for kept rules. |
| **5** | Prescribing "how" | **Narrow tools** — overlapping single-purpose tools whose author pre-decides how work is done | Prefer general tools with simple interfaces (shell, SQL, git); avoid overlapping single-purpose tools; keep narrow tools *only* to enforce a boundary or where testing proves value. |
| **6** | Prescribing "how" | **Mis-calibrated sub-agents** — org-chart specialist roles, split context, mandatory delegation (~+55% cost with duplicate lookups) | Avoid mandatory delegation and fixed org-chart roles; tell the agent when delegation pays off and let it divide work by context needs. |
| **7** | Hidden/distorted signals | **Undersized token budgets** — fixed token/turn caps calibrated to older non-thinking models (6k vs 40k dropped late-shift completion 100% → 41%) | Size budgets for modern thinking models; keep hard limits as backstops; distinguish "finish quickly" vs "use available resources"; name bad early stops while keeping approvals. |
| **8** | Hidden/distorted signals | **No sense of time** — timeouts/deadlines without showing elapsed time against the limit | Expose real elapsed time and time/token limits so agents can pace work and parallelize sub-work effectively. |
| **9** | Hidden/distorted signals | **Boosters** — `IMPORTANT`, `MUST`, `CRITICAL`, "be extra careful" as uncalibrated effort signals (~+11% cost) | Remove boosters; steer depth with the model's `effort` parameter; raise effort before adding instructions if work is shallow. |
| **10** | Cross-cutting (§4) | **Missing unattended problem-reporting tool** — no structured way for unattended agents to report missing files, bad creds, or silent tool/environment failures | Give unattended agents a dedicated tool to report task/environment/harness problems and store those reports as audit evidence. |
| **11** | Cross-cutting (§4) | **Uncalibrated structure (no eval loop)** — adding/keeping structure without before/after score + cost measurement | Run evals comparing score and cost before/after removing structure; periodically re-audit prompts and harness code as models improve. |

---

## 2. Anti-Pattern-by-Anti-Pattern Assessment of Toolroll

### 1. Verification rituals — **YES**

**Concrete evidence**
- **Builder self-re-read ritual** (`src/builder.ts:4521-4523`):
  > `"- Re-read the handoff and any screenshot inventory before you exit. Confirm valid JSON, the stated size limits, and that every named image exists."`
- **Planner self-validation ritual** (`src/planner.ts:253-254`):
  > `"Validate those byte limits along with the JSON and five plan sections before you stop."`
- **Hard-coded multi-step pre-call verification rituals in Lead** (`src/lead-tools.ts:2956-2966`, `:2973-2980`, `:1128-1129`, `:2255-2258`; mirrored in `src/lead-contract.ts:4,9-11,20,29,33`):
  - `memoryUnsearched` (`src/lead-tools.ts:2956-2966`) **mechanically refuses any `propose_*`** on a project with active decisions unless `search_project_memory` ran in a **strictly earlier step** (`step < ctx.step`) — even though `leadContext()` already puts every project's active decisions into `DATA.projects[].decisions` (`src/lead-context.ts:136-137`)!
  - `capabilitiesUnread` (`src/lead-tools.ts:2973-2980`) **mechanically refuses** `propose_task`, `propose_start`, `propose_sweep`, work-starting `propose_flow`, and `commit_to` unless `get_capabilities` ran in a **strictly earlier step**.
  - `propose_review` refuses unless `get_result` ran in an earlier step (`src/lead-tools.ts:1128-1129`); `propose_answer` refuses unless `get_decision` ran in an earlier step (`:2255-2258`).
  - `src/lead-contract.ts:11` adds an investigative ritual: *"when a tool refuses or something looks unsupported, read get_capabilities and the relevant skill (get_skills, then that skill's instructions) before telling the owner it can't be done."*
- **Failing-test-first proof ritual** (`src/follow-through-brief.ts:28-34`): requires writing `{"key":..., "test":..., "output":...}` into `${steer.folder}/${FAILING_FIRST_FILE}` before fixing a bug.
- **`AGENTS.md` mandatory self-review checklists**:
  - `AGENTS.md:3,12,16`: *"Every UI change and UI review must include a simplicity pass before sign-off. ... Before finishing, ask: Can a first-time user understand..."*
  - `AGENTS.md:82-93`: *"Safety self-review (before every commit that touches security): Run this list yourself before committing..."*
  - `AGENTS.md:115,117,121,127-130`: Mandatory YouIyouX sequence (`requests_list` → `ui_find_component` → `system_get_component` → `ui_render` → `youiyoux check` → `youiyoux check --diff`), with the `system_get_component` rule **repeated verbatim twice** (`AGENTS.md:117` and `:121`).

**Likely cost**
- **Tokens & latency (High):** In Lead, `memoryUnsearched` + `capabilitiesUnread` force 1–2 extra sequential LLM round-trips per proposal (on subscription Lead, each step spawns a brand-new cold `claude -p` / `codex exec` process, multiplying input tokens and wall-clock latency by 1.5–2×). On builders/planners, re-reading handoffs/screenshots burns extra tool turns and triggers unnecessary `youiyoux` lookups on non-UI tasks.
- **Reliability (Medium):** Extra forced Lead steps eat out of `LEAD_MAX_STEPS = 8`, pushing complex turns into premature cap stops (`src/lead.ts:887`).

**Recommendation**
- **Remove:** Delete `src/builder.ts:4521-4523` and `src/planner.ts:253-254` self-validation lines. Remove the `memoryUnsearched` and `capabilitiesUnread` hard multi-step gates (`src/lead-tools.ts:2956-2980`): active project decisions are already in `DATA.projects[].decisions`, and a compact `capabilities` summary (~300 bytes) can sit directly in `DATA` (or be checked inline by the host when drafting the card). Remove the duplicate `AGENTS.md:121` line and move YouIyouX/UI checklists out of global `AGENTS.md` into UI-scoped instructions or a skill.
- **Keep (genuine safety/correctness):** Deterministic post-commit `settleProof` machine checks (`src/builder.ts:2780-3404`), `get_decision` before `propose_answer` (only because `DATA` omits option consequences), secret scanning, and the existing security invariants (reframed as *requirements + why*).

---

### 2. Redundant review steps — **PARTLY**

**Concrete evidence**
- **What Toolroll got right:** There is **no** per-tool-call LLM reviewer, and the legacy per-criterion model-review stage (`src/reviewer.ts:1-3`, `src/review-evidence.ts`) was retired.
- **Where redundant review still runs actively:**
  - **Automatic Build Review (`src/build-review.ts`) contradicts `AGENTS.md:31`**: `AGENTS.md:31` declares *"There is no separate model-review stage"*, yet `queueBuildReview` (`src/build-review.ts:89-136`, called on every built run at `src/dispose.ts:295`) queues a separate read-only model reviewer whenever `store.reviewSwitch(repo, now).on` is true — and **`reviewSwitch` defaults ON** whenever *either* `hands-off` mode is active *or* any `review` phase agent is configured at project/installation scope (`src/store.ts:4310-4326`).
  - **Multi-pass review send-back loop**: `AUTO_SEND_BACKS = 2` (`src/build-review.ts:149`) sends builds back on model-graded `HIGH` findings up to **2 times per task family** (up to **3 full build → check → review passes** — even though comments/docs at `src/build-review.ts:8`, `src/modes.ts:241`, and `src/operate.ts:13121` still claim it sends back *"once"*). Worse, the reviewer runs in an empty scratch dir with **only** `--tools Read` and `REVIEW-DIFF.patch` (`src/provider.ts:300-310`, `src/build-review.ts:379,385`), unable to read callers or surrounding code to confirm whether a suspected `HIGH` bug is real.
  - **Fast-mode Auto-Finish coupled to model review**: `finishAutomatically` (`src/assignment.ts:680-690`) refuses to auto-finish a passing green build unless `review.state === "reviewed"` with 0 HIGH findings — forcing an LLM review pass even when deterministic checks passed!
  - **Dead work left over from the retired criterion reviewer**: `captureReviewContext` (`src/builder.ts:3362-3381`, `src/review-context.ts:722-749`) still runs on every rubric-bearing build, reading up to **200 git blobs / 32 MiB** to seal `review-context.json` that no active reviewer reads.
  - **Mid-turn Lead output review loops** (`src/lead.ts:756-771`, `src/reply-shape.ts:380-477`): regex-triggered `deliverableRepair` and `shortenAsk` turns add extra LLM passes inside `runLeadTurn`.
  - **Optional pre-flight task-sizing classifier** (`src/task-sizing.ts:97-162`): off by default, spawns Haiku 5.5 / Jev with a 5s budget before planning.

**Likely cost**
- **Tokens & latency (High):** Automatic build review adds an extra model invocation (with up to 256 KB / ~64k tokens of inlined diff) on every passing build when enabled, and each false-positive `HIGH` from diff-only blindness triggers a full rebuild + full check + second review (up to 3× task cost). `captureReviewContext` burns I/O and disk storage on every rubric build for zero consumer.

**Recommendation**
- **Remove immediately:** Stop running `captureReviewContext` (`src/builder.ts:3362-3381`) unless/until an active consumer exists.
- **Loosen / realign:** Make `reviewSwitch` explicitly opt-in per project rather than implicitly ON whenever a `review` config row exists (`src/store.ts:4310-4326`), reconcile `AUTO_SEND_BACKS = 2` with the documented 1-send-back policy (or make it configurable with default 1), and decouple `finishAutomatically` (`src/assignment.ts:684`) so projects with review intentionally OFF can still auto-finish on passing approved checks. When automatic review *is* enabled, grant read-only worktree access (instead of a diff-only scratch dir) so findings are grounded in actual code rather than diff guesses.
- **Keep:** Deterministic post-commit `settleProof` checks, release-check gates (`src/check-failure.ts`), and human review on Ready results.

---

### 3. Reasoning scaffolds — **NO** *(with a native-thinking compatibility bug)*

**Concrete evidence**
- Full codebase search across `src/` and `AGENTS.md` found **zero** `<brainstorm>`, `<thinking>`, `<scratchpad>`, `"think step by step"`, or dedicated `"think"` tools.
- Fields like `"reason"` in `src/subagents.ts:195` (*"one plain sentence saying why, for your manager's log"*) and optional `"decisions"`/`"assumptions"`/`"notDone"`/`"risks"` in `src/builder.ts:4489-4494` are concise human-review disclosures, not reasoning scaffolds.
- **However — opposite bug blocking native thinking:** `parseLeadProviderWrapper` (`src/converse.ts:567-579`) and `parseProviderWrapper` (`:857-861`) for `anthropic-api` **reject** any response content block whose `type` is not `"text"` or `"tool_use"`:
  ```ts
  // src/converse.ts:576-578
  } else {
    return { ok: false, problem: "bad-block" };
  }
  ```
  By contrast, the Flexible Sign-In relay (`src/agent-thread/guards.ts:717`) explicitly permits `"thinking"` and `"redacted_thinking"`. On models with always-on native thinking (Opus 5.5), direct-API Lead calls can fail with `malformed-reply` (`bad-block`).

**Likely cost**
- **Quality & reliability (High on direct Anthropic API):** Breaks or prevents native interleaved thinking on direct-API Lead sessions.

**Recommendation**
- **Keep:** Continue avoiding `<brainstorm>` / think-tool scaffolds.
- **Fix:** Update `src/converse.ts:567-579` and `:857-861` to accept and preserve/skip `thinking` and `redacted_thinking` blocks on Anthropic responses (and echo them properly across multi-step tool turns per Anthropic's API contract).

---

### 4. Fixed process guidance — **YES** *(Primary anti-pattern in Toolroll)*

**Concrete evidence**
- **13-layer builder prompt + 10 ad-hoc worktree file protocols** (`src/builder.ts:1767-1802,4242-4635`, `src/agent-pulse.ts:114-131`, `src/follow-through-brief.ts:12-40`):
  - A single builder launch concatenates up to 13 blocks (`sendBackFolderNote`, fenced `AGENTS.md` up to 64 KB, `standingDirectionsContext`, `projectSkillContext`, up to 24 KB `knowledgeContext` JSON, `deliverCodeMap`, `lessonContext`, the ~400-line `brief()` builder, `repairFallbackText`, canonical signed `rubric` notice, `sharedDepsBrief`, `statusBrief`, and `followThroughBrief`).
  - Within `brief()`, `statusBrief()`, and `followThroughBrief()`, the agent is instructed to manually coordinate up to **10 separate worktree file protocols**, most requiring exact nonce filenames, JSON schemas, byte caps, and atomic temp-file-then-rename choreography:
    1. `STANDING-ORDERS-PARK-<nonce>.json` (blocking decision, 2–6 options, temp+rename, `src/builder.ts:4468-4477`)
    2. `STANDING-ORDERS-DONE-<nonce>.json` (handoff v2 with 9 fields, temp+rename, `:4482-4502`)
    3. `STANDING-ORDERS-PROOF-<nonce>.json` (screenshot manifest, `:4515-4520`)
    4. `STANDING-ORDERS-STATUS-<nonce>.jsonl` (append-only board status JSONL, `src/agent-pulse.ts:118-129`)
    5. `STANDING-ORDERS-PROGRESS-<nonce>.json` (re-emit **all** milestones with exact `revisionHash` on every state change, temp+rename, `src/builder.ts:4555-4570`)
    6. `STANDING-ORDERS-PROPOSAL-<nonce>.json` (full replacement 5-heading markdown plan, temp+rename, `:4575-4592`)
    7. `STANDING-ORDERS-STEER-<nonce>/*.json` (poll after every milestone, verify `key`, move to `handled/`, `:4530-4548`)
    8. `STANDING-ORDERS-STEER-<nonce>/findings/*.json` + `answers/<id>.json` (`src/follow-through-brief.ts:22-27`)
    9. `STANDING-ORDERS-STEER-<nonce>/failing-first.json` (`:28-34`)
    10. `STANDING-ORDERS-OBSERVATIONS.json` (`src/builder.ts:4441-4453`)
  - **Self-inflicted prompt-injection confusion:** `src/builder.ts:4613-4634` carries a 13-line legalistic patch explaining why an earlier wording caused builders to refuse ordinary imperative scopes before doing any work.
  - **Prescriptive debugging workflow** (`src/builder.ts:4454-4463`): dictates exact steps for failed checks (*"inspect the saved command... rerun only the failing test once... compare the original base... run affected tests and typecheck..."*).
- **Rigid 5-heading planner template** (`src/planner.ts:232-254`):
  > `"The plan string MUST use these five headings, once each and in order: ## Approach / ## Milestones / ## Dependencies / ## Risks / ## Proof"` — ≤12 items/list, strict UTF-8 byte limits; failing any formatting rule rejects the whole plan and triggers up to 2 repair turns (`src/planner.ts:1115-1334`).
- **Massive `LEAD_CONTRACT` (`src/lead-contract.ts:2-40`) + regex voice rewriter (`src/reply-shape.ts`)**:
  - **37 paragraphs, 16,834 bytes / 2,615 words (~4.2k tokens)** sent on every Lead step. Prescribes exact status word counts (`"one summary (30 words), at most three numbered actions (35 words each)"`, `:37`), a 13-word vocabulary ban (`"don't write operator, owner, execution, run, scope, digest, dispatch, lane, standing, ceiling, candidate, gate or contract"`, `:6`), hard-coded alias patches (`"When the user says 'Neon', they mean the Gemini 4 Neon agent"`, `:13`), and step-by-step tool choreography (`:9-12,16,20,29,33`).
  - `src/reply-shape.ts:1-477` then deterministically strips headers, caps bold at 3 anchors of ≤40 chars, rewrites URLs, and deletes internal IDs post-hoc via regex.
- **Unbounded Standing Directions injection** (`src/standing-directions.ts:15-17,343`): up to 200 rules × 500 chars injected whole into Lead, Planner, Builder, and Reviewer (`"STANDING DIRECTIONS (always follow in full; never ignore or truncate):"`), with no staleness/pruning mechanism.
- **`AGENTS.md` itself (`AGENTS.md:1-133`)**: **22,418 bytes / 3,455 words (~5.6k tokens)** loaded on *every* coding session in this repo (`CLAUDE.md:3` points straight to it; `src/builder.ts:1767-1771` injects up to 64 KB of `AGENTS.md` into non-`CLAUDE.md` repos):
  - **10 lines (`:35-44`)** repeat rules already mechanically enforced by `scripts/guard-checks.mjs` rules 1–9 (including exact rule numbers and comment pragmas).
  - **7 lines (`:63-69`)** spell out a 6-step mechanical migration-renumbering recipe only needed when a schema collision happens.
  - **8 lines (`:95-102`)** give operational instructions for *driving* Toolroll, contradicting line 106 (*"This file is for changing Toolroll. To drive it as an agent ... see docs/agents.md"*).
  - **25 lines (`:108-133`)** inject YouIyouX UI rituals (with line 117 & 121 duplicated verbatim) on pure backend/security/database tasks.
- **Internal contrast:** Direct Chat (`src/agent-thread/direct-host.ts:96-113`) uses a single 3-line `[Workspace boundary: ...]` paragraph and lets the agent work naturally — demonstrating that Toolroll's own newer surface already knows how clean this can be.

**Likely cost**
- **Tokens (Very High):** ~5.6k tokens of `AGENTS.md` + several thousand tokens of mailbox choreography on every build; ~11k tokens fixed prefix on every Lead step.
- **Reliability & flexibility (High):** Agents lose turns juggling 10 file protocols, forget `DONE` (forcing `resumeUnhandedWork` / `no-handoff` strikes, `src/builder.ts:3498-3585`), or burn repair turns on 5-heading markdown/byte-limit mismatches rather than solving the actual engineering problem.

**Recommendation**
- **Trim & modularize `AGENTS.md` (target ≤8 KB):** Delete lines `:35-44` (let `scripts/guard-checks.mjs` output explain failures when tripped), delete duplicate `:121`, move the migration renumbering steps (`:63-69`) into `scripts/schema-claims.mjs` output or a skill, move YouIyouX rules (`:108-133`) to a UI skill or `src/browser/AGENTS.md`, move operational deploy rules (`:95-102`) to `docs/agents.md`, and state the *why* behind kept rules.
- **Simplify builder/planner protocols:** Collapse the 10 worktree file protocols down to at most 2 (or a single brokered MCP/CLI `toolroll_finish` / `toolroll_park` / `toolroll_report` tool so the agent never has to do temp+rename JSON choreography). Drop mandatory full-list `PROGRESS` rewrites (the host already streams tool events via `liveLog` / `agent-turns.ts`) and `FAILING-FIRST` proof files. Loosen planner output so `plan` is free-form concise markdown (only `goal`, `outOfScope`, `touches`, `acceptance` are the signed contract — `src/planner.ts:247`).
- **Cut `LEAD_CONTRACT` by ~60%:** Apply Infinitary's "one home per rule" (`docs/plans/token-efficiency.md:77`): remove word-count micromanagement, duplicate tool routing rules, and prose rules already enforced by `reply-shape.ts` or tool schemas.
- **Keep (genuine safety boundaries):** Approved scope boundaries, branch/no-commit/no-push/worktree boundaries, `HEADLESS_RULE` (`src/decision.ts:384-389`, a genuine lifecycle fact about `-p`), concise data-vs-instruction framing (shortened to 2 crisp sentences instead of 13 legalistic lines), and the security invariants in `AGENTS.md`.

---

### 5. Narrow tools — **YES** *(on Lead, Coordinator MCP & Reviewer; NO on Builders/Direct Chat)*

**Concrete evidence**
- **Lead Agent tool sprawl — 79 tools total** (`src/lead-tools.ts:555-633,741-2886`, `src/lead-budget.test.ts:18-33`):
  - **42 core tools** (`27,319 B` schemas) + **37 deferred tools** (`find_tools`, up to 3 searches/turn, 6 results/search) = **`85,361 B`** full registry.
  - Severe single-purpose overlap:
    - **7 status/overview reads:** `get_brief`, `recap`, `get_project_activity`, `list_tasks`, `queue`, `get_task`, `get_recent_updates`.
    - **5 queue/task micro-mutators** (`propose_next`, `propose_reserve`, `propose_hold`, `propose_unhold`, `propose_cancel`) sitting beside `propose_task_action` (9 ops), `propose_dependency_repair` (3 ops), and `propose_action` (39 ops — which **duplicates** `task_cancel` and `task_resume`, `src/chat-actions.ts:216-217`!).
    - **5 task-filing tools:** `propose_task`, `propose_start`, `propose_sweep`, `propose_report_followups`, `orchestrate_workflow`.
    - **5 result-inspection tools:** `get_result`, `get_diff`, `get_check_log`, `get_acceptance_evidence`, `get_result_images`.
    - **5 overlapping memory/rule tools:** `remember`, `manage_standing_directions`, `search_project_memory`, `get_project_knowledge`, `propose_action(decision_record|knowledge_instructions|lead_about_you)`.
    - **~32 KB of frozen flow/subagent schemas** still carried in the registry (`propose_flow`: `8,469 B` description / `25,585 B` full schema; `get_flows`: `3,941 B`; `propose_subagent`: `2,466 B`) despite the 2026-11-14 feature freeze (`AGENTS.md:20`).
    - Discovery bug: `tidy_preview` is deferred yet missing from `LEAD_TOOL_KEYWORDS` (`src/lead-tools.ts:569-606`), breaking `find_tools`.
  - **Cache-busting deferred tool loading on Direct API:** Appending `find_tools` results to `tools[]` mid-reply (`src/lead.ts:417-420`) invalidates the entire Anthropic prompt cache prefix (tools → system → messages, `docs/plans/token-efficiency.md:26,51`).
  - **Emulated tool calling on Subscription Lead (`src/subscription-chat.ts:81-106,134-144`):** Disables native tool calls and forces double-serialized `argumentsJson` inside a strict JSON envelope with a 2,048-byte `LEAD_TOOL_CALL_CAP_BYTES` cap (`src/converse.ts:407`).
- **Coordinator MCP Gateway — 26 micro-verb tools** (`src/mcp-core.ts:121-259`): Mirrors Lead's fragmentation (5 overlapping reads, 7 separate `propose_*`, 7 separate `*_assignment*`).
- **Automatic Build Reviewer locked to `--tools Read` in an empty scratch dir** (`src/provider.ts:303-304`, `src/build-review.ts:379,385`): Can only read `REVIEW-DIFF.patch`, not the repository it's reviewing.
- **Good side (Builders & Direct Chat):** Builders and Direct Chat agents get general shell, filesystem, git, and brokered MCP tools inside the OS fence.

**Likely cost**
- **Tokens & latency (Very High):** 27.3 KB of core schemas paid every Lead step; `find_tools` wastes a step + busts direct-API prefix cache; overlapping tools cause multi-step bouncing.
- **Quality (Medium–High):** Tool-selection confusion between `propose_cancel` vs `propose_action(task_cancel)` or `propose_task` vs `propose_start` vs `orchestrate_workflow`; diff-only reviewer generates speculative `HIGH` findings.

**Recommendation**
- **Consolidate Lead (79 → ~25–30) and Coordinator MCP (26 → ~12) tools:** Merge the 5 queue `propose_*` tools into `propose_task_action`, delete duplicate `propose_action` entries (`task_cancel`, `task_resume`), merge `get_result`/`get_diff`/`get_check_log`/`get_acceptance_evidence` into one parameterized `get_result(run, include: [...])` tool, unify status reads, move `propose_flow`/`get_flows`/`propose_subagent` documentation out of tool descriptions into on-demand guide reads (or omit when a project has no flows/subagents), and fix `tidy_preview` keywords.
- **Preserve cache stability on Direct API:** Use Anthropic's native `defer_loading` / tool search or deliver found schemas as message content rather than mutating `tools[]` mid-reply.
- **Keep (genuine safety boundaries):** Non-approving MCP boundaries, secret-isolated tool brokering, output redaction, read-only scout tool allowlists, and headless tool restrictions.

---

### 6. Mis-calibrated sub-agents — **PARTLY**

**Concrete evidence**
- **Cold-session Planner → Builder → Reviewer split** (`src/planner.ts`, `src/builder.ts`, `src/build-review.ts`, `docs/plans/token-efficiency.md:28,135`):
  - Planner, Builder, and Reviewer are three separate cold-started agent sessions with zero shared session state. For any medium/large task (triggered heuristically at `>= 280 chars`, `>= 2 touches`, or keywords like `refactor`/`performance`/`workflow` when sizing is off, `src/task-sizing.ts:52-60,302-324`), the Planner explores the codebase and writes a 16 KB markdown+JSON plan, then throws away its context and the Builder starts completely cold to re-read the same files, followed by a third cold Reviewer session reading only the diff.
- **Org-chart flow Subagents + mandatory Lead delegation** (`src/subagents.ts:79-124`, `src/lead-contract.ts:26`):
  - Four org-chart starter personas (`Maya · Support`, `Leo · Sales`, `Ada · Ops`, `Theo · Triage`), run as isolated tool-less JSON-envelope loops (`TURNS_PER_RUN = 8`, `CALLS_PER_VISIT = 12`, zero repo access, zero Lead history).
  - `src/lead-contract.ts:26` mandates delegation whenever a person names a subagent:
    > *"When the operator says 'ask Rosa to …' or writes to one by name ('@rosa, …'), delegate with propose_subagent ask in their words; never do its work yourself or speak for it. Draft the ask even when it seems to lack a tool or the knowledge for it"*
- **What Toolroll already does well:**
  - `AGENTS.md:20` already froze new subagent features.
  - Inside a build session, Claude/Codex agents can spawn their own native subagents freely (`src/stream-scope.ts` cleanly isolates subagent stream events from top-level envelope parsing).
  - `propose_sweep` (`src/lead-sweep.ts`) splits parallel work cleanly by independent items rather than org roles.

**Likely cost**
- **Tokens & latency (High):** Cold Planner → Builder handoff duplicates repository exploration; cold Build Reviewer adds a third cold pass (and up to 2 full rebuild cycles). Mandatory delegation to under-equipped subagents adds wasted turns when a subagent lacks tools.
- **Quality (Medium):** Loss of rich repository understanding between Planner and Builder (compressed through a strict 16 KB 5-heading markdown file).

**Recommendation**
- **Loosen the Planner → Builder split:** Raise the automatic planning threshold so routine multi-file tasks build directly unless the user asks for plan-first or the task is genuinely risky/ambiguous; when a plan *does* run on the same provider/model, support `--resume <planSession> --fork-session` (`docs/plans/token-efficiency.md:135`) so the builder inherits the planner's warm context and cache.
- **Soften `LEAD_CONTRACT:26`:** When the Lead can see from `get_subagents` that a named subagent lacks the required tool/permission, let the Lead tell the user directly instead of blindly drafting a doomed ask card.
- **Keep:** Explicit plan-before-build approval gate for risky, broad, or user-requested plan-first work (a genuine human consent boundary), and `stream-scope.ts` isolation for native coding-agent subagents.

---

### 7. Undersized token budgets (and hidden/miscalibrated output & step limits) — **YES**

**Concrete evidence**
- **`MAX_OUTPUT_TOKENS = 2_048` hardcoded for ALL Direct-API Lead & Fleet Chat models** (`src/converse.ts:38,558,737,809,1000,1014`):
  - Identical 2,048-token limit regardless of model — fatally undersized for models with always-on thinking (e.g., Opus 5.5, explicitly cited in the article).
  - `parseLeadProviderWrapper` (`src/converse.ts:558`) **rejects** any response with `tokensOut > MAX_OUTPUT_TOKENS` as `"no-usage"`.
- **Tight Lead structural caps (`src/converse.ts:402-410`, `src/lead.ts:73,448-450`):**
  - `LEAD_TOOL_CALL_CAP_BYTES = 2_048` (`:407`) rejects a single tool call `{id, name, args}` over 2 KB as `bad-tool-call` (cramped for detailed `propose_task` / `propose_flow` payloads).
  - `LEAD_MAX_STEPS = 8` (`:402`) and `LEAD_MAX_CALLS_PER_STEP = 4` (`:403`), **silently reduced toward 1** when remaining session/weekly budget is low (`src/lead.ts:448-450`) without telling the model!
  - `LEAD_CONTEXT_MAX_BYTES = 8_000` (`src/text-limits.ts:206`), `LEAD_HISTORY_CAP_BYTES = 16_384` (`src/lead.ts:73`), `LEAD_TOOL_RESULT_CAP_BYTES = 16_384` (`src/converse.ts:405`) — while the static prompt+core schemas consume `43,435 B`!
- **Tight repair turn cap (`STRUCTURED_REPAIR_MAX_TURNS = 4`, `src/structured-output.ts:16`, `src/scope.ts:136`)**: Fine for pure JSON syntax fixes, tight if a repair needs to re-read a file or image.
- **Stale bucket model routing (`src/model-routing.ts:39-58`)**: Hardcodes older model IDs (`claude-haiku-4-5`, `claude-sonnet-4-6`, `claude-opus-4-6`, `gpt-5.4`, `gemini-2.5-*`) instead of the current catalog (`model-catalog.ts:53-57` / `agent-thread/providers.ts:357-360`: Claude 5.5, GPT-6.2, Gemini 4).
- **What Toolroll already fixed:** Removed `DEFAULT_MAX_TURNS = 40` on builds (`docs/judgment-rules.md:28-30`), set `CLAUDE_LIMITS.maxTurns = 1_000` as a high runaway backstop (`src/scope.ts:135`), and keeps oversized scout/subagent outputs whole after 1 shorten attempt instead of silently truncating (`src/text-limits.ts:1-4`, `src/scout.ts:664-671`).

**Likely cost**
- **Quality & reliability (Very High on Direct API Lead):** Truncated replies, failed tool calls (`bad-tool-call` / `no-usage` / `bad-block`), and premature Lead stop-at-cap endings (`src/lead.ts:887`).
- **Tokens (Medium):** When `LEAD_MAX_STEPS` runs out after mandatory pre-step gates, the user must send *"carry on"*, paying another full turn.

**Recommendation**
- **Raise and model-scale `MAX_OUTPUT_TOKENS`** in `src/converse.ts:38` (e.g., `16_384` default / `32_768` for thinking models), raise `LEAD_TOOL_CALL_CAP_BYTES` from `2_048` → `16_384` (adjusting worst-case reservation accordingly, or reserving per-step rather than triangularly across 8 worst-case steps), and raise `LEAD_MAX_STEPS` to `12–16` once pre-step gates are trimmed.
- **Expose budget ceilings** to Lead when `maxSteps` is reduced by remaining allowance so it wraps up cleanly rather than crashing into a silent cap.
- **Sync `BUCKET_MODELS`** (`src/model-routing.ts:39-58`) with `model-catalog.ts`.
- **Keep:** `CLAUDE_LIMITS.maxTurns = 1_000` backstop, monthly/per-run spend caps, and fail-closed blind-spend accounting (genuine financial safety boundaries).

---

### 8. No sense of time — **YES** *(plus a live 15s timeout bug)*

**Concrete evidence**
- **Every running LLM agent is completely blind to elapsed time, timeouts, turn counts, and spend caps:**
  - **Builders (`src/builder.ts:4242-4635`, `src/live-input.ts:179-185`):** Enforces `1_200s` idle timeout (or legacy `1_200s` / unsealed `1_800s` hard wall clock), ACP `3_600s` hard + `900s` idle (`src/scope.ts:137-159`), Claude `maxTurns = 1_000`, and optional `--max-budget-usd`. **None** of these limits or elapsed durations are ever shown to the agent. `LiveInput` abruptly sends `interrupt` + closes stdin when `maxTurns` is hit (`src/live-input.ts:179-185`) with no prior wrap-up warning; `src/builder.ts:4783-4792` explicitly notes real runs dying at the ceiling before writing a handoff.
  - **Planners (`20m` idle, `src/planner.ts:79`), Scouts (`20m` idle, `src/scout.ts:62`), Reviewers (`10m` idle + `30m` hard / `20m` Codex cap, `src/build-review.ts:53-54`, `src/provider.ts:877`), Subagents (`180s` hard, `src/subagents.ts:254`):** Zero time signals.
  - **Lead (`TURN_WALL_CLOCK_MS = 240_000` across ≤8 steps, `src/converse.ts:39`, `src/lead.ts:601,636`):** `DATA.you.today` gives the starting clock to the minute (`src/lead-context.ts:103`), never elapsed time, remaining turn deadline, or remaining step count.
  - **LIVE BUG — Hidden 15-second hard kill on Direct Chat ACP turns:**
    - `runAcpTurn` (`src/agent-thread/acp-turn.ts:199-226`) calls `runAcpSession(...)` passing **neither `timeoutMs` nor `idleTimeoutMs`**.
    - Inside `runAcpSession` (`src/exec.ts:1972-1975`), `streamWatchdog` (`src/exec.ts:698,715,738-741`) computes:
      ```ts
      const hardMs = options.timeoutMs ?? (options.idleTimeoutMs === undefined ? DEFAULT_TIMEOUT_MS : undefined);
      ```
      where `DEFAULT_TIMEOUT_MS = 15_000` — arming a **15-second hard `forceKill()`** on every Direct Chat ACP session (OpenCode, Cursor, Antigravity `agy acp` / Neon, Cline, Goose)! Moreover, `acpTurnFailure` (`src/agent-thread/acp-turn.ts:82-101`) never checks `result.timedOut`, masking the cause.
- **Ironic precedent in the same codebase:** Toolroll *already* passes `limitMs` to non-LLM check scripts (`src/check-report.ts:254`, `src/check-load.ts:110`: *"Advisory to the check itself (the limit is a plane value the check is told)"*).

**Likely cost**
- **Reliability (Critical for Direct Chat ACP; High for unattended builds/Lead):** ACP Direct Chats get killed at 15s; builders/reviewers/Lead cannot pace work, parallelize, or wrap up and write their handoff before hitting a hidden wall clock, turn cap, or budget cap.

**Recommendation**
- **Fix immediately:** In `src/agent-thread/acp-turn.ts:199-226`, pass an explicit idle timeout (or disable the 15s `DEFAULT_TIMEOUT_MS` fallback for interactive Direct Chat, matching `chat-turn.ts`) and handle `result.timedOut` cleanly in `acpTurnFailure`.
- **Expose time & resource budgets to agents:**
  - Include the real wall-clock/idle timeout, turn cap, and spend cap (when set) plus explicit pacing guidance (*"use the time/budget needed to finish cleanly"* vs *"wrap up quickly"*) in `builder.ts:brief()`, `planner.ts:plannerBrief()`, `scout.ts:scoutBrief()`, and `build-review.ts:reviewBrief()`.
  - On every Lead step (`src/lead.ts:600`), append a 1-line resource stamp (e.g., `[Step 3/8 · 182s remaining]`) in the latest tool result or trailing user message (after the cache breakpoint so caching is preserved!).
  - On `LiveInput` Claude builds (`src/live-input.ts`) and steering hooks (`steer-mailbox.ts`), deliver a wrap-up warning at ~85–90% of `maxTurns` / `timeoutMs` so the agent writes its handoff cleanly instead of being killed mid-edit.
- **Keep:** All hard watchdogs and idle timeouts as safety backstops (`docs/judgment-rules.md:39`).

---

### 9. Boosters (and uncalibrated effort control) — **PARTLY**

**Concrete evidence**
- **What Toolroll does well on prose boosters:** Toolroll avoids walls of ALL-CAPS hype (`AGENTS.md`: **0** occurrences of `MUST`/`CRITICAL`/`IMPORTANT`; `lead-contract.ts`: only 1 `NEVER` at `:12`; `subagents.ts`: 0; `build-review.ts`: only 1 `ONLY` at `:338`). Small pockets remain in `planner.ts` (`MUST` `:232`, `REQUIRED` `:249`, `BY THAT EXACT ID` `:250`), `builder.ts` (`ONE` ×6, `NOT` `:4478`, `STOP` `:4586`), `converse.ts` (`EXACTLY` `:974`, `REQUIRED` `:978`), and `standing-directions.ts:343` (`"STANDING DIRECTIONS (always follow in full; never ignore or truncate):"`).
- **Where effort control is missing (forcing reliance on prose instructions instead of `effort`):**
  - **All sealed unattended runs (Builder, Planner, Scout, Review) NEVER pass `--effort`, `alwaysThinkingEnabled`, `model_reasoning_effort`, or `--thinking`!**
    - `src/provider.ts:474`: `const inheritedFrom = (invocation: Invocation) => invocation.model === null && invocation.phase !== "review" ? invocation.inherited ?? {} : {};`
    - Because every sealed profile resolves a concrete model ID (`src/scope.ts:125-127`, `src/agentconfig.ts:155`), `invocation.model` is **never `null`**, making `alwaysThinkingEnabled` (`:490-493`) and `model_reasoning_effort` (`:773`) dead code on sealed builds!
    - `claudeArgv` (`src/provider.ts:430-465`), `piBuildArgv` (`src/pi-build.ts:273-287`), `geminiArgv` (`src/provider.ts:890-921`), and `acp-client.ts:529` never pass `--effort` or `--thinking` at all.
  - **Direct API Lead** (`src/converse.ts:735-747,807-816`), **Codex Subscription Lead** (`src/subscription-chat.ts:365-376`), **Subagents** (`src/subagents.ts:263-265`), and **OpenRouter / ACP Direct Chat** (`src/agent-thread/providers.ts:190-192`) also omit effort parameters.
  - By contrast, **Claude Subscription Lead** (`src/subscription-chat.ts:417,430`, `src/lead.ts:656`), **Task Sizing** (`src/task-sizing.ts:119`), and **non-ACP/non-OpenRouter Direct Chat** (`src/agent-thread/providers.ts:695-713`) *do* use native `--effort` / `model_reasoning_effort` / `--thinking` well!

**Likely cost**
- **Quality & tokens (High):** Routine small builds and short repair/review passes run at the CLI's uncontrolled default effort instead of calibrated `low`/`medium`/`high`, while hard architectural builds/plans cannot be dialed up to `high`/`xhigh` via Toolroll's phase routing.

**Recommendation**
- **Wire `effort` into `ExecutionProfile` and `Invocation` (`src/scope.ts`, `src/provider.ts`, `src/pi-build.ts`, `src/converse.ts`):** Pass `--effort` (Claude), `-c model_reasoning_effort=...` (Codex), `--thinking` (Pi), and API `effort` (Direct Anthropic Lead). Default sensibly by phase/size (e.g., `low` for protocol repair & review, `medium` for routine builds, `high` for large/risky plans & builds) and expose the same knob users already have in Direct Chat.
- **Drop leftover emphatic phrasing** in `planner.ts:232,249-250`, `standing-directions.ts:343`, and `lead-contract.ts:12`.

---

### 10. Missing unattended problem/environment reporting channel (Article §4) — **YES**

**Concrete evidence**
- The article explicitly advises: *"In unattended runs, give Claude a tool to report problems with its task or environment, such as a missing file, a credential that doesn't work, or a tool that fails without an error. These reports can reveal harness problems you might otherwise miss."*
- **Fenced unattended builds have NO working channel for this:**
  - The existing host-side request flow (`src/agent-requests.ts`, `src/agent-network-request.ts`) writes into plane state outside the build sandbox, and `builder.ts:brief()` never exposes a reporting channel for fenced builds.
  - `STANDING-ORDERS-PARK-<nonce>.json` (`src/decision.ts:112-147`) **rejects** any park with fewer than 2 options (`too-few-options`, `:155`) — forcing an agent that hits a broken tool credential, missing fixture, or egress block to invent fake choices.
  - `STANDING-ORDERS-STATUS-<nonce>.jsonl` `{"status":"blocked","note":"..."}` (`src/agent-board.ts:27,43`) is capped at 200 chars and explicitly *"Display state, never evidence: nothing here changes a run's outcome."*
  - `STANDING-ORDERS-DONE-<nonce>.json` `status: "failed"` maps to generic free-text `agent-reported` (`src/needs-you.ts:306`), burning a build strike without capturing structured harness diagnostics.

**Likely cost**
- **Quality, speed & operability (High):** Silent harness failures (missing env/fixtures, stale broker credentials, blocked package hosts, flaky MCP tools) look like agent incompetence or strike-burning failures instead of actionable environment reports.

**Recommendation**
- **Add a structured environment-problem report channel reachable from inside the fence:** Either extend the terminal handoff with an optional typed `environmentProblems: [{ kind: "missing-file" | "network-blocked" | "credential" | "tool-error" | "setup", target, detail }]` array (persisted to a queryable table/artifact for harness audits and surfaced distinctly in Needs-you without burning a "bad agent" strike), or expose a brokered tool that lets fenced agents file structured requests while preserving human approval for any access change.
- **Keep:** Plane state isolated from fenced builds; human-only approval for any network or setup widening.

---

### 11. Output-format enforcement, parsers & repair loops — **YES**

**Concrete evidence**
- **Inconsistent JSON normalization across parsers:**
  - `parseHandoff` (`src/decision.ts:321`), `parseBuildFindings` (`src/reviewer.ts:249`), and `planner.ts` (`:323,489`) call `normalizeStructuredJson` (strips BOM, outer whitespace, single ```` ```json ```` fence, single JSON-string wrapper).
  - **`parseDecision` (`src/decision.ts:119`), `parseReport` (`src/scout-report.ts`), and `parseProof` (`src/proof.ts`) do NOT call `normalizeStructuredJson`!** On builder parks (`src/builder.ts:3871`) and scout parks/reports (`src/scout.ts:611`), a simple ```` ```json ```` fence or BOM causes a validation failure — triggering extra repair turns on builders and an **immediate `malformed-decision` incident (0 repair turns)** on scouts!
- **Compounding nested retry/repair loops:**
  - `resumeUnhandedWork` (`src/builder.ts:3507-3585`) grants up to `REPAIR_TURNS = 2` resumed turns, **each with the full build `effective.maxTurns` and `30m` timeout** (`:3541,3553`), and if it still lacks a handoff, emits `no-handoff` which then burns up to `MAX_STRIKES = 3` full retries!
  - Stacked across a task family in `hands-off`: up to 3 `check-repair` revisions × up to 2 `AUTO_SEND_BACKS` review revisions × 3 builder strikes × 2 full-budget unhanded resumes × 3 vanished retries (`src/vanished-retry.ts:27-35`).
- **What Toolroll does well here:** `normalizeStructuredJson` (`src/structured-json.ts:9-59`) is strictly syntax-only (never scrapes prose or guesses fields); `parseHandoff` (`compactHandoffText`, `src/decision.ts:275-306`) deterministically compacts verbose prose rather than discarding finished code; `scout.ts:664-671` accepts over-length reports whole after 1 shorten attempt; `check-repair.ts` enforces strict-shrink no-progress stops and deduplication (`UNIQUE(family_root, revision, failure_key)`).

**Likely cost**
- **Tokens & latency (Medium–High):** Avoidable repair turns / incidents on fenced JSON; runaway worst-case spend when nested repair/review/strike loops compound.

**Recommendation**
- **Quick fix:** Call `normalizeStructuredJson` uniformly in `parseDecision`, `parseReport`, and `parseProof` (same syntax-only rule).
- **Bound unhanded-work resume:** Cap `resumeUnhandedWork` turns tightly (e.g., 1 short wrap-up turn, `maxTurns: 10`, `5m` timeout) when changes are already in the tree and only the handoff is missing, instead of granting two full 30-minute build budgets.
- **Add a task-family spend/attempt ceiling** across combined `check-repair` + `build-review` + `strikes` so nested retries cannot multiply silently.
- **Keep:** Fail-closed authority checks, secret redaction on raw attempts, and `compactHandoffText` forgiveness on non-authority prose.

---

### 12. Context selection, truncation & eval feedback loop — **PARTLY**

**Concrete evidence**
- **Upside-down Lead token allocation:** Fixed static rules + 42 core schemas consume **`43,435 B` (~11k tokens)** on every Lead step (`src/lead-budget.test.ts:18-22`), while live `DATA` is squeezed into **`8,000 B`** (`src/lead-context.ts:191`) and conversation history into **`16,384 B`** (`src/lead.ts:73`), dropping tasks/decisions/people whenever context fills.
- **Cold per-step Subscription Lead spawns:** Even after Phase 1 static `--system-prompt-file` landed (`src/subscription-chat.ts:415-431`), each of the up to 8 steps still spawns a new cold `claude -p --no-session-persistence` / `codex exec --ephemeral` process (`docs/plans/token-efficiency.md:25,129`).
- **No validated harness eval loop yet:** All 10 cases in `evals/manifest.json` are unvalidated toy JS drafts (`"validatedBy": null`, so `planCampaign` refuses canonical runs, `src/evals.ts:210-213`), and `src/lead-answer-eval.ts:173-185` reports latency & accuracy **without token/cost metrics**.

**Likely cost**
- **Tokens & speed (High):** Heavy fixed overhead per Lead step + inability to quantitatively verify whether removing a rule or tool saves cost without hurting accuracy.

**Recommendation**
- **Rebalance Lead context:** Shrink `LEAD_CONTRACT` + core schemas below 20 KB so more budget goes to `DATA` and history, and finish persistent Lead sessions (`docs/plans/token-efficiency.md` #4).
- **Measure unhobbling changes:** Add `tokensIn`/`tokensOut`/`cacheRead`/`cacheWrite` to `LeadAnswerReport` (`src/lead-answer-eval.ts:173-185`, a small fix rather than a new eval feature), and run shadow/diagnostic before-and-after comparisons whenever cutting prompt/tool structure.

---

## 3. Ranked Top-10 Changes (Checklist)

- [x] **1. Fix hidden 15s hard kill on Direct Chat ACP turns** (pass explicit idle timeout / remove `DEFAULT_TIMEOUT_MS` fallback; surface `result.timedOut`)
  - *Targets:* `src/agent-thread/acp-turn.ts`, `src/exec.ts`
  - *Fixes:* #8 No sense of time (live bug) · *Impact:* Critical (stops ACP Direct Chats from dying at 15s) · *Effort:* XS · *Safety:* Keep OS confinement & process custody
- [x] **2. Scale Direct-API `MAX_OUTPUT_TOKENS` to the model & allow Anthropic `thinking` / `redacted_thinking` blocks** (plus raise `LEAD_TOOL_CALL_CAP_BYTES` from `2_048`)
  - *Targets:* `src/converse.ts`, `src/lead.ts`
  - *Fixes:* #7 Undersized token budgets, #3 Native thinking · *Impact:* Very High (unblocks always-on thinking models and prevents truncated/rejected Lead replies) · *Effort:* XS–S · *Safety:* Keep reservation math & secret scan
- [x] **3. Remove `memoryUnsearched` & `capabilitiesUnread` multi-step pre-call gates in Lead** (put compact capabilities summary in `DATA`; decisions are already in `DATA`)
  - *Targets:* `src/lead-tools.ts`, `src/lead-context.ts`, `src/lead-contract.ts`
  - *Fixes:* #1 Verification rituals, #4 Fixed process guidance · *Impact:* High (cuts 1–2 LLM round-trips per proposal; fewer `LEAD_MAX_STEPS` hits) · *Effort:* S · *Safety:* Keep `get_decision` before `propose_answer` and confirmation cards
- [x] **4. Wire native `effort` / `model_reasoning_effort` / `--thinking` into sealed builds, plans, scouts & reviews** (remove dead `model === null` gate in `inheritedFrom`)
  - *Targets:* `src/provider.ts`, `src/scope.ts`, `src/pi-build.ts`, `src/converse.ts`
  - *Fixes:* #9 Boosters / uncalibrated effort · *Impact:* High (dial depth per phase/size natively instead of via prose rules) · *Effort:* S · *Safety:* Seal `effort` into `ExecutionProfile` like `model`
- [x] **5. Expose real time, step & budget signals to running agents** (brief limits, per-step Lead `[step/max · Ns left]`, `LiveInput` wrap-up warning before cutoff)
  - *Targets:* `src/builder.ts`, `src/planner.ts`, `src/scout.ts`, `src/lead.ts`, `src/live-input.ts`
  - *Fixes:* #8 No sense of time, #7 Hidden limits · *Impact:* High (eliminates blind ceiling crashes; improves pacing & clean handoffs) · *Effort:* S · *Safety:* Keep hard watchdogs & spend caps as backstops
- [ ] **6. Trim & modularize `AGENTS.md` (22.4 KB → ≤8 KB) & `LEAD_CONTRACT` (16.8 KB → ≤6 KB); delete builder/planner re-read rituals**
  - *Targets:* `AGENTS.md`, `src/lead-contract.ts`, `src/builder.ts`, `src/planner.ts`
  - *Fixes:* #4 Fixed process guidance, #1 Verification rituals, #9 Boosters · *Impact:* High (cuts ~3–6k tokens per self-build & Lead step; removes duplicate/outdated rules) · *Effort:* S–M · *Safety:* Keep security invariants and approval rules
  - *Lead half done 2026-12-27:* `LEAD_CONTRACT` 17,098 → 6,592 B; the rules only it holds are pinned in `src/lead-budget.test.ts`.
- [ ] **7. Realign Automatic Build Review with Lean Verification & delete dead `captureReviewContext`** (stop 32 MiB git reads, make `reviewSwitch` explicit opt-in, decouple `finishAutomatically`, cap send-backs at 1, allow read-only repo access when review is on)
  - *Done:* `captureReviewContext` turned out to have a reader (the automatic reviewer, and the hidden-key rule), so it stays but runs only when a review will read it. Read-only repository access had already landed (`src/review-broker.ts`).
  - *Not done, needs a decision:* sending work back once instead of twice. The limit of two is Alex's decision of 2026-12-07 and stays until they change it.
  - *Not done, needs a decision:* making review opt-in and letting green results finish without one. Automatic finishing leans on the review for two things nothing else does: a change with a possible private key goes to a person, and the goals are judged by someone. Without it, a passing check alone would accept both.
  - *Targets:* `src/builder.ts`, `src/store.ts`, `src/assignment.ts`, `src/build-review.ts`, `src/provider.ts`
  - *Fixes:* #2 Redundant review steps, #5 Narrow tools · *Impact:* High (eliminates 1–3× review/rebuild cost on routine tasks and false-positive diff-only `HIGH`s) · *Effort:* S–M · *Safety:* Keep deterministic post-commit checks & human review
- [x] **8. Normalize JSON uniformly in `parseDecision`/`parseReport`/`parseProof` & cap `resumeUnhandedWork` budget**
  - *Done:* the three parsers read past a code fence, a byte-order mark or a second JSON encoding, and nothing else. Secrets are removed from a build's summary as it is read. A missing handoff now gets one five-minute clock (a quarter of the build's time, never past its approved correction time), 10 turns a pass and a fifth of the spend cap, noted on the run (`src/handoff-wrap-up.ts`). *Not done:* a combined ceiling across check repairs, send-backs and strikes; each keeps its own limit.
  - *Targets:* `src/decision.ts`, `src/scout-report.ts`, `src/proof.ts`, `src/builder.ts`
  - *Fixes:* #11 Fragile parsers / compounding retries · *Impact:* Medium–High (prevents avoidable `malformed-decision` incidents & stops extra full build budgets for a missing handoff) · *Effort:* XS–S · *Safety:* Keep syntax-only normalization & fail-closed validation
- [x] **9. Consolidate Lead (79 → ~25) & Coordinator MCP (26 → ~12) narrow tools & unload frozen flow/subagent mega-schemas** (plus fix `tidy_preview` keyword & cache-safe deferred tools)
  - *Targets:* `src/lead-tools.ts`, `src/contracts/lead-tools.ts`, `src/mcp-core.ts`, `src/lead.ts`
  - *Fixes:* #5 Narrow tools, #4 Fixed process guidance · *Impact:* High (cuts ~15–25 KB of schemas, eliminates duplicate mutators, fixes Direct-API prefix cache invalidation) · *Effort:* M · *Safety:* Keep non-approving MCP boundary, redaction, and secret-isolated brokering
  - *Done 2026-12-27, by loading on demand instead of merging tools:* measured first, the Lead had 103 tools with 45 loaded and MCP listed 38. Now 31 load (schemas 29.8 → 23.4 KB) and MCP lists 12 (16.8 → 5.4 KB); every tool keeps its name and access. `propose_flow` (25.9 KB) and `propose_subagent` already loaded on demand. `tools[]` never changes mid-reply on any direct road, and the cache mark left the deferred tool that made supported models refuse the request.
- [x] **10. Collapse 10 worktree file protocols (→ 1–2 or brokered tool) & add structured unattended environment-problem reporting** (plus Planner→Builder `--fork-session` & fresh `BUCKET_MODELS`)
  - *Done:* the builder hands in one result file and appends to one live log. Questions, plan revisions, screenshots, observations and the failing-test report are parts of the result file; `src/build-result-file.ts` gives each its old file, so the old readers and their checks still judge it and older prompts keep working. A part already there that says something else is set aside, never used. Milestones are lines in the live log (`src/milestone-log.ts`). A new `blocked` status says this computer or the project's setup stopped the work: it stops at once, tells a person what was reported and is never retried on its own. What an agent reports has keys taken out before it is shortened or saved. Claude names in `BUCKET_MODELS` are current.
  - *Not done:* `--fork-session` (a resume change of its own). The folder operator notes arrive in stays: the agent only reads it and moves what it has read. Network and setup requests keep their own approvals; `blocked` grants nothing.
  - *Targets:* `src/builder.ts`, `src/agent-pulse.ts`, `src/follow-through-brief.ts`, `src/agent-requests.ts`, `src/model-routing.ts`
  - *Fixes:* #4 Fixed process guidance, #6 Sub-agent cold split, #10 Missing problem reporting · *Impact:* High (cuts protocol-failure strikes, surfaces silent harness/environment blockers, stops cold re-exploration) · *Effort:* M–L · *Safety:* Keep plane state isolated from fenced builds; require human approval for network/setup widening

---

## 4. What the Article Recommends That Toolroll Already Does Well

1. **Genuine, fail-closed safety boundaries (keep them all):** The article explicitly emphasizes keeping narrow boundary-enforcing tools, hard backstops, and required human approvals. Toolroll excels here: OS process confinement, per-run egress allowlisting, secret-isolated tool brokering, non-approving MCP boundaries, digest-bound human approvals, secret redaction, hardened git helpers, and sandbox tests.
2. **Direct Chat is already un-hobbled:** `src/agent-thread/direct-host.ts:96-113` and `src/agent-thread/providers.ts:695-713` give coding agents a 3-line boundary prompt, native tools, persistent `--resume` sessions, and native `--effort`/`model_reasoning_effort`/`--thinking` across Claude, Codex, Pi, and `agy -p` — a great internal blueprint for simplifying unattended builds.
3. **Deliberate structure-removal track record:** `docs/judgment-rules.md` and `docs/reduction-pass.md` show strong alignment with the article's "Goldilocks zone" philosophy — Toolroll already deleted `DEFAULT_MAX_TURNS = 40` (moving to a `1_000`-turn backstop + activity watchdog for active builds), removed the 5-open-decision attention budget and 5-answer planner cap, retired the old per-criterion model-review stage (`directAssessment: true`, no builder proof-repair agent), and removed provider fallback chains.
4. **Deterministic checks on finished work with bounded, deduplicated repair:** Running a single approved check after commit (`settleProof`), feeding specific failures back into `check-repair.ts` with `UNIQUE(family_root, revision, failure_key)` deduplication, strict-shrink no-progress termination, and stopping immediately on `agent-error` (`docs/judgment-rules.md:71`) matches the article's verification guidance cleanly.
5. **No reasoning scaffolds & restrained booster prose:** Zero `<brainstorm>`/CoT/think-tool hacks, and plain-English prompts largely free of `CRITICAL`/`IMPORTANT` walls.
6. **Model-free orchestration wherever a model adds no value:** `lead-follow.ts` idle observation and 2-minute sweep batching, `lead-debrief.ts`, `lead-plan-approval.ts`, `lead-commitments.ts`, `plane-review.ts`, `sweepTable` deterministic verdicts, and `handover-note.ts` (derived on read from DB records) avoid burning tokens on routine plumbing.
7. **Forgiving non-authority output handling & syntax-only JSON normalization:** `normalizeStructuredJson` (`src/structured-json.ts`) refuses risky prose scraping; `compactHandoffText` (`src/decision.ts:275-306`) compacts verbose handoff prose instead of discarding built code; `scout.ts:664-671` keeps over-length reports whole after 1 shorten turn.
8. **Clean external CLI contract & Phase 1 prompt-caching discipline:** `docs/agents.md` (`contract --commands --json`, exit codes `0/1/2/3`, `--key` idempotency, binary-served `skills get`), static `--system-prompt-file` + fixed empty cwd + `CLAUDE_CODE_PROMPT_CACHE_TTL=5m` for one-shot helpers (`src/subscription-chat.ts:415-431`, `src/claude-print.ts`), `--effort low` on Lead wakes/sizing/memory-pass, and `src/lead-budget.test.ts` guarding Lead prefix bloat in CI.
