# Token efficiency in Toolroll: what the best orchestrators do, where Toolroll stands, and what to change

Research date 2026-11-30. Toolroll checkout: `the repo`, branch `refactor/loc-reduction`. Read-only; nothing in the repo was edited. No live user data was read (`~/.config/toolroll` and `~/.config/standing-orders` were not touched), and the repo holds no fixture database with real token usage. Every Toolroll cache-hit figure below is therefore **derived from the code**, not measured. Section 5 gives the queries to measure it.

---

## TL;DR

Toolroll's **coding workers** are in decent shape. Each build is one long Claude Code or Codex session, which caches its own turns, and repairs resume the same session.

The **lead (chat) agent** is the large leak. On the default subscription path, every step of the lead's tool loop starts a brand-new `claude -p --no-session-persistence` (or `codex exec --ephemeral`) in a fresh random temp directory. The whole prompt goes in as **one user text block**: the 16 KB contract, 27 KB of core tool schemas, DATA, and the conversation. Anthropic can only read the cache at block boundaries where an earlier request wrote an entry, so from one step to the next almost nothing of Toolroll's own roughly 11k-token prefix can be read back. Each step is billed as a fresh cache write, and on a subscription `-p` gets the **1-hour TTL, so writes cost 2×**.

Fixing the prompt layout alone (static contract and core tools as a stable system prompt, fixed working directory) should cut lead input by **about 50–55%**. A persistent session per reply should cut it by **about 80%**.

The direct-API lead has a smaller version of the same problem: no cache breakpoint on the growing conversation, and DATA (which carries a minute-precision clock) sitting in front of the history.

Toolroll records cache read and write tokens (`chat_turn.cache_read_tokens` / `cache_write_tokens`, `run.usage_json`, `run-efficiency.ts`). It does not aggregate them per role or alert when the hit rate drops. Claude Code's own team declares SEVs on cache-hit regressions.

---

## 1. How Toolroll invokes models today

| Role | Transport | Session reuse | Cache posture (from code) |
|---|---|---|---|
| **Lead, subscription** (`claude-subscription` / `codex-subscription`). `subscription-chat.ts:250-320` | One `claude -p --output-format json/stream-json --json-schema … --safe-mode --no-session-persistence --tools "" --strict-mcp-config` **per tool-loop step**. Codex: `codex exec --json --ephemeral … -` per step. cwd is `mkdtemp("standing-orders-mate-")` | **None.** Up to `LEAD_MAX_STEPS = 8` cold processes per reply | Prompt = `system + protocol + AVAILABLE HOST TOOLS JSON + DATA + CONVERSATION`, joined into **one text block** (`composeSubscriptionLeadPrompt`). Steps share no block boundary, so only Claude Code's own prefix can hit. On a subscription, `-p` counts as "main conversation", so it writes with the **1h TTL (2× write)**. |
| **Lead, direct API** (`anthropic-api`). `converse.ts:632-680`, `lead.ts:414-418` | `POST /v1/messages`, a fresh request per step | n/a (stateless API) | Breakpoints sit on the last core tool, the system block and the DATA message (`messages[0]`). **No breakpoint on the growing history or tool results**, so every step re-pays the whole conversation. DATA carries `you.today` to the minute (`lead-context.ts:97-104`) and comes before the history, so history can never be cached across replies. Tools the lead finds through `find_tools` are appended to `tools[]` mid-reply. Render order is tools → system → messages, so each newly found tool invalidates the 16 KB system block and all messages. |
| **Lead, OpenRouter** | OpenAI-compatible | — | No `cache_control` at all. Anthropic models behind OpenRouter never cache. |
| **Build / plan** (`builder.ts`, `planner.ts`, `provider.ts:395-430` claudeArgv, `:700-735` codexArgv) | `claude -p <brief> --output-format stream-json --verbose --setting-sources "" --strict-mcp-config --add-dir <ws> --settings {autoMemoryEnabled:false,…}`, with `--input-format stream-json` when steering is live. Codex: `codex exec --json …` (never `--ephemeral`) | One session per attempt. **Repair resumes** (`--resume` / `exec resume`), and a parked question can **warm-resume once** (`builder.ts:1180-1200`). Planner → builder → reviewer are separate cold sessions | Inside a session, Claude Code's incremental caching works normally. Across attempts and phases everything is cold, and each worktree is a unique cwd. Writes use the **1h TTL** on a subscription. |
| **Review** (`build-review.ts`) | Fresh read-only session, with the diff inlined up to `INLINE_DIFF_BYTES = 256 KB` (about 64k tokens) | One shot | Caching barely matters. Size matters: lockfiles and generated files are inlined too. |
| **One-shot helpers**: task sizing (`task-sizing.ts`, Haiku), memory pass and contradiction check (`memory-pass.ts`, **main chat model**), subagent turns (`subagents.ts`), flow drafts (`flow-draft.ts`) | Bare `claude -p … CLAUDE_NO_TOOLS_ARGS` in a scratch dir | None | Each writes a 1h cache entry that is never read back (2× write on a subscription). |
| **Direct Chats** (`agent-thread/providers.ts:485-491`, `:585`) | `claude -p … --resume <id>` per turn. Codex `exec resume` or `app-server` | **Yes**, resumed per turn | Good. This matches the T3 Code pattern. |

