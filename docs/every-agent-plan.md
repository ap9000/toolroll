# Every agent: chat and tasks — plan v2 (2026-12-02, after Codex round 1: GO-WITH-CHANGES)

Goal (Alex): every agent Toolroll works with can be used in Direct Chat AND can build tasks, including OpenRouter.
Every one of them gets the same shared Toolroll tools and skills (parity rule from 2026-12-02).

## Words

- **Agent** (harness) = the program that runs: Claude Code, Codex, Gemini (runs on the Antigravity CLI), Pi, OpenCode,
  Cursor, Grok, Cline, Qwen, Goose, Copilot, Kiro, Amp, Droid.
- **Model source** = where the model and its bill come from: a subscription login, an API key (Anthropic, OpenAI,
  Google), or OpenRouter.
- OpenRouter is a model source, not an agent. "OpenRouter chat and tasks" means: pick an OpenRouter model, and an agent
  that can talk to OpenRouter runs it. Toolroll already does this for builders (Codex pointed at OpenRouter).

## Where we are (head 46f16c98)

| Agent | Direct Chat | Builds tasks | Lead |
|---|---|---|---|
| Claude | yes (per-turn `claude -p`) | yes | yes |
| Codex | yes (per-turn `codex exec --json`) | yes | yes |
| Gemini | yes (per-turn `agy -p`) | yes (gemini CLI + Antigravity ACP) | yes |
| Pi | yes (per-turn `pi --mode json`) — stored as `gemini` + sidecar file | **no** (refused) | no |
| OpenRouter models | **no** | yes (Codex harness) | yes (HTTP) |
| OpenCode, Cursor, Grok, Cline, Qwen, Goose, Copilot, Kiro, Amp, Droid | **no** | yes (ACP, one prompt per process) | Grok only |

Also found:
- Direct Chat turns get skills but **no** project MCP tools (builders do) — breaks the parity rule.
- Direct Chat usage never reaches the spend ledger. Fine on subscriptions; not fine once OpenRouter/API keys cost money.
- Two OpenRouter keys: lead reads `<configDir>/chat-key-openrouter-api`, builders read `~/.toolroll/keys/openrouter`.
- Four provider vocabularies (DirectChatProvider, ProviderId, ChatProviderId, flexible threads) and every client
  (browser, Swift, Rust TUI) hard-codes the Direct Chat list.
- **Bug:** `chat_turn` CHECK only allows 4 lead providers; `chat_config` self-widens, `chat_turn` doesn't, so a
  Gemini/Grok-subscription lead likely fails on its first turn.
- **Bug:** the Mac picker offers Pi for build roles; the builder refuses it.

Out of scope: making the ACP agents (OpenCode, Cursor…) a lead. Lead stays Claude/Codex/Gemini/Grok/API.

## Target

| Agent | Direct Chat | Builds tasks |
|---|---|---|
| Claude, Codex, Gemini | yes | yes |
| Pi | yes | **yes** |
| OpenCode, Cursor, Grok, Cline, Qwen, Goose, Copilot, Kiro, Amp, Droid | **yes** | yes |
| OpenRouter models | **yes** | yes |

