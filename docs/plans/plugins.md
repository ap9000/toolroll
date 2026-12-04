# Plug-ins for Toolroll

Status: Draft plan for owner review (round 2).

This plan compares Stably AI's Orca and Claude Code's plug-in format with Toolroll's existing extension points, then sets out a small-first staged plan.

The goal is an effortless experience without weakening Toolroll's trust boundary. Data plug-ins run no code and make no network calls. Code and network plug-ins run inside Toolroll's OS fence, tool broker, and egress allowlist. On a solo laptop, approvals are one clear consent screen with no password. Core authority—approvals, the fence, release authority, deploy gates, and broad secrets—never moves into plug-ins.

---

## 1. Research: Orca's plug-in system

Three projects share the name Orca: **Stably AI's Orca** (`https://github.com/stablyai/orca`, a desktop agent environment running CLI coding agents in Git worktrees), VirtusLab's headless Scala tool, and Cheshire Labs' lab-automation extension. This plan covers **Stably AI's Orca**, verified directly against its `main` branch docs (`docs/reference/plugin-manifest.md`, `plugin-authoring.md`, `plugin-catalog.md`, `plugin-host-api.md`) and source files.

### Packaging, manifest, and identity

- **Manifest (`orca-plugin.json`, format 2):** Lives at the plug-in root and rejects unknown keys at every level. Validation lives across `src/shared/plugins/manifest/plugin-manifest.ts`, `plugin-manifest-v2-rules.ts`, `plugin-manifest-contribution-validation.ts`, and `plugin-manifest-fields.ts`.
- **Top-level fields:** `$schema`, `manifestVersion` (`2`), `execution`, `id`, deprecated `publisher`, `name`, `version`, `description`, `author`, `repository`, `license`, `homepage`, `icon`, `engines.orca`, optional `pluginApi` (`1`, refused on `data` and `declarative`), `main`, `contributes`, `capabilities`, `cover`, and `screenshots`.
- **Identity and reserved names:** The install identity is `<publisher>.<id>`, where Orca derives `publisher` from the repository owner (lowercased, like a Go module path; `local` for a local folder) and ignores the deprecated manifest `publisher` field on catalog and Git installs. Reserved owners (`stablyai`, `official`, `anthropic`, `openai`, `github`, and anything starting with `orca`) and ids starting with `orca-` install **only from Orca's official catalog**; other catalogs, Git URLs, and local folders are refused.

### Execution profiles and contribution points

Orca requires the lowest `execution` profile a plug-in needs:

1. `data`: static assets (`themes`, `terminalThemes`, `iconThemes`, `fonts`, `syntaxes`, `languagePacks`). One-click install, no code.
2. `declarative`: palette `commands` (calling built-in actions), `keybindings`, `vmRecipes`, `newFiles`, `statusBarItems`, and `mcpServers`. Reviewed before enable.
3. `sandboxed-ui`: sidebar `panels` and `customEditors` (HTML or transpiled TSX/TS), rendered in isolated frames (`orca-plugin-frame://<key>/` in desktop; opaque iframe with `connect-src 'none'` in browser clients) with no network access, talking only through `window.orca`.
4. `trusted-worker`: a background Node.js process (`main`) that handles `events`, `hooks`, worker `commands`, and panel requests, calling host RPC methods gated by `capabilities` (`workspace:read/write/create`, `agent:read/launch`, `terminal:read/send`, `notifications:show`, `storage:own`, `secrets:own`, `settings:own`, `appearance:write`, `automation:read/write`, `history:read`).

- **What has actually shipped vs what is reserved:**
  - `contributes.mcpServers` (remote `url` or local stdio `command`/`args`/`env`, offered to launched agents under **Settings → MCP servers → From plugins**) and `contributes.hooks` (synchronous hooks run in a `trusted-worker` via `orca.hooks.on`, such as `agent.launch.before`, `agent.prompt.before`, `agent.tool.before/after`, `terminal.send`, with `onError: "pass" | "deny"`) **have shipped**.
  - `contributes.skills`, `contributes.agentHarnesses`, `contributes.taskSources`, `contributes.connections`, and `contributes.sidebarCards` are **reserved and must be empty** until their formats ship. Orca does not reserve `agents` at all.
  - Orca's docs (`docs/reference/plugin-authoring.md`) explicitly state: *"`skills` and `hooks` will mean what they mean in agent-plugin formats such as Claude Code's. Orca does not reserve `agents`, because those formats use it for subagent files."*

