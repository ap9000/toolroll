# Toolroll for macOS (Native SwiftUI + AppKit)

A native macOS desktop workbench for Toolroll's central multiplayer Engine — built with SwiftUI and AppKit for macOS 14 or later. The pinned AXorcist library for computer use requires Swift tools 6.2. See [Mac verification](../docs/guide/mac-computer-use.md) and the [third-party notices](../THIRD_PARTY_NOTICES.md).

## Architecture

- **`ToolrollCore`** (`Sources/ToolrollCore/`):
  - `Models.swift` — strict `Codable`/`Sendable` models matching Toolroll's central HTTP/SSE/WebSocket contracts (`/work/rows`, `/t/:id/steps`, `/t/:id/diff`, `/api/presence`, `/api/handoff/...`, `/engine/chat`).
  - `ProfileStore.swift` — reads and writes `~/.config/toolroll/remote/profiles.json` (`chmod 0600`) shared with the `toolroll` CLI and Rust TUI.
  - `ToolrollClient.swift` — pinned async HTTP + SSE (`GET /live?room=...`) + WebSocket (`Sec-WebSocket-Protocol: toolroll`) client carrying `x-toolroll-client: terminal-remote`, `x-toolroll-workspace`, and `x-toolroll-recovery`.
  - `VT100Emulator.swift` — defines `TerminalSurfaceProtocol` (a clean v2 swap seam for `libghostty` / GhosttyKit) plus a fast v1 ANSI/VT100 emulator with SGR colors and scrollback.
  - `LiveTerminalSession.swift` — real-time WebSocket PTY session with Observer/Controller lease tracking and **1-step inline takeover confirmation** before preempting an active human Controller.
  - `CommandPaletteEngine.swift` — fuzzy matcher and contextual ranking for `⌘K`.
- **`ToolrollApp`** (`Sources/ToolrollApp/`):
  - **Toolroll design language** (`Theme.swift`): tokens generated from [`design/tokens.json`](../design/tokens.json), with system surfaces, fonts and accent in light and dark. See [docs/DESIGN.md](../docs/DESIGN.md).
  - **3-Pane Workbench** (`MainWorkbenchView.swift`): Attention-first vertical inbox (`InboxSidebarView.swift`), Task Cockpit (`TaskCockpitView.swift` with digest-bound Browser Approval handoff, Candidates Promote / Stale Rebase / Open PR strip, Steps timeline, Steer composer), and collapsible `Terminal | Diff | Lead` Inspector (`InspectorView.swift`).
  - **Menu Bar Extra**: live `Needs you` counter with instant activation.
  - **Native Browser-Assisted Pairing** (`PairWorkspaceSheet.swift`): pairs via `/api/connect/pair/start` + `/api/connect/pair/poll` or manual Bearer token.

## Lead settings

Settings → Agents & Lead reads the subscription choices from `GET /engine/models?lead=1&scope=installation`.
A project uses its returned ID as the scope. The optional `lead` object includes its own digest, current selection,
project overrides and model options with supported efforts. A save posts `scope`, that digest, `lead=provider|model`
and `lead-effort` (a listed level or `auto`) to `/settings/models/agent` with the usual operator proof.
A project reset sends `lead=clear` without effort. The web Lead form posts `effort` to `/chat/config`.

## Build, Test & Package

```bash
cd mac

# Run unit tests
swift test

# Build & package Toolroll.app
./build-app.sh

# Package compressed Toolroll-<version>-macos.dmg (+ .sha256)
./build-dmg.sh

# Launch the native app
open build/Toolroll.app
```

On launch, `Toolroll.app` automatically discovers a running local Toolroll daemon or starts one cleanly via `LocalDaemonBootstrapper` (inheriting Homebrew/nvm/fnm/pnpm/volta PATHs and logging to `~/Library/Logs/Toolroll/daemon.log`). For signed/notarized `.dmg` releases and Homebrew Cask setup, see [`docs/guide/mac-release.md`](../docs/guide/mac-release.md).

## Keyboard Shortcuts

- `⌘⎋` — Stop computer use on this Mac, even while View is paused or disconnected. The task keeps running.
- `⌘K` — Command Palette (jump to task, promote Candidate, open PR, hand off, attach Live Terminal)
- `⌘J` — Toggle Inspector pane
- `⌘1` / `⌘2` / `⌘L` — Focus Live Terminal / Diff / Lead Thread
- `⌘O` — Open selected task in Browser (for digest-bound approvals)
- `⌘R` — Refresh workspace
- `⌘⇧P` — Connect / Pair Remote Workspace