### Fixed prefix sizes (measured from source with `tsx`; tokens are approximately bytes/4)

| Piece | Bytes | ≈ tokens | Sent when |
|---|---:|---:|---|
| `LEAD_CONTRACT` (v57, `lead-contract.ts`) | 16,116 | ~4.0k | Every lead step |
| Core tool schemas (42 tools in `LEAD_CORE_TOOLS`) | 27,319 | ~7–8k | Every lead step |
| Full registry (75 tools; used for the reservation worst case) | 85,361 | ~21–24k | Never sent whole |
| `propose_flow` schema alone | 25,585 | ~6.5k | Every later step once found |
| DATA (`TEXT_LIMITS.leadContextBytes`) | ≤ 8,000 | ≤ 2k | Every step; rebuilt every reply |
| History (`LEAD_HISTORY_CAP_BYTES`) | ≤ 16,384 | ≤ 4k | Every step |
| Toolroll's own `AGENTS.md` (loaded into self-builds) | 19,987 | ~5k | Every build of Toolroll |

Toolroll's lead has a fixed context of **about 11–12k tokens**, plus Claude Code's own `-p` prompt. Nothing guards its size. Section 2 describes how Infinitary fails CI past a line.

### Dynamic content that breaks caching

- **Random cwd per lead call** (`mkdtemp`). Claude Code puts the auto-memory path into the system prompt and the working-directory announcement at the start of the conversation, so "two sessions in different directories … build different prefixes and miss each other's cache" ([Claude Code: prompt caching, cache scope](https://code.claude.com/docs/en/prompt-caching)).
- **DATA in front of the history** (direct API) and **DATA before CONVERSATION in one block** (subscription). DATA holds `today` to the minute, people, needs-you, and so on.
- **The tool array grows mid-reply** through `find_tools` (direct API). Claude Code's team calls changing tools mid-session the classic cache breaker and uses deferred stubs instead ([blog](https://claude.dev/blog/lessons-from-building-claude-code-prompt-caching-is-everything/)).
- **The quick route switches models per reply** (`lead-route.ts`), and a quick step can escalate to the main model mid-reply. Caches are scoped to a model, so the escalated step re-reads everything uncached. This is a minor cost and only applies to the API and persistent-session paths.
- Build briefs carry per-run values (mailbox names, a random steer key, paths). This is harmless, because every build is a unique cold session anyway.

### Measurement that already exists

- `run.usage_json` holds the provider's raw usage: Claude `cache_read_input_tokens` / `cache_creation_input_tokens` (and `cache_creation.ephemeral_1h/5m`), Codex `cached_input_tokens`.
- `run-efficiency.ts` derives a `cacheShare` per run, for display.
- `chat_turn.cache_read_tokens` / `cache_write_tokens` are recorded per lead turn, and the turn's activity line shows "N% cached" (`lead.ts:313`).
- The evals record `cache_read` / `cache_write` per attempt (`evals.ts`).
- **Missing:** aggregation per role, provider and model; the write share and its TTL split; trends over time; and any alert when they regress.

### Already good (keep)

- Follow-up wakes are batched: a page of 20, a bounded hold for sweeps, and transitions that ask nothing of the lead are acknowledged without a model turn (`lead-follow.ts:228-247`). This is the same idea as Infinitary's "wake diet".
- Deferred lead tools through `find_tools`, with the core tools kept first so their prefix stays the same (the right instinct; see #2 for the cache-safe form).
- Results-driven routing: the `sized` preset sends small work to Haiku, routine work to Sonnet and large or risky work to Opus (`model-choices.ts:162`). Task sizing uses Haiku 5.5. A quick-answer route exists.
- Builds turn off personal auto memory (`provider.ts:447`) and isolate settings and MCP, so tool sets stay stable within a session.

---

## 2. Infinitary (github.com/infinitary-labs/infinitary-apps, MIT)

Sources: `docs/orchestrator-contract.md` "The fixed-context budget" and "What a context carries"; `docs/claude-client.md`; `docs/architecture.md` §"Context discipline"; `docs/kind-classifier.md`; `docs/decision-models.md`.

1. **Fixed-context budget enforced by tests.** The first mate's budget is derived as follows: a 65,536-token floor, minus a 12,288 reserve, minus a promised 33,476-token conversation, gives 19,772. The captain then raised it by half to **29,658**. A crewmate's budget is **26,624**. `tests/firstmate-fixed-context.test.ts` and `tests/crewmate-fixed-context.test.ts` fail a change past a hard line: 37,072 (25% over) for the first mate and 39,936 (1.5×) for a crewmate. The check on main fails at the budget itself and files a **trim task**. A trim targets 90% of the budget and works in a fixed order: move conditionally useful text to a page read on demand, then remove true repeats, then shorten. `scripts/served-sentences.ts` lists every served sentence a change removed or altered, for review.
2. **One home per rule.** A rule lives in exactly one place: the core prompt, a tool's description, or the host's refusal text. Tool schemas are stripped of things the model never acts on (`zodParameter` drops the JSON Schema dialect line, safe-integer ranges, string lengths and item counts). Descriptions are capped (`CLAUDE_TOOL_DESCRIPTION_CAP`, `claudeToolSurface.test.ts`).
3. **Persistent, resumable sessions.** The first mate is a rolling Claude Agent SDK session: `settingSources: []`, `tools: []` with the app's own server, prompt `[buildFirstmateSystemPrompt(), SYSTEM_PROMPT_DYNAMIC_BOUNDARY, instructions]`, `effort: "low"`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS=8192`, and `resume` of the same session id. It **starts a new session only when the sha of the prompt or any tool changes**, because a resumed client serves its recorded prompt.
4. **Idle let-go plus reattach under a 1h cache.** A crewmate client idle for 5 minutes exits. The next message resumes the same id, and "the provider serves the conversation from its cache (the client marks it for an hour)". The median crewmate wait over 14 days was 5.3 minutes.
5. **Context as a delta.** "A context carries the saved facts once per conversation, then only what changed" (`ContextDelivery`), and the model's view advances only when the backend reports the input as read. Project scopes are re-sent only on attach, after compaction, or after a scope change.
6. **App-owned compaction.** Auto-compaction triggers at 300k tokens (`SESSION_COMPACTION_TOKENS`). The app strips the user's `DISABLE_AUTO_COMPACT` and similar variables.
7. **Decision models ("System One").** A typed question returns one value from a closed set: no session, no tools, a 64-token output cap on Pi, a byte-stable and interpolation-free instruction "so the provider's prefix cache holds", with a versioned sha (`kc<version>-<sha12>`). Candidates are walked low-cost first, the flagship only as a last resort. Every failure becomes an abstention.
8. **Effort per turn kind.** "Thinking is medium for a captain turn, low for an `[fm-op]` drain."

## 3. T3 Code (github.com/pingdotgg/t3code)

- **Claude:** one Claude Agent SDK `query()` per thread, fed by a streaming input queue (`promptQueue = Queue.unbounded<SDKUserMessage>()`, `ClaudeAdapterV2.ts:1772`). Turns are appended to a live session rather than spawned. It uses `resume` / `sessionId` / `forkSession`, and resumes with `MCP_CONNECTION_NONBLOCKING=0` so the first resumed request doesn't drop tools.
- **Cache awareness:** each turn records `promptCacheTtlMs` (1h if `cache_creation.ephemeral_1h_input_tokens > 0`, else 5m) and `promptCacheExpiresAt`, measured from request start (`ClaudeAdapterV2.ts:283-361`). It honours `CLAUDE_CODE_PROMPT_CACHE_TTL` and the `subagentPromptCacheTtl` setting for delegated children. It computes the auto-compact threshold as `window − 33,000` (measured on Claude Code 2.1.305).
- **Codex:** one shared `codex app-server` per instance, with threads via `thread/start` / `thread/resume` / `turn/start` (`CodexAdapterV2.ts:4085, 8252, 8778`). Developer instructions travel as `additionalContext` (≤1,000 tokens each), and it re-adds them correctly after Codex compaction.
- **Token accounting:** per-turn deltas of cumulative usage, cache read and creation included (`CodexTurnTokenUsage.ts`, `ClaudeTurnTokenUsage.ts`).

## 4. Others, briefly

- **Claude Code itself** ([prompt caching](https://code.claude.com/docs/en/prompt-caching), [costs](https://code.claude.com/docs/en/costs), [blog](https://claude.dev/blog/lessons-from-building-claude-code-prompt-caching-is-everything/)):
  - **Prefix layers:** the system prompt and tools come first, then project context (CLAUDE.md, env, cwd, git snapshot) in the conversation, then turns.
  - **TTL:** on a subscription, `-p` and interactive runs are "main conversation" with a **1h TTL**. Subagents, compaction and titles get 5m. On an API key everything gets 5m. `CLAUDE_CODE_PROMPT_CACHE_TTL` / `promptCacheTtl` and `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` override this, and `FORCE_PROMPT_CACHING_5M=1` forces 5m.
  - **Invalidators:** switching model or effort (effort is safe on Opus 5.5, Sonnet 5.5, Haiku 5.5 and Fable 5.1+), fast mode, adding or removing MCP tools when tool search is off, a deny rule on a whole tool, compaction, image eviction, and upgrades.
  - **Cache-safe:** editing CLAUDE.md mid-session (it is read at session start), permission mode changes, skills, `/rewind`, subagent spawns.
  - **Flags for automation:** `--system-prompt(-file)` with a `__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__` line splits static and dynamic parts into two cached blocks. `--exclude-dynamic-system-prompt-sections` moves per-machine context out of the system prompt "so identical configurations share a cache entry across users and machines" ([Agent SDK: modifying system prompts](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts)).
  - **Monitoring:** the team "run[s] alerts on our prompt cache hit rate and declare[s] SEVs if they're too low."
- **Anthropic API** (claude-api skill, `shared/prompt-caching.md`; [docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)):
  - Up to 4 breakpoints, and each one looks back at most 20 positions.
  - Cache writes cost 1.25× (5m) or 2× (1h). Reads cost about 0.1×; **0.05× on Opus 5.5 ($0.20/MTok)**.
  - Minimum cacheable prefix is 512 tokens on Opus 5.5, Sonnet 5.5 and Haiku 5.5.
  - Top-level automatic `cache_control` moves the breakpoint with the conversation.
  - A cache entry is readable only once the first response starts streaming, so parallel fan-outs all pay full price.
  - Breakpoint placement for an agent loop: one explicit marker at the end of the static prefix, plus automatic caching for the tail.
  - Mid-conversation `role: "system"` messages carry dynamic context without editing `system`.
  - Cache diagnostics beta: `cache-diagnosis-2026-04-07`.
- **OpenAI and Codex** ([OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching); `openai/codex` `codex-rs/core/src/client.rs`):
  - Caching is automatic for prompts of 1,024 tokens or more, with discounts of up to 95%.
  - Routing uses a hash of the prefix plus `prompt_cache_key`. Codex sets the key from the session id by default (`PromptCacheKey::SessionDerived`), so **every `--ephemeral` call gets a new key**. OpenAI advises keeping related requests on one key for models before GPT-5.6; GPT-5.6 and later route automatically.
  - Entries live about 5–10 minutes in memory, up to 24h with extended retention.
- **OpenCode** (`anomalyco/opencode` `packages/ai/src/protocols/utils/cache.ts`): applies cache hints with a 4-breakpoint budget, passes a TTL per hint, and maps OpenAI's 24h retention.
- **Aider** ([caching docs](https://aider.chat/docs/usage/caching.html)): caches in a fixed order (system prompt, read-only files, repo map, editable files). `--cache-keepalive-pings N` pings every 5 minutes, N times, to keep the cache warm.
- **Conductor and Orca:** both run the vendor CLIs in worktrees, so caching is whatever the CLI does. No orchestrator-level caching is documented. Third-party write-ups say cost scales with N agents and parallel agents "cold-start independently" ([search summary](https://superset.sh/compare/orca-vs-conductor), [gist claim, unverified](https://gist-githubusercontent-com.hhj520.top/usirin/fcc883e192c1b065ffa3f1eecc9cb226)).

---

## 5. Ranked opportunities for Toolroll (impact ÷ effort)

**Assumptions behind the impact figures.** Prices are Opus 5.5 relative to base input = 1: a 1h write costs 2, a 5m write 1.25, a read 0.05. The lead model is a 4-step reply with Toolroll prefix P ≈ 11.5k tokens, DATA plus history ≈ 6k, and about 2k of new tool results per step. How subscription plan limits weight cache reads and writes is not published, so the numbers are relative. Measure them with Toolroll's own plan-window readings (`noteLimits` / `rate_limit_event`).

| # | Change | Evidence | Expected saving | Where in Toolroll | Effort |
|---|---|---|---|---|---|
| **1** | **Lead, subscription: make the prefix static and cacheable.** Pass `LEAD_CONTRACT` + protocol + core tool JSON as the **system prompt** (`--system-prompt-file`, with `__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__` before any variable part). Run from a **fixed** lead working directory instead of `mkdtemp`. Add `--exclude-dynamic-system-prompt-sections`. Send only DATA + conversation (+ found tools) as the user message. This also replaces Claude Code's own coding prompt, which is irrelevant to a tool-less JSON router. Do the same for the static instructions of `memory-pass`, `subagents`, `task-sizing` and `flow-draft`. | CC docs: the system prompt layer is cached separately, cwd and auto memory change the prefix. Infinitary's seat prompt is `[static, DYNAMIC_BOUNDARY, instructions]`. | 4-step reply: about 165k → 75k input-equivalent units, **≈ 55% less lead input**. The prefix is also shared across replies, threads and people on the machine within the 1h TTL. Probably lower latency too. | `subscription-chat.ts` `composeSubscriptionLeadPrompt` / `performSubscriptionLeadRequest`, `claude-print.ts` (`CLAUDE_NO_TOOLS_ARGS`, `inScratchDir`). Verify `--system-prompt-file` works with `--json-schema` on the pinned CLI. | S (1–2 days + eval) |
| **2** | **Lead, direct API: fix breakpoints and ordering.** (a) Add top-level automatic `cache_control` (or a marker on the last block) so steps 2–8 read the history and tool results. (b) Move DATA **after** the history, as a mid-conversation `role:"system"` message or trailing user text, so earlier turns stay a stable prefix across replies. (c) Stop growing `tools[]` mid-reply: use Anthropic's `tool_search_tool_bm25` with `defer_loading:true` stubs, or deliver found schemas as message content. (d) Pass `cache_control` through OpenRouter for Anthropic models. | API docs: tools → system → messages order, the 20-block lookback, top-level automatic caching. CC blog: "never add or remove tools mid-session", defer instead. | Steps 2–8 of a reply: history and tool results go from full price to 0.05×. In practice **≈ 40–70% less direct-lead input**, plus cross-reply history reuse. | `converse.ts` `composeLeadRequest`, `lead.ts:401-418` (`advertisedTools`, `composeDirect`) | S |
| **3** | **Measure cache-read and cache-write share per role, with alerts.** Aggregate `run.usage_json` and `chat_turn.cache_*` by phase × provider × model × day. Show read share, write share and the 1h/5m split on Spend. Alert, as Claude Code's team does with SEVs, when read share drops X points below its 7-day baseline. Add a **fixed-context budget test**: bytes of `LEAD_CONTRACT` plus core schemas, the largest build brief, and a cap on each tool description, with a hard line at +25% that fails CI and files a trim task (Infinitary). | Claude Code blog: "declare SEVs". Infinitary's fixed-context budget tests. | No direct saving. It **locks in #1, #2 and #5** and catches silent invalidators: a timestamp, a key-order change, a new tool. | `run-efficiency.ts usageOf`, the Spend dashboard, a new `lead-budget.test.ts`, `evals.ts` already stores `cache_read` / `cache_write` | S |
| **4** | **Lead: one persistent session per reply (later, per thread).** Keep a `--input-format stream-json` process open across the steps of a reply. Toolroll already does this for steerable builds (`LiveInput`). Alternatively drop `--no-session-persistence` and `--resume` the lead session per step or reply, starting a new session when the contract or tool sha changes (Infinitary). For the Codex lead, drop `--ephemeral` and resume the thread, or use one `codex app-server` as T3 Code does, so `prompt_cache_key` stays stable. | T3 Code's per-thread query queue and Codex app-server threads. Infinitary's rolling seat with sha-gated renewal. | On top of #1: **≈ 80% less lead input** in total (165k → ~29k units for the 4-step example), because steps only write their new tool results. | `subscription-chat.ts`, `lead.ts` step loop, `live-input.ts` | M |
| **5** | **Choose the TTL per role.** For one-shot helpers whose prefix never repeats (sizing, memory pass, flow draft, subagent turn, reviewer), set `CLAUDE_CODE_PROMPT_CACHE_TTL=5m`. A 1h entry that is never read costs 2× for nothing; 5m costs 1.25×. For builds and plans, A/B test 5m against 1h. Agent loops whose turns are under 5 minutes keep a 5m entry warm, and 5m is "strictly cheaper" there (API docs). Keep 1h for the persistent lead (human gaps of 5–60 minutes) and for builds parked on a question. | CC docs (TTL buckets and controls). API docs TTL table. | Writes are roughly half the input cost of a typical CC session (in the docs' sample: 940k read, 50k write). 1h → 5m on builds is **≈ 19–25% of build input cost at API rates**. On a subscription this is **unknown**, because Anthropic chose 1h for subscribers; measure it with plan-window percentages before flipping. One-shot helpers: **−37%** on their input. | `exec.ts` / `invoke.ts` launch env, `claude-print.ts` | XS (+ an eval A/B) |
| **6** | **Trim the lead's served text (Infinitary's "one home per rule").** `propose_flow` is 25.6 KB (about 6.5k tokens): move its flow, kit and trigger rules into a `get_flow_guide` read or a skill page, leaving one sentence. Strip JSON Schema boilerplate (lengths and counts the host already validates). Remove repeats between `LEAD_CONTRACT` and tool descriptions; for example, the find_tools guidance sits in both. Target core ≤ 5k tokens. | Infinitary's `zodParameter` stripping, trim order, ledger. CC: "move instructions from CLAUDE.md to skills". | About 2–3k tokens off every step, and about 5k off every step after `propose_flow` is found. Smaller cache writes too. | `lead-tools.ts`, `contracts/lead-tools.ts`, `lead-contract.ts` | S–M |
| **7** | **Effort per turn kind.** The subscription lead passes no `--effort`, so it runs at Claude Code's default for a short JSON answer. Use `low` for follow-up wakes and status reads and `medium` for operator turns, as Infinitary does. For one-shot classifiers, use `low`. On Opus 5.5 a mid-session effort change keeps the cache. | Infinitary `FIRSTMATE_CAPTAIN_THINKING_LEVEL`. CC docs on effort and the cache. | Thinking is billed as output (5× input price). Likely a **large share of lead output tokens**, though unquantified here. Check it in evals. | `subscription-chat.ts` args, `lead-follow.ts` (wake turns) | XS |
| **8** | **Small decision models for classification.** Move the memory-pass verdict and contradiction check (today on the **main chat model**), the sweep verdict and the quick-route decision to Haiku 5.5 ($0.10/$0.50 per MTok, against Opus 5.5's $4/$20: **about 40× cheaper input**). Use a byte-stable, versioned instruction (Infinitary's `kc<ver>-<sha>`) and an abstain value. | Infinitary decision models and kind classifier. | **About 95%** off those calls. The absolute volume is probably small. | `memory-pass.ts:197-223`, `subagent-backup.ts`, `lead-sweep*.ts` | S |
| **9** | **Reviewer diff hygiene.** Leave lockfiles, generated files, snapshots and minified assets out of the inlined 256 KB diff and list them by name instead. Keep the static review instructions before the diff. | Claude Code costs doc ("preprocess before Claude sees it"). | Up to tens of thousands of tokens per review on lockfile-heavy diffs, and zero otherwise. | `build-review.ts reviewBrief` | XS |
| **10** | **Session reuse across phases, and a resume-vs-cold policy.** (a) When planner and builder use the same model, start the build as `--resume <planSession> --fork-session`, so it inherits the read files and a warm cache instead of re-exploring. (b) A warm resume more than 1 hour after the last request re-reads the whole transcript uncached. Past a transcript-size threshold, a summary-seeded cold start can be cheaper. | CC docs: a fork reads the parent cache; "/compact costs the most when you resume an old session". Infinitary's idle reattach within 1h. | Uncertain. Builder exploration is often a large share of a build. Prove it with evals first. | `builder.ts` (`resumeCandidate`, build invocation), `planner.ts` | M–L |
| **11** | **Send the lead's context as a delta** (once #4 lands): DATA in full once per session, then only changed rows, following Infinitary's `ContextDelivery`. | Infinitary orchestrator contract. | Only about 2k tokens per reply, but it keeps the persistent session append-only. | `lead-context.ts`, `lead.ts` | M |
| — | **Batching wakes.** Already done (paged follow batch, sweep hold, acknowledgements that need no model). | — | Keep it; don't regress. | `lead-follow.ts` | — |
| — | **Avoiding CLAUDE.md / AGENTS.md edits mid-run.** Low value: Claude Code reads CLAUDE.md at session start, so a mid-session edit keeps the cache. Builds are unique cold sessions anyway. | CC docs, "Editing CLAUDE.md mid-session". | ~0 | — | — |

### Suggested order

Ship **#3 (measurement)** and **#5 (one env var)** first, so there is a baseline. Then **#1** and **#2**, which are small and have the largest effect on the lead. Then **#7** and **#8**, which are cheap. **#4** is the structural follow-up. Run each change through the scripted eval journeys, and compare `cache_read` / `cache_write` plus plan-window percentage per reply.

### Queries to get real hit ratios

Run these against a **copy** of your own database; I did not read the live one.

```sql
-- Lead turns by provider and model: share of input read from cache, and share written
SELECT provider, model, COUNT(*) turns,
       ROUND(1.0*SUM(cache_read_tokens)/NULLIF(SUM(tokens_in),0),3)  AS read_share,
       ROUND(1.0*SUM(cache_write_tokens)/NULLIF(SUM(tokens_in),0),3) AS write_share
FROM chat_turn WHERE cache_read_tokens IS NOT NULL GROUP BY provider, model;

-- Worker runs by phase (Claude raw usage)
SELECT phase, provider, COUNT(*) runs,
  SUM(json_extract(usage_json,'$.cache_read_input_tokens'))     AS cache_read,
  SUM(json_extract(usage_json,'$.cache_creation_input_tokens')) AS cache_write,
  SUM(json_extract(usage_json,'$.input_tokens'))                AS uncached_in
FROM run WHERE usage_json IS NOT NULL GROUP BY phase, provider;
```

Check that `run.usage_json` holds the raw usage object, or adjust the column. The run table in `store-baseline.ts` has `usage_json`, and the parsers cap raw usage at `USAGE_JSON_CAP`.

**What to expect if the analysis holds.** Subscription-lead `read_share` should be low, with `write_share` near 1. Build runs should be at about 85–95% read share.

### Caveats

- I could not measure Claude Code's own `-p` system prompt size under `--tools "" --safe-mode`, or whether `--safe-mode` already drops the auto-memory section. Confirm both with `OTEL_LOG_RAW_API_BODIES=file:<dir>` on one lead call.
- How subscription plan limits weight 1h writes against reads is not documented. Treat the TTL advice in #5 as "measure, then flip".
- The model IDs and prices come from the bundled claude-api skill (cached 2026-10-06).
