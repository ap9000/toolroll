---
name: verify-toolroll
description: Launch Toolroll's web console in a throwaway laptop install (isolated temp HOME, built dist, scripted Claude Code stand-in), drive core flows in Playwright Chromium at desktop 1280x800 and phone 390x844, and save screenshot evidence with a phone horizontal-overflow check. Use for any Toolroll UI change or UI review that needs real screenshots or proof a flow works.
---

# Verify Toolroll

Drives the real Toolroll web console the way a person does, from a fresh laptop install, and keeps screenshots as proof.
Run every command from the repository root of the checkout you are verifying. The helper is
`.cursor/skills/verify-toolroll/scripts/session.mjs`; its subcommands are `launch`, `doctor`, `drive` and `cleanup`.

Each launch makes its own temp root under `/tmp/tr-verify-*` (its own HOME, bin folder, sample project and free port),
so several verification runs can go side by side. Never drive a Toolroll that this skill did not launch: a shared or
installed instance holds the person's real data.

## Launch

```sh
node .cursor/skills/verify-toolroll/scripts/session.mjs launch --repo . --name <label> [--build]
```

- Builds `dist/` with `npm run build` (including the Rust engine) when `dist/bin.js` or `dist/engine` is missing, or when `--build` is passed. After changing source, pass `--build` so the screenshots show your change.
- Makes the temp root with `scripts/suite-lifecycle.mjs` `makeTempRoot` and a stranger's computer with `scripts/isolated-env.mjs`: its own HOME, XDG folders and an allowlisted PATH, so nothing reaches the person's real setup.
- Puts a scripted Claude Code stand-in (`scripts/scripted-claude.mjs`, copied from the app-e2e `direct-chat` journey) first on that PATH. It answers the version and sign-in checks and every Direct Chat turn with a fixed reply ("Discount check", a table and a code block). No model, subscription or network is used.
- Starts `dist/bin.js up --laptop --port <free> --for 45min` under `setsid`+`script` (it needs a terminal), with the sign-in opener stand-in from `scripts/e2e-kit.mjs` recording the one-time sign-in page.
- Prints `STATE=<path>`, `BASE=<url>`, `ROOT=<temp root>` and `SHOTS=<dir>`. Pass that `STATE` path to every later step.

## Doctor

```sh
node .cursor/skills/verify-toolroll/scripts/session.mjs doctor --state <STATE>
```

Read-only. Checks that the recorded server process is alive, `dist/bin.js` exists, `/login` answers on this run's port and shows who listens there, and the scripted `claude` is in the run's bin. Prints the package version and git head so you know which build you are driving. Ends with `doctor: ready` (exit 0) or `doctor: NOT READY` (exit 1). Run it first whenever a drive fails or hangs.

## Drive

```sh
node .cursor/skills/verify-toolroll/scripts/session.mjs drive --state <STATE> [--feature all|<id>[,<id>...]] [--label <prefix>]
```

- Signs in by following the one-time sign-in page `up` handed the opener stand-in, then finishes the laptop welcome: waits for the scripted Claude to show signed in, picks it, and adds the sample project.
- Drives each feature in [`features/`](features/README.md) through the page, by stable handles (`#dc-new-prompt`, `[data-direct-chat-new-composer]`, `[data-turn]`, routes such as `/direct-chats`, `/roadmap`).
- For each feature, screenshots desktop **1280x800** and then phone **390x844** in Playwright Chromium, and measures horizontal overflow (`document.documentElement.scrollWidth - window.innerWidth`).
- Built-in feature ids: `home`, `direct-chat`, `chat`, `roadmap`, `settings`. For a feature you changed, add or adapt a step in `FEATURES` in `session.mjs` (or drive it yourself with Playwright against `BASE` from the state file), and photograph the state after the action, not only the page before it.
- Playwright is not a dependency: the helper uses `loadPlaywright()` from `scripts/e2e-kit.mjs`, then `--playwright <index.mjs>`, `$VERIFY_PLAYWRIGHT`, or `/workspace/toolroll-garden/pw/node_modules/playwright/index.mjs`.

## Evidence

- Screenshots go to `/workspace/toolroll-garden/ui-shots/` (outside git), named `<label>-<feature>-desktop.png` and `<label>-<feature>-phone.png`, plus `<label>-report.json` with each file and its overflow. Change the folder with `launch --shots <dir>`; never write screenshots inside the checkout (AGENTS.md: evidence stays out of the branch).
- Proof standards: use the real UI path a person takes (sign in, click, type), never internal setters or test-only endpoints. Capture the action and the resulting state. For a change with side effects (a file written, a task created), check the side effect too, for example the sample project's files in the sample project checkout (`shop` in the state file).
- **Phone must not scroll sideways:** any phone screenshot with overflow above 0 fails the drive (exit 1) and is listed as `FAIL`.
- Open each screenshot and look at it before reporting; a saved file is not proof that the screen is right. Use realistic sample content and say when a journey is synthetic (the scripted Claude reply is).

## Cleanup

```sh
node .cursor/skills/verify-toolroll/scripts/session.mjs cleanup --state <STATE>
```

Stops only the process group this launch recorded in its state file (SIGTERM, then SIGKILL), and removes only that run's `/tmp/tr-verify-*` root. Never kill processes by name. Screenshots and the report stay in the shots folder. Run cleanup after a failed drive too, so no server or temp root is left behind.

## Helpers

- `scripts/session.mjs`: launch, doctor, drive, cleanup (invocations above).
- `scripts/scripted-claude.mjs`: the scripted Claude Code stand-in installed into the run's bin.
- [`features/README.md`](features/README.md): the feature map, one file per core flow.