Each: picker shows it (marked "not installed" / "sign in" when it can't run yet), same tools + skills, spend counted
when it costs money.

## Steps (one PR, one CI; each step a commit series with focused tests)

### 0. One migration, v196 (defined once, covers everything below)
Uses the preservation rebuild from v195 (`acp-providers-schema.ts:55`: keeps rows, ids, indexes, foreign keys), with
shape validation, interrupted-upgrade recovery and fresh-install coverage (`store.ts:1590,1608`).
- `chat_turn` and `chat_config`: full `ChatProviderId` list (fixes the Gemini/Grok lead bug). Test both the original
  and the already-lazily-widened `chat_config` shapes; drop the lazy rebuild in `setChatConfig`.
- `direct_chat_thread`: CHECK widened (kept, not dropped) to every chat agent id + `openrouter`.
- Builder-provider CHECKs widened for `pi`.
- Pi sidecar: import `direct-chat/providers.json` into the DB in the migration; delete the file only after the DB
  commit; a missing/damaged sidecar leaves the rows and logs a warning, never silently relabels. Legacy import path
  (`direct-host.ts:915`) also restores `pi`.

### 1. Extend the existing agent inventory; pickers read it
- `/engine/agents` already exists and is versioned (`contracts/engine-api.ts:475`, `server/engine-api.ts:785`). Add
  fields compatibly: `chat` / `build` readiness *per agent* computed from runner, check, model, billing and role — not a
  static flag. No new competing table: derive from `ACP_AGENTS` + `agent-detect.ts` records.
- Keep exact execution ids (`gemini` = gemini CLI, `antigravity` = agy ACP) even where both display as "Gemini".
- Lossless string ids on every client: `directChatProviderSchema` becomes registry-validated strings (it already
  rejects Pi today, `engine-api.ts:690`); Swift shared `.other` keeps the raw id instead of re-encoding "other"
  (`EngineAPIModels.swift:8`); Mac `AgentChatProvider` closed enum gets a raw-id case (`AgentChatStore.swift:4`); Rust
  already uses strings.
- Mac picker: delete the local Pi append (`ModelPickerPopover.swift:113`); capabilities come from the server.
- Picker work goes through the desktop + phone journey, with not-installed / sign-in / check-needed / error states.

### 2. Spend safeguards before any paid chat (moved up)
- Direct Chat turns on a paid source get the lead's admission pattern (`store.ts:7790`): durable reservation before
  spawn, pinned billing/model/prices, person + project attribution, exactly-once settlement across log replay,
  stop/fail/crash accounting, unknown-spend holds, spend cache invalidation; `spend.ts` reads Direct Chat as a source.
- Where a cap can't be enforced (Codex/OpenRouter have no incremental usage or native cap, `provider.ts:1253`), use the
  same rule builders use: refuse metered work when a per-run cap is required or the budget is held.
- ACP usage stays untrusted and unpriced (`provider.ts:1023`): an ACP agent on a paid login can chat only under the
  same rules ACP builders follow today (`invoke.ts:347,354`).
- Subscription chat stays unpriced, as now. Direct Chat honours each agent's subscription / API-key mode like builders.

### 3. Direct Chat for every ACP agent
- `toolroll internal acp-turn`: a detached per-turn process. It reuses `acp-client.ts` (protocol) **and**
  `runAcpSession`'s containment, cancel, shutdown and descendant settlement (`exec.ts:1693,1849`), and writes
  normalized JSONL to the turn log the host tails.
- Admission at every spawn, as builders do (`invoke.ts:325,834`): passed check, exact runner/binary binding,
  revocation, identity, offered model. "Check it first" is enforced, not just shown.
- Confinement: each ACP agent runs under its own provider fence (home, network, write policy) before any automatic
  permission answer. Today only Claude chat is fenced (`direct-host.ts:437`, `fence.ts:55,70`) — so this step also
  fences Codex, Gemini and Pi chat. Keep ACP's `allow_once`, malformed-request rejection, post-cancel refusal
  (`acp-client.ts:163,609`).
- History: replay vs resume chosen explicitly per agent. Start with fresh session + replay for every ACP agent; add
  `session/load` only where advertised and tested. The host must stop saving a session id for replay agents (today it
  supplies history only when no id exists, `direct-host.ts:465,794`). Replay carries the last six turns (`:67`) — the
  chat says so when it trims.
- Restart: fence, tool broker ports and skills dir are owned per turn, not by the host, so `close()` (`:240`) doesn't
  pull them from under a live detached turn.

### 4. Same tools in Direct Chat
- Direct Chat gets the builders' preparation path (`project-tools.ts:777,836`): project policy, approved tool digests,
  secret containment, scoped sign-ins, recording, revocation — then `deliverTools`. Secrets stay behind the broker; the
  chat fence opens only the broker ports (`fence.ts:75`).
- agy (Direct Chat Gemini) is not the Gemini CLI: spike how agy takes MCP servers; if it can't, Gemini chat runs through
  the Antigravity ACP path from step 3. Parity isn't claimed for an agent until a test shows its launch carries the tools.
- Pi chat (after step 6): the same extension and per-turn tools file as a Pi build. Pi chat is unfenced (it resumes the
  person's own Pi sessions), so it takes unfenced Codex chat's rule: local tools with sign-in details are withheld, web
  tools go through the broker.

### 5. OpenRouter everywhere
- One key, conflict-safe: shared read / write / forget, 0600, configured home, cache invalidation, credential
  accounting; one precedence rule (stored key, then environment) written down. If both old keys exist and differ, keep
  both, use the builder one, and show a one-line notice in Settings to pick — never overwrite silently. Unknown-spend
  holds carry over (`converse.ts:174`, `store.ts:7810`).
- Direct Chat "OpenRouter" entry reuses the builder's Codex-on-OpenRouter launch config (extracted, not copied,
  `provider.ts:1073`). Model list = OpenRouter catalog filtered to models that support tool calling; a model that fails
  says so plainly. Disclosed limit (already true for builders): Codex can expose the OpenRouter key to its own shells,
  inside the fence (`provider.ts:1085`).
- OpenCode / Pi own OpenRouter logins show as their models, not a second OpenRouter entry.

### 6. Pi builds tasks (last; gated on a spike)
- Adapter `pi --mode json -p`; a builder outcome parser on top of `parsePiJsonlLine` that defines final text, explicit
  failure, clean finish and usage aggregation across Pi's event types (`pi-rpc.ts:167,254`).
- Pi home/session permissions measured and added to provider-home policy (`agent-fence.ts:291,574`); config and
  extensions protected. Model ids validated against the task contract (`contracts/provider.ts:16`).
- Tools: one small Pi extension bridging to the existing broker. CLI-skill equivalents don't count as parity. If the
  spike can't reach parity, Pi task support stays off and I report it.
- Remove the two refusals; dispatch sign-in checks and work-index learn `pi`.

### 7. Proof
- Focused regressions: migration preservation/recovery, unknown-id round trips (all clients), replay vs resume,
  changed/revoked ACP checks, fence bypass attempts, tool credential isolation, cancel/descendant cleanup, spend
  replay/crash/concurrency.
- Scripted journey per agent × {chat, task} (`--journeys scripted`).
- Real runs on this Mac after verifying the running UI/worker/CLI build: OpenCode (chat + task, on its OpenRouter
  login), Codex-on-OpenRouter chat. Every other agent is reported as "wired, not run for real" — no blanket claim.
- Evidence under `evidence/`.

## Order
0 → 1 → 2 → 3 → 4 → 5 → 6. Spend (2) lands before anything paid can chat.

## Decisions taken from review
1. Detached per-turn ACP, fresh session + replay first; load later where tested.
2. Server-driven pickers with lossless string ids.
3. Codex is the harness for the explicit OpenRouter choice.
4. Keep and widen the CHECK.