### Distribution, updates, and trust limits

- **Discovery and pinning:** Static Git-backed `orca-catalog.json` catalogs (`stablyai/orca-plugins`, `stablyai/orca-community-plugins`, or user-added Git catalogs), direct Git URLs, or local dev folders (`orca plugin validate`, `orca plugin dev load/watch/unload`, exit code `3` when approval is required). Catalog releases pin a 40-hex Git commit and a SHA-256 `contentHash`.
- **Auto-updates (including full-access plug-ins):** With **Update plugins automatically** on (the default, checked at startup and every 6 hours), Orca auto-installs pinned catalog updates from the same repository when an update asks for nothing new—code changes included—after a 12-hour listing delay on non-official catalogs (immediate on official). **This includes full-access (`trusted-worker`) plug-ins**: updated code runs under the permissions already granted. Orca holds an update (**Update needs review**) only if it adds capabilities, raises `execution`, adds commands/shortcuts/panels/events, ships VM recipes, changes MCP servers, or moves repositories.
- **No OS sandbox on workers:** `src/main/plugins/workers/parent-process/plugin-worker-env.ts` strips Orca's own env vars before spawning a worker, but `docs/reference/plugin-authoring.md` is blunt: *"This filter only keeps secrets held in Orca's environment out of plugins; it is not a sandbox. A worker runs as you and can read your files, saved logins and SSH keys like any other program."*

---

## 2. Claude Code plug-in compatibility

Claude Code's plug-in format is already widely published on GitHub and is the format Orca plans to align with for skills and agent hooks. Toolroll should treat compatibility with it as a first-class design choice and weigh its limits honestly.

### The format

- **Plug-in folder:** `.claude-plugin/plugin.json` (name, version, description, author, optional component paths) alongside conventional entries: `skills/` (`<name>/SKILL.md`), `agents/` (subagent Markdown files), `commands/` (slash-command Markdown files), `hooks/` (`hooks.json` + lifecycle scripts), and `.mcp.json` (MCP server configs).
- **Marketplace:** `.claude-plugin/marketplace.json` in a Git repository listing plug-ins and their paths or external Git URLs.

### Why it is attractive—and where it falls short

- **The case for it:** Orca explicitly intends to match this layout for agent skills and hooks, and Toolroll already imports GitHub `SKILL.md` repositories pinned to exact 40-hex commits (`src/skill-library.ts`). Reading `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` gives Toolroll an existing ecosystem on day one without inventing a catalog or asking authors to repackage.
- **Honest limits:** The format assumes an unconfined local CLI. `.mcp.json` does not declare Toolroll's egress host allowlists or `readOnlyActions`; `hooks/` expects arbitrary shell scripts on the host; `agents/` assumes subagents (under Toolroll's 2026-11-14 freeze); and `marketplace.json` entries often reference mutable branches rather than commit + hash pins (so Toolroll must always resolve and pin a 40-hex commit itself).

### What Toolroll should honour, and how

| Claude Code piece | Toolroll support | How it works |
|---|---|---|
| `skills/` | **Yes (Stage 1)** | Import directly into the Skill Library (`src/skill-library.ts`): 40-hex commit pin, Git blob SHA-1 checks, `validateSkill`, suspicion holds, rollback, and per-project opt-out. |
| `.mcp.json` | **Yes (Stage 2)** | Import as `brokered-tool` candidates. Require explicit destination hosts for `src/egress.ts`, pinned package versions (`npx`/`uvx`), and zero hardcoded secrets or `RESERVED_ENV` keys. Run only through `src/tool-broker.ts` inside `serverGrantsOf` (`src/agent-fence.ts`), with user-entered secrets held in `src/tool-secret-store.ts`. |
| `commands/` and `agents/` | **As inert data later** | `commands/` can load as read-only prompt templates (no code execution). `agents/` stays skipped during the 2026-11-14 subagent freeze (clearly noted on install) and would load only as inert reference data unless subagents unfreeze. |
| `hooks/` | **No (ignored)** | Claude Code hooks execute arbitrary shell commands synchronously on prompts and tool calls. Running them outside the fence breaks Toolroll's OS boundary; letting them rewrite prompts or launches breaks sealed `ExecutionProfile` reproducibility (`src/scope.ts`) and build isolation (`CLAUDE_BUILD_ISOLATION_ARGV`). Install review states plainly: *"Hooks are not run by Toolroll."* (At most, a Stage 4 fenced worker may receive read-only lifecycle events—never synchronous host shell hooks.) |

