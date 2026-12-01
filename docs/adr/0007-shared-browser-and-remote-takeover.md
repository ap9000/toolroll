# ADR 0007: Shared Human + Agent Browser Control, Remote Takeover, and Host-Side 1Password Broker

- **Status:** Accepted
- **Date:** 2026-11-30

## Context

Agents working on real development and ops tasks frequently need to interact with authenticated web dashboards (Apple Developer Portal, App Store Connect, Stripe, Cloudflare, X, staging apps). Existing approaches fail in one of two ways:

1. **Ephemeral headless automation** loses login sessions every run, hits 2FA/CAPTCHA walls, or corrupts cookies if pointed at the user's real Chrome profile.
2. **Bundled Chromium/Electron wrappers** add 300 MB+ binary weight and 500 MB+ idle RAM, and often expose logged-in tabs to agents without origin controls or secret isolation.

## Decision

1. **Isolated on-demand system Chrome/Chromium profiles (zero bundled browser):**
   - Toolroll launches the machine's existing Chrome/Chromium on demand with isolated `--user-data-dir` directories under `~/.local/share/toolroll/browser-profiles/<profile>/` (`default`, `work`, `personal`, etc.).
   - The user's daily browser profile is never touched or locked.
   - Toolroll drives CDP over Chrome's own pipe (`--remote-debugging-pipe`), so Chrome opens no debugging port at all and no other process or account on the Mac can attach. Each profile directory is `0700`. Sessions auto-sleep after inactivity. Closing a session sends SIGTERM, then SIGKILL to that exact process after a grace period. A browser that crashes or exits unregisters its session.
2. **Accessibility-tree + batched CDP execution:**
   - Agents inspect pages via CDP `Accessibility.getFullAXTree` (compact interactive `ref` IDs, password values stripped) and execute batched actions (`click`, `type`, `press`, `scroll`, `navigate`, `wait`) in one call, receiving host-verified `{ url, origin, title }` facts directly from CDP. There is no script-evaluation or DOM-read action, and any other op is refused.
   - Everything an agent gets back, results and error messages alike, passes through one masking step. That covers URL, origin, title, names and values. Any text holding a run of 4 or more characters of a filled password or code, or of text a person typed securely, is masked whole. For a shorter value, the whole value is the run. A filled username is masked when it appears whole. The element a secret went into has its name and value masked by node identity, whatever it later shows; an empty value is masked too, so its length never shows. Only keyed digests of the runs are kept, never the value, for the session's life. Screenshots go only to people (`not_allowed` for an agent), because a picture of a revealed field can't be masked.
   - **Remaining risk:** a deliberately hostile page on the matching site could show a secret in pieces shorter than 4 characters across separate elements, which the agent could put back together. Before, any part short of the whole secret came through, so halves or all but one character were enough. Now each piece is under 4 characters and comes with no sign of where it belongs. The page has to be the item's own site (or share its registrable domain) to receive the secret at all.
   - Each profile directory is on the agent fence's protected-storage list, and Chrome starts without chat or vault environment variables.
3. **Human-in-the-loop Remote Takeover over Noise E2EE (`browser.v1`):**
   - Mac, Web, and iOS Companion apps view active sessions via compressed on-demand CDP screenshots/frames (`0 fps` when closed) and send pointer/scroll/key/text input directly to CDP.
   - When a human takes over (`takeover = true`), agent actions and snapshots are refused (`takeover_active`), including the rest of a batch already running. A person's input, navigation and fills are refused until they take over (`takeover_required`); the phone takes over on first touch. Secure text goes directly from the human to CDP `Input.insertText` without entering any LLM transcript or log.
   - Every `browser.*` call is a Gate 1 act (a paired device still standing, of an approver), checked before the call, again right before a 1Password secret is written, and after. No browser act is a Gate 2 (passkey) approval.
4. **Host-Side 1Password Credential Broker (zero plaintext secrets to LLMs):**
   - Agents see only opaque login metadata (`id`, `title`, `domains`, `hasOtp`) from `op item list`.
   - Credential injection (`browser.credential.fill`) runs strictly inside the trusted host process. It first checks that the 1Password item matches the origin of the tab's top frame, as CDP reports it. A match is the exact host, or the same registrable domain under the full Public Suffix List (the `tldts` package, private suffixes included), so `a.github.io` never matches `b.github.io`. IPs, bare suffixes and unknown TLDs match their exact host only. It then reads the requested field (`username`, `password`, or `otp`) via `op item get`, and writes it into the focused element of the top frame only. The write runs from a fresh isolated world, addressed by its system-unique context id; a numeric context id could be reused by another process after a navigation.
   - That element must be an enabled `<input>` of the field's kind. A password needs `type=password`, or `autocomplete=current-password`/`new-password` on a text input. The check and the write happen in one in-page step, so a text box, textarea, editable region, frame (same- or cross-origin), another site, or a focus change in between is refused. Secret bytes never enter LLM context and never cross the companion wire.
