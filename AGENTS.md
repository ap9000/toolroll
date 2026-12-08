# Toolroll: simple, elegant UI

Every UI change and UI review must include a simplicity pass before sign-off.

- Plain English: describe what happened and what the user can do. Avoid internal terms such as "proof disagrees" or "replace blocker" when a concrete explanation is clearer.
- Say it once. Remove duplicate status labels, instructional subtitles, and footer explanations. Use a short title, concise outcome, and one specific primary action.
- Show secondary detail on demand. Put advanced settings, diagnostics, provenance, and exact scope in the relevant disclosure. Keep decisions, deviations and risky access visible before consent. Unchanged routine settings may sit in one clearly labelled disclosure before Approve; its exact contents are part of what is approved and are bound against changes.
- Reduce unnecessary fields, choices, steps, and competing controls. Prefer familiar chat and form interactions. Do not add paragraphs to explain an overcomplicated flow.
- Preserve real functionality: truthful status, recoverable drafts, explicit approvals, keyboard access, readable contrast, and clear error recovery. Concision must not conceal a problem or weaken a safeguard.
- Verify actual desktop and phone viewports, including long content, empty states, and failures. Check alignment, overflow, fixed-control overlap, comfortable tap targets, and single-line short CTAs. Keep animations subtle and respect reduced motion.

Before finishing, ask: Can a first-time user understand the current state and next action without a paragraph? What text or step can be removed without losing useful information? Fix concrete findings and record concise before/after evidence, not an unsupported quality score.

Example: show **Plan ready**, a short outcome, and **Review plan**. Omit **Your next step**, **approve to start**, and a second sentence explaining the same action. Keep password and approval instructions inside the expanded review.

Carry this check into Toolroll task acceptance criteria and review feedback for UI work. Do not claim future agents followed it until their output has been inspected.

## Feature freeze (owner decision, 2026-11-14)

No new features on flows, AI teammates (subagents), starter kits, email inboxes or evals until 20 people outside the project use Toolroll. Fixes, security work and removals there are fine; new capability is not. Spend the effort on speed, the Work screen, first-run and settings instead. Surfacing automations that already exist on the Work screen (what runs on its own, its next run and last result, pause, resume, run now) counts as Work-screen work (owner decision, 2026-11-22).

## Chat and UI consistency

- Treat chat as another way to use the same product, not a separate task system. Reuse the action that owns the change and the same saved state, history, permissions, and approvals.
- For every new user action, provide a chat proposal or a clearly labelled path to its existing control. A link is not a completed action; identify any remaining chat-only gap.
- Preserve task and result identity when revising. Show the exact feedback being submitted, reject stale cards, and prevent duplicate work.
- Verify both directions where affected: a chat action appears in the relevant screen, and changes made there are available to chat. Never ask for passwords or API keys in conversation.

## Lean verification

- Finished tasks expose a Ready status with their saved result, context and actual check status. There is no separate model-review stage, and repair runs by itself only under a mode a person signed for it, with its limit (docs/plans/fleet-follow-through.md). The lead or user inspects the work and marks it complete or explicitly requests a revision. Missing or damaged saved material is a visible limitation, not a completion prerequisite; completing a task never rewrites check results. Deployment still requires the exact approved passing machine check and completion of the exact candidate.