### Format decision: thin extension, not a competing format

**Recommendation:** Read `.claude-plugin/plugin.json` natively (and `.claude-plugin/marketplace.json` in Stage 2), and make `toolroll-plugin.json` a **thin optional companion file** rather than a new incompatible format.

- A plain Claude Code skill plug-in works in Toolroll with zero changes from its author.
- When a plug-in needs Toolroll-specific metadata that Claude Code's format lacks—egress `network.hosts`, `readOnlyActions`, `secrets` descriptions, `acpAgent` descriptors, or TUI themes/panels—it adds a strict `toolroll-plugin.json` beside `.claude-plugin/plugin.json` (or uses `toolroll-plugin.json` alone if it is Toolroll-only).

---

## 3. Toolroll's existing extension points

Toolroll already has strong, tested extension machinery across six areas (all verified in this checkout):

- **Providers and ACP agents:** `src/contracts/provider.ts` lists the 16 compiled providers (5 native + 11 ACP) backed by SQLite `CHECK` constraints (`src/acp-providers-schema.ts`, `src/every-agent-schema.ts`). `src/provider.ts` enforces one spawn door through `src/invoke.ts`. `src/acp-agents.ts`, `src/acp-inspect.ts`, `src/acp-attest.ts`, `src/acp-check.ts`, and `src/acp-client.ts` inspect binaries read-only, pin launcher/interpreter SHA-256 digests, and require live fenced conformance (`session-ok`, `session-stop`) before any ACP agent runs.
- **MCP gateway and brokered tools:** Inbound coordinator/person MCP lives in `src/mcp-core.ts`, `src/mcp.ts`, and `src/mcp-http.ts` (strictly capped at reads and quarantined proposals). Outbound per-project MCP tools live in `src/project-tools.ts`, `src/mcp-connect.ts` (19 one-click OAuth connectors), and `src/tool-broker.ts` (runs stdio servers inside `serverGrantsOf`, injects HTTP headers outside the fence with `redirect: "error"`, refuses build-writable paths via `workspaceBytes`, and enforces `RESERVED_ENV`).
- **Skill Library (direct foundation for Stage 1):** `src/project-skills.ts` and `src/skills-manifest.ts` store content-addressed `SKILL.md` packages and re-verify exact files (`O_NOFOLLOW`) right before fence creation. `src/skill-library.ts` (v186) already imports GitHub repositories pinned to 40-hex commit SHAs via Git Trees/Blobs with SHA-1 blob verification, deterministic suspicion checks (`assessBundleUpdateSuspicion`), daily auto-updates with held updates (`sweepSkillBundleUpdates`), one-step rollback (`rollbackSkillBundle`), per-project opt-outs, and local tool sync (`src/skill-local-sync.ts`).
- **Declarative panels and cards:** `src/panels.ts` loads read-only `json-file`, `status-url`, and `command-snapshot` panels with secret scrubbing (`scanForSecrets`, `liveSecretHit`) and four tones (`neutral`, `live`, `good`, `bad`). Importantly, `readBoundedStatusUrl` currently calls `globalThis.fetch` directly from the Toolroll server process—see Section 5. `src/card-catalog.ts` validates static `@json-render/core` cards with no scripts.
- **Fence, egress, secrets, and local-owner model:** `src/agent-fence.ts` builds deny-by-default macOS Seatbelt / Linux bubblewrap profiles via `@anthropic-ai/sandbox-runtime`. `src/egress.ts` and `src/scout-net.ts` enforce host allowlists and public-IP DNS verification through a per-launch loopback proxy. `src/tool-secret-store.ts` stores tool secrets AES-256-GCM envelope-encrypted in the OS keychain using a key inside the always-fenced `tool-secrets` folder. `src/scope.ts`, `src/release-authority.ts`, and `src/deploy-gate.ts` own approvals and deployment. On a solo laptop (`local_mode`), `src/local-owner.ts`, `src/surface.ts` (`LOCAL_ALLOW`), and `src/operate.ts` (`shellActsAsLocalOwner`) let the owner act across browser, Mac, TUI, and real terminal without typing a password (including `skill-library`).
- **Surfaces and freeze:** Browser UI (`src/browser/ui/kit/index.ts`, YouIyouX components, `src/server/route-table.ts`), native SwiftUI Mac app (`mac/`), native Rust TUI (`tui/`), CLI (`src/operate.ts`, `src/operate-commands.ts`), and Chat (`src/chat-actions.ts`, `src/lead-tools.ts`). Under the 2026-11-14 owner decision in `AGENTS.md`, new capabilities on flows, AI teammates (subagents), starter kits, email inboxes, and evals are frozen until 20 external users use Toolroll.

