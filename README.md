<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/wordmark-dark.svg">
  <img src="docs/media/wordmark-light.svg" alt="Toolroll" width="360">
</picture>

### Your agents build. You decide.

<p>Local-first workbench for running coding agents on your own machine.</p>

<p>
  <a href="https://toolroll.dev">Website</a>
  ·
  <a href="docs/guide/getting-started.md">Getting started</a>
  ·
  <a href="docs/guide/security.md">Security</a>
  ·
  <a href="docs/agents.md">For agents</a>
  ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

<p>
  <a href="https://www.npmjs.com/package/toolroll"><img src="https://img.shields.io/npm/v/toolroll?style=flat-square&color=171717" alt="npm"></a>
  <a href="https://github.com/ap9000/toolroll/actions/workflows/ci.yml"><img src="https://github.com/ap9000/toolroll/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/media/terminal-workbench-light.png">
  <img src="docs/media/terminal-workbench.png" alt="Toolroll workbench showing tasks waiting for review, live agent output, and diffs" width="900">
</picture>

</div>

## Why I built this

Running one coding agent in a terminal tab is fine. Running four across two repositories while trying to get other work done turns into tab-switching, missed permission prompts, and scrolling through long transcripts to figure out whether anything actually works.

I built Toolroll so I can hand tasks to the coding agents already installed on my Mac, walk away, and only get interrupted when a real decision or finished result is waiting. Every run stays in its own git worktree, runs my project's real checks, and comes back with its diff and visual proof so I can accept it or send it back in seconds.

## What it includes

### Surfaces

All surfaces talk to the same local daemon and SQLite database on your machine.

- **Native macOS app (`Toolroll.app`)**: Pure Swift 6, SwiftUI, and AppKit (zero Electron, zero external Swift package dependencies). Includes the `⌃⇧O` floating card overlay for answering prompts or approving work from any app, the `⌘⇧L` Live Fleet grid for watching active agents, subagents, and live diffs across repos, and on-device voice dictation (hold or tap Right `⌥`, powered by Apple Speech).
- **iOS companion (iPhone and iPad)**: Native SwiftUI app with APNs push notifications, Live Activity on the Lock Screen and Dynamic Island, Home Screen widgets, live worktree diffs with inline review comments, and passkey approvals. Connects directly over local Wi-Fi or Tailscale, or through an end-to-end encrypted relay (`relay.toolroll.dev`) when away from home.
- **Rust TUI**: Keyboard-driven terminal workbench (`toolroll`) with live worktree diffs, split-pane subagent views, and an `L` Live Fleet overview.
- **Web console & chat channels**: Local and mobile web UI, plus Telegram, Slack, Discord, and Microsoft Teams actions.

### Supported agents

Toolroll runs 8 Tier-1 coding agents using the subscriptions or API keys already signed in on your machine (plus OpenRouter and additional ACP agents):

| Agent | How Toolroll uses it |
|---|---|
| **Claude Code** | Local `claude` CLI and existing subscription or API key |
| **Codex** | Local `codex` CLI and existing ChatGPT subscription or API key |
| **Gemini** | Local Gemini CLI and existing sign-in or API key |
| **Grok Build** | Local CLI via ACP adapter |
| **GitHub Copilot** | Local CLI via ACP adapter |
| **Kiro** | Local CLI via ACP adapter |
| **Amp** | Local CLI via ACP adapter |
| **Factory Droid** | Local CLI via ACP adapter |

You can route different agents or models per phase (planning, building, review) and track API spend separately from flat-rate subscription usage.

### How a task runs

1. **Describe the work**: Type in the composer, dictate on-device with Right `⌥` (or the mic button on iOS), or start from a GitHub or Linear issue. Choose **Just code** to start immediately or **Plan first** to review a scope before code is written.
2. **Standing Directions**: Write durable, plain-English rules once (globally or per project). Toolroll injects active Standing Directions whole into every lead and worker prompt, so your conventions are never dropped by retrieval filtering.
3. **Isolated execution**: Each task runs in its own git worktree so edits stay apart. A small guard (Seatbelt on macOS, bubblewrap on Linux) keeps Toolroll's own database, sign-ins, service files and your browser profiles out of reach, and the folders your programs run from read-only. Agents can otherwise use your files and the internet as you can.
4. **Shared Browser + 1Password broker**: When an agent needs to inspect a running app or work behind a login, you and the agent share a browser session that you can take over from Mac, Web, or iPhone. If a page needs credentials, the host-side 1Password broker checks the page's exact origin and injects the field directly on your Mac via `op`, so plaintext secrets never pass through a model or leave the host. See [ADR 0007](docs/adr/0007-shared-browser-and-remote-takeover.md).
5. **1-click approvals & Before/After proof**: Finished tasks return as **Ready** with the diff, actual check command output, and Before/After screenshots. Approve in one click (with a 60-second take-back undo, or opt-in Touch ID / password step-up for stricter gates), or send the task back with notes.

