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
   - Sessions bind CDP only to loopback (`127.0.0.1`, ephemeral port) and auto-sleep after inactivity.
2. **Accessibility-tree + batched CDP execution:**
   - Agents inspect pages via CDP `Accessibility.getFullAXTree` (compact interactive `ref` IDs, password values stripped) and execute batched actions (`click`, `type`, `press`, `scroll`, `navigate`, `wait`) in one call, receiving host-verified `{ url, origin, title }` facts directly from CDP.
3. **Human-in-the-loop Remote Takeover over Noise E2EE (`browser.v1`):**
   - Mac, Web, and iOS Companion apps view active sessions via compressed on-demand CDP screenshots/frames (`0 fps` when closed) and send pointer/scroll/key/text input directly to CDP.
   - When a human takes over (`takeover = true`), agent mutations are refused (`takeover_active`), and secure text input goes directly from the human to CDP `Input.insertText` without entering any LLM transcript or log.
4. **Host-Side 1Password Credential Broker (zero plaintext secrets to LLMs):**
   - Agents see only opaque login metadata (`id`, `title`, `domains`, `hasOtp`) from `op item list`.
   - Credential injection (`browser.credential.fill`) runs strictly inside the trusted host process: it verifies the tab's CDP-verified origin matches the 1Password item's allowed domain (eTLD+1/hostname check, refusing phishing/origin mismatch), reads the requested field (`username`, `password`, or `otp`) via `op item get`, and injects it directly via CDP `Input.insertText`. Secret bytes never enter LLM context and never cross the companion wire.