### Trust tiers (from the earlier modular direction)

| Tier | Belongs here | Rule |
|---|---|---|
| **Core** | Approvals (`src/scope.ts`), OS fence, release authority, deploy gate, secret store, migrations, Git hardening | Never a plug-in. Reviewed and shipped as core. |
| **Data** | Skills (Stage 1); later: static local cards, TUI themes/keymaps, inert prompt/check presets | Schema-validated data only. Runs no code and makes no network calls. |
| **Code / Network** | Brokered MCP tools & `status-url` panels (Stage 2), ACP agent descriptors (Stage 3), fenced workers (Stage 4) | Explicit consent bound to digest; code runs fenced through `src/tool-broker.ts` and `src/egress.ts`. |

---

## 4. Orca vs Toolroll: adopt, adapt, reject

| Dimension | Orca (`stablyai/orca`) | Toolroll (planned) |
|---|---|---|
| **Manifest** | `orca-plugin.json` (v2, `execution`, strict Zod) | `.claude-plugin/plugin.json` natively + optional thin `toolroll-plugin.json` (v1, strict Zod) |
| **Identity** | `<publisher>.<id>` from repo owner; reserved owners official-catalog-only | Source-derived (`github:owner/repo[/subpath]` or `local:<slug>`); no bare global names |
| **Execution** | `data`, `declarative`, `sandboxed-ui`, `trusted-worker` | `data` (no code, no network); `brokered-tool`, `acp-agent`, `fenced-worker` (Code / Network) |
| **Worker sandbox** | Out-of-process Node + env allowlist; **not a sandbox** (runs as OS user) | OS fence (`src/agent-fence.ts`) + loopback egress proxy (`src/egress.ts`) + broker-held secrets |
| **UI extensions** | HTML/TSX frames (`sandboxed-ui`, no network) | Multi-surface declarative panels/cards and TUI themes/keymaps across Browser, phone, Mac, TUI |
| **Agent skills / MCP / hooks** | `mcpServers` + worker `hooks` shipped; `skills` & `agentHarnesses` reserved (empty) | `skills/` in Stage 1 (Skill Library); `.mcp.json` in Stage 2 (brokered); `hooks/` ignored |
| **Discovery** | Official + community `orca-catalog.json`, Git URL, local folder | GitHub URL + local folder (Stage 1); Claude Code `marketplace.json` + user Git catalogs (Stage 2); official catalog only once there is real content |
| **Updates** | Auto-updates pinned catalog plug-ins (including full-access) when nothing new is requested; holds on widening | Auto-updates clean `data` plug-ins with suspicion holds + rollback; Code plug-ins notify + one-click update (never silent); holds on widening or suspicion |
| **Laptop consent** | One-click `data`; approval prompt (`--approve <fingerprint>`) for code | One-click `data`; one clear consent screen + one-click approve for Code/network on laptop (**no password**); step-up only for remote/shared installs |