## Install

### CLI and Rust TUI (macOS or Linux)

Requires Node.js 22.20+ (22.23+, 24.21+ or 26 recommended — older or distro SQLite without the WAL-reset fix starts with a warning), git 2.41+, and at least one supported coding agent signed in locally.

```sh
curl -fsSL https://raw.githubusercontent.com/ap9000/toolroll/main/install.sh | sh
```

Or with Homebrew or npm:

```sh
brew install ap9000/toolroll/toolroll
# or
npm install -g toolroll
```

Run `toolroll` in a repository (or any directory) to start the local daemon and open the TUI.

On 64-bit Linux, install bubblewrap first:

```sh
sudo apt update && sudo apt install bubblewrap
```

Other Linux distributions are covered in [docs/guide/linux.md](docs/guide/linux.md). Native Windows is not supported; use WSL 2.

### Native macOS app (macOS 14 Sonoma+)

Build and launch `Toolroll.app` from a local checkout (requires Xcode 16 / Swift 6). On launch it connects to your running Toolroll daemon or starts one automatically:

```sh
cd mac && ./build-app.sh && open build/Toolroll.app
```

### iOS companion (iOS 17+ / iPadOS 17+)

Open `ios/ToolrollCompanion.xcodeproj` in Xcode to build onto your device, then pair from **Settings -> Phone** via QR code. Details on pairing, passkeys, and iPad shortcuts live in [docs/companion-app.md](docs/companion-app.md).

## Current status & honest caveats

- **macOS signing & distribution**: Building `Toolroll.app` from source works today. Signed and notarized `.dmg` releases and a Homebrew Cask are wired up ([docs/guide/mac-release.md](docs/guide/mac-release.md)) and waiting on Developer ID signing secrets.
- **iOS TestFlight**: The iOS companion builds from source in Xcode. Forks compiled under a different Apple Team ID need their own APNs key and passkey domain (`webcredentials`) for remote push and passkey approvals.
- **Native desktop is macOS-only**: Linux and WSL 2 users get the full local daemon, Rust TUI, CLI, and web console.
- **Active development**: Toolroll is still pre-1.0 (`0.9.x`). Schema migrations and backups run automatically, and changes are tracked in [CHANGELOG.md](CHANGELOG.md).

## Privacy and what leaves your machine

- **Zero telemetry**: Toolroll collects no analytics, crash reports, or usage pings.
- **Local storage**: Tasks, diffs, approvals, and the hash-chained audit ledger (`toolroll ledger verify`) live in one SQLite database on your disk.
- **Model traffic**: Prompts and code go straight from your machine to whichever agent or API provider you configured, under your own account.
- **Phone relay (optional)**: On the same Wi-Fi or Tailscale network, your phone talks directly to your Mac. Away from home, traffic uses `relay.toolroll.dev` with end-to-end encryption so the relay cannot read task contents or diffs.

## For agents

Toolroll exposes a machine-readable CLI contract. Every command supports `--json` with a stable envelope and exit codes (`0` ok, `1` error, `2` usage, `3` denied), and mutations accept `--key` for idempotency.

```sh
toolroll contract --commands --json
toolroll skills get operating
```

See [docs/agents.md](docs/agents.md) and [llms.txt](llms.txt).

## Docs

- [Page speed and how we measure it](docs/speed.md)
- [Getting started](docs/guide/getting-started.md)
- [Tasks, results, and revisions](docs/guide/tasks.md)
- [Native macOS app architecture](mac/README.md)
- [iOS companion app](docs/companion-app.md)
- [Chat channels](docs/guide/chat-and-phone.md)
- [Flows and schedules](docs/guide/flows.md)
- [Security model](docs/guide/security.md)
- [Shared browser and 1Password broker (ADR 0007)](docs/adr/0007-shared-browser-and-remote-takeover.md)
- [Team server setup](docs/team-server.md)
- [Full guide index](docs/guide/README.md)

## Contributing

Provider adapters, bug reports, and small focused PRs are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first, and report security issues through [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