- While working, run typecheck and the test files for what you changed (`npx vitest run src/foo.test.ts`, or `src/serve.*.test.ts` for `src/serve.ts`). Avoid `vitest related`: it follows imports, so a change to a core file like `src/store.ts` pulls in most of the suite. Add a small regression for each reproduced bug; reuse existing tests instead of adding overlapping suites.
- Don't run the whole unit suite. Toolroll's quick check (typecheck plus the tests named after your changed files) runs after the build, and the release check runs everything before a release.
- Fact-based waits keep tests deterministic; enforced by scripts/guard-checks.mjs rule 2 (a documented `// guard: bound <reason>` is a ceiling, not the thing waited on).
- Fix a flaky wait instead of raising its timeout; enforced by scripts/guard-checks.mjs rule 3. Rerunning until green is not a fix; delete an obsolete test with the reason in the commit.
- Share fixtures through `test/` helper modules and split large test files by area so related runs stay small.
- Remove leftover short-circuits and focused tests so real conditions and every test run; enforced by scripts/guard-checks.mjs rule 1 (shell `|| true` needs `# guard: allow <reason>`).
- Pass values explicitly or through per-test env maps because parallel Rust tests share the environment; enforced by scripts/guard-checks.mjs rule 4.
- Compare libc modes in the platform's own mode_t because macOS and Linux use different widths; enforced by scripts/guard-checks.mjs rule 5.
- Lower budget ceilings or disclose increases with a Gate-change trailer so reviewers see the tradeoff; enforced by scripts/guard-checks.mjs rule 6 (disclosure is not approval).
- Print CI values through the existing stop-commands wrapper so untrusted text cannot become workflow commands; enforced by scripts/guard-checks.mjs rule 8 (warning only).
- Never claim a schema version already used on main; enforced by scripts/guard-checks.mjs rule 9 (see Database migrations below).
- Files that judge other changes (scripts/gate-files.json: check lists, ceilings, inventories, workflows) change only with a `Gate-change: <file or glob> — <reason>` trailer in the commit's trailer block (its last paragraph). The trailer discloses the change to the reviewer; it approves nothing. The gate-changes check reads its rules from the base branch.
- Add only the unit tests docs/testing.md keeps: security rules, migrations, data integrity and contracts. No tests for wording, markup or CSS. A review finding adds one case to its rule's table, not a new test; a file over about ten seconds is a `*.slow.test.ts`.
- For UI work, use one end-to-end journey at desktop and one phone viewport: open the result, inspect changes, leave feedback, and create a revision. Include affected empty, long-content, and failure states. Add other viewport checks only for a concrete risk or explicit acceptance requirement.
- After a small copy or CSS repair, rerun the affected visual checks, not every browser script. Behavioral changes also require their focused tests.
- Let Toolroll run the unchanged approved verification command once at the final machine gate for the candidate. Do not repeat it in the lead inspection. A failed gate or changed candidate still needs fresh verification; never delete tests, add skips, or waive execution approvals or machine checks to save time.
- Reuse valid evidence for unchanged code and the same agent session where already supported. Do not build new orchestration just to reduce test overhead. No new agent time limits.
- A release's later commits that change only tests, docs or the changelog carry its person's approval, and its later checks re-run only what failed at its last full check (docs/plans/release-once.md). Coverage trusts test code by Alex's explicit decision (2026-10-25): the rule below against build-writable data is set aside for that coverage decision only, never for who may release or deploy. A nightly full check of main runs at 03:00; its failures hold composed releases until a full check passes.
- Report the checks actually run, the exact candidate they cover, and any remaining gaps. Broaden checks only for a specific uncovered risk; say why.
- Screenshots and journey output go in the run's evidence folder, `evidence/` (ignored by Git), never anywhere else in the working tree. Never commit them: the handoff leaves images added under `evidence/` out of the commit and says so.

## Test live behaviour in a shadow run, not a release

- For performance, freezes or any fix to the worker's live behaviour, run the candidate in a shadow run before asking for a release: `node scripts/shadow-run.mjs --build <worktree> --minutes 5` (docs/shadow-run.md). It runs the build's real worker on a read-only copy of the live database and the real projects, fenced: no writes outside its throwaway folder, no network, no agents, no messages.
- Reproduce on the current release first (a built worktree at main). If the live symptom doesn't show, fix the shadow before trusting a candidate. Then run the candidate for the same minutes and compare the two summaries in your report.
- Never publish a release just to find out whether a fix works.

## Database migrations

- Before adding a schema migration, fetch first (`git fetch origin` so `origin/*` is current; the script only sees branches present in the local clone), run `node scripts/schema-claims.mjs`, and take the next free version number it names.
- If `scripts/guard-checks.mjs` rule 9 fails because `main` already claimed your migration number, renumber to the next free version (or range) it names:
  1. Rebase onto `main`.
  2. In `src/store.ts`, bump `SCHEMA_VERSION`, add the new version to `UPDATE_SAFE_MIGRATIONS`, update the `V<N>_STEPS` names/imports/exports, and update the `MigrationStep` union.
  3. In `src/store-baseline.ts`, update `BASELINE_SCHEMA_VERSION`, `BASELINE_SHAPE_SHA256`, and the DDL.
  4. In `test/schema-history.ts`, add the previous version's schema helper (and its shape SHA-256).
  5. Rename the `V<N>` / `v<N>` references in the migration tests and schema modules (and `src/central-recovery-stage.ts` if affected).
  6. Run the focused tests (`src/store-baseline.slow.test.ts`, `src/update-safe-migrations.test.ts`, and the migration's own test file).

## Trust boundary (security work)

A build agent controls everything it can write: its checkout and `.git` (pointer file, config, hooks, refs, nested repos), `node_modules` and any note files in them, symlinks it creates, scripts it edits, and anything in the folders its fence allows. Treat all of it as attacker input.

- Never make a security decision from build-writable data. Take repositories, paths, owners, URLs, grants and digests from Toolroll's own records (the store, the plane's state folder, signed terms), and resolve them with `realpath` before comparing.
- Fail closed: when trusted state and what the checkout says disagree, or something can't be read, deny or refuse. Never widen a grant to make a case work.
- Never run `git` or a tool inside a build-controlled folder without the hardened environment (no system/global config, no includes, `core.hooksPath=/dev/null`, `core.fsmonitor=false`, `--ignore-submodules=all`, allowlisted env), and route every such call through the shared helper, not a direct spawn.
- Check at the moment of use, not only earlier: re-verify right before acting when a file can change in between.
- Every guard ships with a test that tries to get around it, run against the real sandbox where it applies (`sandbox-exec`, `codex sandbox`). Add each reproduced bypass to the attack suite so it stays fixed.
- Editing `test/attacks/` (owner decision, 2026-12-03): an edit that only mirrors a deliberate, reviewed policy change in the same branch is fine. That means new rows in an exact allowed-set or inventory map for acts the branch added, a renamed fence or prefix name, or an attack moved onto the new real code path with the same assertion. Put it in its own commit naming the policy rows it mirrors, and say so in the PR. Deleting, skipping or loosening an attack, changing what it tries, making a failing guard pass by editing the test, or widening what an agent, remote or lead token may do still needs the owner's explicit yes.