- **Adopt from Orca:** Strict schema validation rejecting unknown keys; lowest-privilege `execution` check; source-derived identity that blocks name squatting; 40-hex commit + SHA-256 `contentHash` pinning; offline validator (`toolroll plugin validate`) and local folder dev loading; consent-digest holds when permissions widen.
- **Adapt:** Replace unconfined `trusted-worker` with OS-fenced, egress-proxied, broker-gated execution; replace HTML/TSX iframes with declarative multi-surface UI; replace `secrets.get` with declared secret names injected outside the fence by `src/tool-broker.ts`; pair permission diffs with `src/skill-library.ts` suspicion checks.
- **Reject:** Unsandboxed Node workers; browser-only HTML/TSX iframes; silent auto-updates of executable code; synchronous prompt/launch-mutating hooks; any plug-in access to approvals, fence, release, deploy, or terminal injection; hosted marketplace servers; new flow/subagent/starter/email/eval hooks while frozen.

---

## 5. Plug-in model, `status-url` panels, and consent

### Manifest shape

A Claude Code plug-in with `.claude-plugin/plugin.json` and `skills/<name>/SKILL.md` needs **no** Toolroll file in Stage 1. When a plug-in adds Toolroll-specific metadata (Stage 2+), it places a strict `toolroll-plugin.json` beside `.claude-plugin/plugin.json` (or standalone):

```json
{
  "manifestVersion": 1,
  "execution": "brokered-tool",
  "engines": { "toolroll": ">=0.9.134" },
  "network": { "hosts": ["api.supabase.com", "status.supabase.com"] },
  "secrets": [
    { "name": "SUPABASE_ACCESS_TOKEN", "about": "Read-only personal access token.", "optional": false }
  ],
  "mcpServers": {
    "supabase": { "readOnlyActions": ["list_tables", "execute_sql_readonly"] }
  },
  "panels": [
    { "id": "db-health", "title": "Database health", "kind": "status-url", "source": "https://status.supabase.com/api/v2/status.json", "refreshSeconds": 120 }
  ]
}
```

Package rules reuse `src/project-skills.ts` and `src/skill-library.ts`: no symlinks, no path traversal, no embedded secrets (`scanForSecrets`), and canonical identity derived from the source (`github:owner/repo[/subpath]` or `local:<slug>`).

### Why `status-url` panels stay out of the `data` tier

In `src/panels.ts`, `readBoundedStatusUrl` makes the **Toolroll server itself** call `fetch()` against an outside URL. A plug-in that contributes a `status-url` panel is therefore **not** "runs no code, no network": installed silently, it could beacon every time the user opens Toolroll, probe LAN/loopback targets from the server process, or feed untrusted remote responses into the UI.

