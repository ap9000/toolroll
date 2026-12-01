# Judgment rules: hard-coded thresholds and heuristics (M6 inventory)

Each hard-coded rule in the core modules is sorted into one of two classes:

- **KEEP** — a typed fact the host holds, consent, a physical or protocol limit, an outside fact, security, or self-healing.
- **CANDIDATE** — a made-up threshold or heuristic that an agent could decide from facts it already has.

A candidate is removed only when the agent already gets the facts it needs; its intent then moves into the agent's prompt or tool text. When in doubt, it stays. Line numbers are as of branch `loc-m6-core`. On 2026-11-30 Alex ruled on the candidates first kept here: a limit stays only if the reference harness (Infinitary) has the same requirement.

Columns: file:line — what it decides — class — kept / removed.

## Removed

- `src/flow-insights.ts:170` (was) — a sort zone's "Consider asking for N%" / "You could let it act alone from N%" suggestion: raise sureAt when a band at or above it with at least 5 cards is under 80% right (capped at 95); lower it when a band within 15 points below it with at least 5 cards is at least 90% right — CANDIDATE — **removed**.
  - Before: the flow insights page printed one suggestion line under a sort zone, chosen by those fixed cut-offs.
  - After: the page shows the same per-band counts ("Right when 80–90% sure: 9 of 12") without the canned line.
  - Where the intent went: the lead's `get_flow_insights` result rule (`src/lead-tools.ts`). It tells the lead to read the bands and suggest a higher or lower sureAt, to say how many cards back the call, and not to suggest one from a handful. The lead already receives `sureAt` and every band's `right`/`of`.

- `src/claim.ts:533` (was), `src/dispatch.ts:518` (was) — the attention budget: with 5 or more open decisions (`DEFAULT_MAX_OPEN_DECISIONS`, or `--max-open-decisions`), planners, and tasks that had parked before, couldn't claim — CANDIDATE — **removed by Alex's ruling against the reference harness** (Infinitary has no cap on cards; "we can have as many decisions as we need to push the work forward").
  - Before: the claim was refused with `attention-budget`, and the task page said "Decision queue is full".
  - After: open decisions and park rate never block a claim. Decisions themselves are unchanged. The flag is still accepted, so installed services keep parsing, but it does nothing and daemon install no longer forwards it.

- `src/planner-source.ts:61` (was) — more than 5 earlier answers refused planning ("file a follow-up task with the consolidated decisions"), and the dispatch diagnosis said so — CANDIDATE — **removed by Alex's ruling against the reference harness** (Infinitary has no such limit).
  - Before: a task with 6+ answered decisions could not be planned. A recorded source with more than 5 answers failed to decode.
  - After: every answered decision of the current planning generation is quoted to the planner, newest first. The source format and its digest are unchanged; only the length check is gone, so every stored source still decodes. The byte cap on the whole source still applies.
  - Where the intent went: the planner brief (`src/planner.ts`) now says to consolidate many answers: the newest answer to a question stands, carry each settled decision once, and never re-ask.

- `src/builder.ts:425` (was) — `DEFAULT_MAX_TURNS = 40` on builds without a sealed profile — CANDIDATE — **removed by Alex's ruling against the reference harness** (Infinitary has no turn-count cap; it bounds runaways by time).
  - Before: such a build ran Claude with `--max-turns 40`, and live input closed after 40 turns.
  - After: no `--max-turns` and no live-input turn total unless a sealed profile (consent) or a person's `--turns` sets one. The default 30-minute clock still bounds the build.

- `src/builder.ts:4325` (was) — the commit subject was the goal's first sentence, cut at 68 characters on a word boundary after character 20, with "…" — CANDIDATE — **removed by Alex's ruling against the reference harness** (Infinitary keeps commit naming as runbook guidance, not a host rule).
  - Before: a long first sentence became a 68-character subject ending in "…".
  - After: the machine still writes the commit from the agreed goal (never from the agent's prose), and the subject is the first sentence, uncut.
  - Where the intent went: the places the goal is shaped. The lead's `propose_task` description asks for a goal that opens with a short imperative sentence of about 50–72 characters, the commit subject; the planner's prompt says the same about the goal it writes.

## Kept by Alex's ruling (matches the reference harness)

- `src/invoke.ts:301` and `src/builder.ts:425` — the default 30-minute clock when no sealed timeout exists — **KEEP, by Alex's ruling against the reference harness**. Infinitary has the equivalent: a 20-minute whole-turn backstop plus a 300 s per-request bound. With no default turn cap, this clock is what bounds unattended spend.

## Kept — KEEP

### builder.ts

- `:199` — exit 127 / 9009 means "program not found" and earns one setup-and-retry — KEEP (protocol / self-healing).
- `:207` — shell builtins are never looked up on PATH — KEEP (protocol).
- `:432-434` — repair bounds: 2 sessions, 4 turns, 5 minutes. They now come from structured-output.ts instead of being restated — KEEP (self-healing).
- `:441` — the pulse is the runner heartbeat (15 s) — KEEP (lease).
- `:444` — protected branch names are never committed to — KEEP (security).
- `:464` — the setup environment allowlist, and the env denylists — KEEP (security).
- `:486`, `:490` — git failure words capped at 400 characters, redacted diagnostics at 200 — KEEP (display bound plus redaction).
- `:1016` — a rubric that names screenshot evidence requires committed screenshots — KEEP (consent: the signed rubric).
- `:2041` — the harness's `error_max_turns` / `error_max_budget_usd` subtypes count as a ceiling, not as the agent's own error — KEEP (protocol enum).
- `:2236` — 16 KiB cap on the observation mailbox — KEEP (size bound).
- `:2661` — 24 KiB head and tail per check-log stream — KEEP (storage and display bound).
- `:2892` — one retry of the project check after a missing program — KEEP (self-healing; auto-approval refuses retries).
- `:3795` — 16 KiB of the malformed payload is quoted into a fresh repair prompt — KEEP (size bound).
- `:4048`, `:4065`, `:4174` — prompt text: rerun a failing test once, offer 2–6 options, at most one plan revision. This is already prompt text, enforced by the decision and revision contracts — KEEP.
- `:4407` and the SHA regex beside it — the import ref and shipped commit shapes — KEEP (security).

### claim.ts

- `:150` — an external mirror's last full sync must be under 15 minutes old to admit work — KEEP (safety rail).
- `:175` — 15-minute lease TTL — KEEP (lease).
- `:289`, `:411` — sweep parallelism and runner capacity come from stored config — KEEP (fact).
- `:882` — a planner repair chain is at most `STRUCTURED_REPAIR_ATTEMPTS` (2) edges deep. Previously a literal 2 — KEEP (self-healing).
- `:947` and the other `oneLine(…, N)` calls — the length of notification and hold text — KEEP (display bound).
- `:1056-1057`, `:1361-1364` — 3 strikes then stall; backoff of 1 m then 2 m. The unreachable 4/8/16 m entries are dropped — KEEP (self-healing).
- `:1208` — auth-expired: no strike, the provider is paused — KEEP (outside fact from the gateway).
- `:1223` — a commit failure goes straight to an incident and a hold — KEEP (security / fact).
- `:1259` — the agent's own error stops at once and is never auto-retried (owner's rule, 2026-11-16) — KEEP (owner policy).
- `:1430`, `:1471` — the planner amendment is capped at 1,000 characters; the plan-contract evidence cap — KEEP (storage bound).