## Safety self-review (before every commit that touches security)

Run this list yourself before committing anything that touches approvals, credentials, sandboxes, grants, network policy, the release tool or the CLI's password-gated commands. Fix each finding, or say plainly in the commit message why it doesn't apply. The automated review and the arc's Codex review are a second line, not the first.

- **Check and write together.** An authorization decision and the write it allows happen in one transaction. Re-read the current state there, and pass the caller's proven authority (for example, narrow-only versus widen) into the write. Never decide before a password prompt and write after it.
- **Never widen implicitly.** Grants, network allowlists, check access and approval scope only widen through an explicit step that a person confirms, and that step is logged. Never add hosts, paths or permissions to make a case work.
- **Grant files, not folders.** Give the exact files a tool needs, never their parent folder and never through a symlink. Write grants exclude anything a later session loads (memory, settings, hooks, config), because writing there is persistent prompt injection.
- **Don't let input choose what's trusted.** Environment variables, the checkout's git config and remotes, caller-supplied repos, URLs and ids never decide what a grant or proof covers. Pin them to Toolroll's own records, and refuse redirects (insteadOf, includes, alternates, replace refs).
- **Approvals mean a person's yes to exactly this.** Nothing mints, carries or extends an approval without proving the person approved this exact scope *and this kind of action*. A matching digest isn't enough if the meaning differs (an audit isn't a release). Re-check at the moment of use.
- **Credentials go only where they belong.** A token is only ever sent to its own service, never logged, never put in URLs, and never readable by project code unless an operator granted that project exactly that.
- **Tests never touch the person's real setup.** Tests get their own HOME, XDG_CONFIG_HOME, temp folders and short socket paths. A journey or e2e script builds the environment of everything it starts with `scripts/isolated-env.mjs` (made from nothing, never `{ ...process.env }` spread over it: PATH only run-owned folders of stand-ins and approved tools, no credentials) and the kit checks it right before every spawn (`checkedEnv`); a test worker's environment is rebuilt the same way (`test/setup-state.ts`). The bar is accident-proof: tests must not be able to reach the person's setup by accident; they are not a sandbox against hostile test code (residual: an approved interpreter — node, python3, perl, env, xargs, find, npm/npx, make — can run any absolute path, and macOS can't nest sandbox-exec around Toolroll's own fence). A skip for running inside a sandbox (INSIDE_FENCE) is only for what truly needs nesting, process watching or real credentials, and says why.
- **Prove it against the real thing.** Each guard gets a test that tries to get around it, run against the real sandbox or deployed fence where that applies.

## Keep the installed tool current

- Always use the latest verified Toolroll build for new live work. Check the running UI, background worker and resolved CLI before dispatch; deploy an available newer verified build first. If the update is blocked, resolve the update instead of continuing ordinary tasks on the old runtime. A source commit, passing build or merge does not count as deployment.
- Deployment means the running UI and background worker use the same verified build and compatible database format, not merely that source was merged or a package was built.
- Check running build identity before real end-to-end work. Report version drift and update through the normal drain, backup, compatibility and health checks; never replace a runtime underneath active work.
- Prefer the latest verified candidate. Never bypass signing, approvals, process-exit checks or the passing native machine check to install a newer build. Report a blocked update plainly instead of claiming the installation is current.
- Use realistic sample feedback in user-facing screenshots. Keep long-content coverage, label synthetic journeys clearly, and do not present test filler as actual agent output.
- Before the first dispatch, verify the task branch starts at the intended verified base and required input documents are committed or supplied through a durable supported handoff. Toolroll itself moves a task branch to current main before an attempt only when it has no commits or changes of its own (fast-forward only, `git reset --keep`, recorded in `branch_base_move`); whole-task evidence then runs from the first base recorded after that move, and the task page shows the base. A revision (Send back) whose project doesn't publish through pull requests starts its new branch from the earlier attempt's head with the landing branch's current commit merged in, as one Toolroll merge commit (src/revision-catch-up.ts, also recorded in `branch_base_move`); its whole change then runs from that main commit. A merge that conflicts makes nothing and the revision starts from the head as before. Never move a branch that has commits of its own by hand to shrink a review diff: its whole-task evidence stays pinned to its original base. Preserve that attempt and use an explicitly scoped corrective task with the right starting branch when needed.

## Operating Toolroll

This file is for changing Toolroll. To drive it as an agent (contract, skills, MCP, exit codes), see [docs/agents.md](docs/agents.md).

<!-- youi:begin -->
<!-- @generated by youi from the Toolroll design language v1.0.0. Do not edit: change the design language and run `npx -y youiyoux sync`. -->
## Design language: Toolroll (YouIyouX)

This project's UI follows Toolroll v1.0.0. Exact contracts live in YouIyouX: look them up, never guess.

- **Build only with the System.** System elements are approved: the components, tokens and rules below, looked up with `system_*` tools (MCP server `youiyoux`) or `npx -y youiyoux show`. Library items (`lib:` ids, `library_*` tools, `npx -y youiyoux library`) are ingested references, not approved: never import, copy or restyle code from one. To use one, draft a request with `library_request` (or `npx -y youiyoux library request <id>`), put it in your summary, and keep building with the System.
- Before creating a UI component, call `ui_find_component` (MCP server `youiyoux`) with the need in words ("dismissible alert", "primary button with icon"): reuse the existing component it names, with its import and props; only when it says nothing fits, start where it says.
- Build UI from the owned components, imported from `src/browser/kit` (by a relative path from your file): KActs, KApprove, KBoard, KButton, KChip, KComposer, KCount, KDisclose, KDocHeader, KDock, KEmpty, KFacts, KField, KFilter, KFormRow, KIcon, KNeedsPanel, KNotFound, KNotice, KOverlay, KPageHeader, KRadios, KRow, KSeg, KSelect, KSettingsShell, KSlots, KStepRows, KSteps, KSwitch, KTabs, KTiming, KWork.
- Before using a component's props, call `system_get_component` or run `npx -y youiyoux show <component>`; use only the listed values.
- Never hard-code a colour: use token utilities (bg-paper, text-muted-foreground, border-border) or var(--so-*), and look up the role with system_get_tokens.
- Import kit components only from src/browser/kit (index.js); never define or import another KButton, KChip or KComposer. Server pages use the same markup from src/server/kit.ts.
- Use <KButton>, <KInput>, <KTextarea> and <KComposer> from src/browser/kit; never style a native <button> yourself.
- Call system_get_component before using a component's props; use only the listed values.
- Prefer token utilities (rounded-card, text-label, shadow-pill) over [arbitrary] values; youi check suggests the utility.
- Use the needs tone only for a wait on the viewer (a Needs-you chip, a waiting slots box, the needs panel). Warnings and caution use neutral ink or danger, never a yellow or amber; resource states (Idle, Building, Offline) never take the needs tone. (not checked by `npx -y youiyoux check`: follow it yourself)
- Use variant="primary" for at most one KButton per screen; make the rest outline or ghost. Links are KLinkButton outline or ghost. (not checked by `npx -y youiyoux check`: follow it yourself)
- Never edit files marked `@generated by youi` (`src/design/*`, src/design/SYSTEM.md, the youiyoux skill). Change the design language and run `npx -y youiyoux sync`.
- Owned component files in `src/browser/kit` may be edited; `npx -y youiyoux sync` 3-way merges upstream changes into them and reports drift.
- After changing a component, call `ui_render` with its file (or run `npx -y youiyoux render <file>`) and look at the images: light and dark, desktop and phone, its accessibility issues and the diff against the base. Fix what it reports.
- People pin comments and change requests to components on captured screens. Before UI work, call `requests_list` (or run `npx -y youiyoux requests`); after making a requested change, capture its screen again (`screens_capture` with its route, or `npx -y youiyoux screens capture --base <app> --route <route>`) and call `request_addressed` with what you changed (file:line). Ask with `request_reply` when one is unclear. A person closes requests, never an agent.
- Before you finish, run `npx -y youiyoux check`; it must report 0 errors.
- Run from the repo root. After UI edits, run `npx -y youiyoux check --diff` (`--json` for data): it lists what your change adds that near-duplicates an existing component, hardcodes a value a token holds, or imports an element from a library other than the project's choice, each with its fix. Apply each fix.
- To change the System itself (a token, a prop, a rule), run `npx -y youiyoux plan` (or `system_plan`) and propose it. Agents never approve, publish or merge design changes.
- More: src/design/SYSTEM.md (look and feel), `.agents/skills/youiyoux/SKILL.md` (procedures), MCP server `youiyoux` (exact JSON).
<!-- youi:end -->