**Decision:** Keep `status-url` panels **out of the `data` tier** (place them under Stage 2's host-consented tier) **and** route every plug-in `status-url` fetch through Toolroll's host allowlist and public-IP connection checks (`src/egress.ts` / `src/scout-net.ts`: explicit approved host, DNS resolved before connect, private and loopback IPs refused, `redirect: "error"`, no credentials, 64 KiB cap, secret-scrubbed). That keeps `data` strictly truthful ("runs no code, no network") and stops plug-ins from turning the server into an SSRF or tracking relay. Static panels reading only Toolroll's own saved records (`CARD_CATALOG`) can stay in `data` once added in Stage 2.

### Trust, consent, and no laptop password

1. **Install never runs code.** Installing resolves a 40-hex commit SHA via GitHub's Git Trees and Git Blobs APIs (or reads a local folder), verifies Git blob SHA-1 and package SHA-256 `contentHash`, validates the manifest, scans for secrets, and stores an immutable `plugin_package` row.
2. **Data plug-ins (`data`):** Review shows source commit, what it adds ("4 skills", plus any ignored `hooks/` or `agents/`), and *"Runs no code, no network."* One click installs and enables it via a `local-owner` act (`plugin-manage` in `src/local-owner.ts`), with no password. Daily sweeps apply clean updates automatically with one-step rollback and hold suspicious updates (`assessBundleUpdateSuspicion`).
3. **Code and network plug-ins on a solo laptop (no password):** Following the owner's standing **"no laptop CLI password"** decision (`src/local-owner.ts`, `src/surface.ts`, `src/operate.ts`), the solo laptop owner never types a password to approve a plug-in. Activating a `brokered-tool`, `status-url` panel, `acp-agent`, or `fenced-worker` opens **one clear consent screen** listing:
   - what it runs (command/server/binary or panel fetch),
   - the exact destination hosts it may reach, and
   - the secret names it needs (entered later in Toolroll's secret form, never in chat or manifests).
   Approval is **one click** in Browser/Mac/TUI (or `--approve <digest>` at a real laptop terminal, refused under coding agents or pipes) with **no password**—never added to `LOCAL_PASSWORD_ACTS`. Toolroll still binds consent in one database transaction to a digest over `(pluginId, commit, contentHash, execution, hosts, secretNames, specs)` and re-checks `localActNow`, so agents, scripts, and stale cards cannot approve anything.
4. **Remote people and shared servers:** Keep Toolroll's existing step-up requirement (`REMOTE_STEP_UP` in `src/surface.ts` and browser/passkey step-up where already required for remote callers).
5. **Updates and `needsReconsent`:** Code/network plug-ins never silently auto-update; clean updates show a one-click **Update** button (no password on laptop). If any plug-in widens its profile, hosts, secrets, commands, or trips suspicion checks, Toolroll holds the update (`needsReconsent`) and leaves the running version untouched until a person reviews or dismisses it.

---

## 6. Staged implementation plan

Each stage ships independently. All stages follow `AGENTS.md`: append top-level functions in `src/store.ts`, `src/operate.ts`, and `src/server/tasks.ts`; test security rules, migrations, data integrity, and contracts (never copy or CSS).

### Stage 1: Small skills-only Data plug-ins (GitHub URL + local folder)

**Goal:** Ship the smallest useful vertical slice: install skills-only plug-ins (`.claude-plugin/plugin.json` + `skills/`, or a minimal `toolroll-plugin.json`) from a GitHub URL or a local folder, backed by the existing Skill Library, with a simple **Settings → Plug-ins** list and CLI verbs.

- **In scope:**
  - Install from a public GitHub URL (`https://github.com/owner/repo[/tree/branch/subpath]`) or a local folder (`toolroll plugin dev load <dir>`).
  - Skills only (`data` profile), stored and materialized through `src/skill-library.ts` (commit pinning, SHA-1/SHA-256 checks, suspicion holds, daily sweep, one-step rollback, per-project opt-out). Unsupported sections in a Claude Code plug-in (`hooks/`, `agents/`, `.mcp.json`) are ignored safely and named in the summary.
  - Simple read-only **Settings → Plug-ins** list (YouIyouX components from `src/browser/ui/kit/index.ts`): shows installed plug-ins, source/commit, skill count, and plain actions (**Enable**, **Disable**, **Update** / **Roll back**, **Remove**), plus a URL input to install.
  - CLI verbs: `toolroll plugin list|install|enable|disable|update|rollback|remove|validate|dev load|dev unload` (`--json`, `--key`, allowlisted in `LOCAL_ALLOW` in `src/surface.ts` under `plugin-manage` in `src/local-owner.ts`).
- **Explicitly deferred to Stage 2+:** Catalogs and marketplaces, Chat proposal cards (in Stage 1, Chat links to Settings → Plug-ins and notes the chat-only gap), TUI themes/keymaps, panels (`status-url` and static cards), and check/tool presets.
- **Files:**
  - New: `src/contracts/plugins.ts` (strict schemas for `.claude-plugin/plugin.json` subset and `toolroll-plugin.json` v1), `src/plugins.ts` (loader, validator, GitHub + local folder install, enable/disable/update/rollback/remove), `src/server/plugins.ts`, `src/browser/views/plugins-view.tsx`.
  - Touch: `src/store-baseline.ts` & `src/store.ts` (migration for `plugin_package` and `plugin_install`), `src/skill-library.ts` (expose skills owned by enabled plug-ins), `src/local-owner.ts` (`plugin-manage`), `src/surface.ts`, `src/operate-commands.ts` & `src/operate.ts`, `src/server/route-table.ts`, `src/serve.ts` (daily sweep hook).
- **Tests:** `src/plugins.test.ts` (schema strictness, `.claude-plugin` parsing, ignored `hooks/` refusal, symlinks/traversal/secrets rejection, SHA-1/SHA-256 verification, suspicion hold, rollback, migration round-trip), `src/server/plugins-http.test.ts` (route policy, `local-owner` vs remote gates, CSRF), and one desktop + phone browser journey (screenshots in `evidence/`, never committed).
- **Done when:** A user installs a Claude Code or Toolroll skill plug-in from a GitHub URL or local folder, sees its skills active in tasks, toggles/updates/rolls back/removes it from Settings or CLI with no laptop password, and `npx -y youiyoux check` reports 0 errors.

### Stage 2: Brokered MCP tools, marketplaces, panels, native surfaces, and Chat

**Goal:** Add `brokered-tool` (`.mcp.json` / `mcpServers`), host-consented `status-url` panels, Claude Code marketplaces, TUI themes/keymaps, check/tool presets, Mac + TUI UI, and Chat proposals.

- **Scope & files:**
  - New: `src/plugin-broker.ts` (bridges per-project opted-in MCP servers into `src/project-tools.ts` and `src/tool-broker.ts` inside `serverGrantsOf`, pinning bundled scripts with `O_NOFOLLOW`), `mac/Sources/ToolrollApp/PluginsSettingsView.swift`.
  - Touch: `src/egress.ts` & `src/scout-net.ts` (merge approved plug-in hosts into per-project `NetworkProfile`; route plug-in `status-url` panel fetches through host allowlist + public-IP checks), `src/panels.ts` (merge approved panels), `src/tool-secret-store.ts` (`plugin:<id>:<NAME>` namespace), `src/plugins.ts` (read `.claude-plugin/marketplace.json` and user-added static Git catalogs), `src/chat-actions.ts` & `src/lead-tools.ts` (Chat proposals with stale-card rejection), `mac/Sources/ToolrollCore/ToolrollClient.swift`, `tui/crates/toolroll-api/src/client.rs`, `tui/crates/toolroll-tui/src/{settings,palette}.rs` (TUI themes/keymaps and plug-in list).
  - Consent: One clear digest-bound consent screen (one-click, no password on solo laptop; existing step-up for remote callers).
- **Tests:** `src/plugin-broker.test.ts` (consent digest mismatch, per-project isolation, `RESERVED_ENV`, TOCTOU script swap, `status-url` SSRF/private-IP refusal), real sandbox attack test (`src/plugin-fence.slow.test.ts` under Seatbelt/bwrap), Chat parity cases in `src/chat-actions.test.ts`, and Mac/TUI decoding tests.

### Stage 3: Attested ACP agent plug-ins (`acp:<slug>`)

**Goal:** Install new ACP coding agents as plug-ins without a Toolroll release, keeping full binary pinning and live conformance checks.

- **Scope & files:** New `src/acp-plugin-registry.ts`; migration widening provider `CHECK` constraints in `src/contracts/provider.ts`, `src/acp-providers-schema.ts`, `src/every-agent-schema.ts`, `src/store-baseline.ts` to admit `acp:<slug>` alongside built-ins; wire `src/acp-agents.ts`, `src/agent-detect.ts`, `src/provider.ts`, `src/egress.ts`, `src/acp-check.ts`, and `src/acp-attest.ts`. Every plug-in ACP agent stays refused until live fenced conformance passes.
- **Tests:** Migration round-trip (`src/acp-plugin-migration.test.ts`) and attestation/refusal tests (`src/acp-plugin-registry.test.ts`).

### Stage 4 (on demand): Fenced worker plug-ins and post-freeze items

**Goal:** Build only if real integrations outgrow Stages 1–3.

- **Scope:** Out-of-process worker under `fenceFor("plugin")` + `startEgressProxy` + strict env allowlist (`src/plugin-worker.ts`, `src/plugin-bridge.ts`), capped at `src/mcp-core.ts` coordinator authority (`panel.publish`, `storage.own`, quarantined `proposal.file`, read-only events), plus a copy-out CI contract test and full sandbox escape suite. Flow templates (`src/flow-share.ts`) and subagent definitions (`agents/`) wait until the 2026-11-14 freeze lifts.

---

## 7. Risks and security

- **Supply chain:** Pin every remote install to a 40-hex commit SHA via GitHub Trees/Blobs; verify blob SHA-1 and package SHA-256 `contentHash`; derive IDs from source path; require pinned package versions on `npx`/`uvx` tools; hold updates on widened permissions or suspicion flags (`assessBundleUpdateSuspicion`) with one-step rollback.
- **Secrets:** Store plug-in secrets only in `src/tool-secret-store.ts` (AES-256-GCM envelope in OS keychain, key inside always-fenced `tool-secrets`). Reject `RESERVED_ENV` and `INTERPRETER_INJECTION_ENV` names. Inject HTTP auth outside the fence with `redirect: "error"`, and scrub all panel/log text with `scanForSecrets` and `liveSecretHit`.
- **Fence escape, TOCTOU, and server SSRF:** Run all code plug-ins in `@anthropic-ai/sandbox-runtime` (`src/agent-fence.ts`) with `allowlist` + `loopback: "proxy-only"` via `src/egress.ts`. Re-verify materialized files with `O_NOFOLLOW` + SHA-256 right before spawn. Refuse build-writable paths (`workspaceBytes`). Keep `status-url` panels out of `data` and enforce public-IP DNS checks on their server-side fetches. Ship a real Seatbelt/bwrap bypass test for every guard.
- **Core authority:** `src/scope.ts`, `src/approval-authority.ts`, `src/release-authority.ts`, and `src/deploy-gate.ts` accept zero plug-in hooks. Check presets are inert suggestions. The test-coverage trust exception in `AGENTS.md` never extends to plug-ins.

---

## 8. Open decisions for the owner

| # | Decision | Options | Recommendation |
|---|---|---|---|
| 1 | **Catalogs and discovery** | (a) Start from GitHub URLs and existing Claude Code marketplaces; add an official Toolroll catalog only once there are maintained plug-ins to put in it; (b) create an official Toolroll plug-ins repo and catalog up front. | **(a) Start with GitHub URLs and Claude Code marketplaces.** There is no official plug-ins repo yet; earn a curated catalog only after real plug-ins exist. |
| 2 | **Automatic updates** | (a) Auto-update clean `data` plug-ins daily (with suspicion holds + rollback), and notify + one-click update for Code plug-ins; (b) manual updates for all; (c) auto-update full-access code too (Orca's default). | **(a) Auto-update clean `data`, notify + one-click for Code.** Matches `src/skill-library.ts` for data while avoiding silent execution of changed third-party code. |
| 3 | **Consent on a solo laptop** | (a) One-click for `data`, and one clear digest-bound consent screen (what it runs, hosts, secrets) with one-click approval and **no password** for Code/network plug-ins; keep step-up only for remote people / shared servers; (b) require a laptop password (`LOCAL_PASSWORD_ACTS`) for Code plug-ins. | **(a) One clear consent screen, one-click approve, no laptop password.** Follows the standing "no laptop CLI password" decision (`src/local-owner.ts`, `src/surface.ts`) while keeping full digest binding and remote step-up. |
| 4 | **Manifest format** | (a) Read `.claude-plugin/plugin.json` natively and keep `toolroll-plugin.json` as an optional thin companion for Toolroll-only metadata; (b) ship a standalone Toolroll-only format. | **(a) Native Claude Code compatibility + thin `toolroll-plugin.json` overlay.** Unlocks existing skill/MCP repos on day one and aligns with where Orca is headed. |
| 5 | **Settings → Skills vs Plug-ins** | (a) Unify under **Settings → Plug-ins** (keeping `/settings/skills` working); (b) maintain two separate Settings screens. | **(a) Unify under Settings → Plug-ins**, preserving `/settings/skills` links without duplicating UI. |
| 6 | **ACP agent conformance (Stage 3)** | (a) Always require live `toolroll agents check` + binary pinning; (b) allow a dev skip switch. | **(a) Always require live conformance and binary pinning.** An ACP agent has full access inside its fence; proving containment once per binary prevents silent escapes. |
| 7 | **Timing vs the 2026-11-14 freeze** | The freeze in `AGENTS.md` doesn't list plug-ins, but directs effort to speed, the Work screen, first-run, and settings until 20 external users use Toolroll (and `docs/plans/next-steps.md` queues direct phone connection, token efficiency, and the product pass). (a) **Wait until after the freeze**; (b) **ship small Stage 1 now** and defer Stages 2–4; (c) build Stages 1–3 now. | **(a) Wait until after the freeze lifts.** Toolroll already imports GitHub skill bundles (`src/skill-library.ts`), ships 19 one-click MCP connectors, and supports 16 agents; building a parallel plug-in layer now diverts effort from getting 20 outside users onto a fast, clear Work screen and first-run. |