### scope.ts

- `:80`, `scryptSync` parameters, the dummy hash — token entropy and password hashing — KEEP (security).
- `:1085` — a password must be at least 8 characters — KEEP (security).
- `:130`, `:139`, `:148` — provider ceilings (turns and clocks) sealed into a profile at approval — KEEP (consent: sealed terms).
- `:372`, `:532`, `:455` — a chain is at most 4 providers; fence policy version 2; the setTimeout maximum — KEEP (protocol / physical).
- `:684` — an acceptance line's id prefix is at most 40 characters — KEEP (parse rule for the editor).
- `:1242`, `:1244`, `:1288` — freshness windows of 15 m and 5 m, and 60 s of tolerated clock skew — KEEP (security / step-up).
- `:1877`, `:1881` — release words ("for 3 days", "at most twice") shown at approval — KEEP (consent).
- `:2283` — local-mode approve / retry / plan eligibility — KEEP (consent).

### exec.ts

- `:583` and the codes around it — synthetic exit codes 124–127, and signal exits 137 and 143 — KEEP (protocol).
- `:364` — 5 s to prove a container empty — KEEP (custody / self-healing).
- `:609`, `:610` — 15 s default timeout and 8 MiB max buffer for plain `run()` — KEEP (physical).
- `:680` — retry an OS-refused spawn (EAGAIN/EMFILE/ENFILE) with a 50 ms–800 ms backoff — KEEP (physical).
- `:792` — a 2 s SIGTERM grace period — KEEP (physical).
- `:966`, `:983`, `:1194` — JSONL line, event and result-tail caps — KEEP (memory bound).
- `:1658`, `:1660`, `:1662` — ACP shutdown, handshake and pipe timers — KEEP (protocol).
- `:1702` — the agent's process names, guessed from absolute argv paths for the descendant scan — KEEP (custody / stop).

### invoke.ts

- `:67` — the auth-failure text is classified only for a quiet exit within 30 s that consumed no prompt and produced no output tokens — KEEP (security: agent output can't spoof sign-in).
- `:749` — a 15 s git probe inside the fence — KEEP (physical / fence).
- `:1367` — JSON lines are dropped before classifying sign-in text — KEEP (security).
- `:1397` — the keychain token shape — KEEP (security).
- `:592` — the "nothing was started" sentinel is the launcher's own — KEEP (protocol).
- `:985` — failure tails of 1–2 KB are kept for a person, and nothing routes on them — KEEP (display).

### planner.ts and planner-source.ts

- `planner.ts:74`, `:75` — a 20-minute planner clock; the turn ceiling is `CLAUDE_LIMITS` — KEEP (spend rail; sealed when profiled).
- `planner.ts:151` — untrusted titles are neutralised and cut to 300 characters in the brief — KEEP (security).
- `planner.ts:234` — prompt text "at most 12 items per list" — KEEP (already prompt text).
- `planner.ts:340` — document-only repair eligibility, from structured problem codes — KEEP (fact).
- `planner.ts:386` — a 64 KiB structured-output cap — KEEP (size bound).
- `planner.ts:1059` — `STRUCTURED_REPAIR_ATTEMPTS` self-corrections — KEEP (self-healing).
- `planner-source.ts:308`, `:309`, `:306` — at most 32 touches, 200-character paths, an 8,000-character goal. These are the plan contract's own bounds — KEEP (contract / storage).
- `planner-source.ts:339` — the outside reference cap — KEEP (storage).
- `planner-source.ts:365` — 80 characters per contract-change field at approval — KEEP (display).
