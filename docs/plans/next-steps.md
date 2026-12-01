# What comes next (as of 2026-12-01)

This branch (`refactor/loc-reduction`) is the base for everything below.

## Where things stand
- **Code reduction:** done. About −120k net lines since `fa7af051`.
- **Cleanliness:** Oxlint (type-aware) and Knip are configured, and the `check:clean` ratchet runs in CI. Tests are type-checked, with 0 errors.
- **Hardening:** the shared browser and the 1Password broker (`docs/adr/0007`).
- **Tailscale:** no more Tailscale-app spawning, so no more scutil prompts.
- **Decision sort:** Newest/Oldest first on web, phone, iPad and Mac.
- **Package:** 21% smaller.
- **Speed:** the speed port is in, and Geist is restored.
  - **Recent iPhone:** first-visit interactive is 202–330 ms on every page.
  - **Slow phone** (4× CPU, 10 Mbps): 535–612 ms on most pages, 672 ms on the task page, 759 ms on the Result tab.
- **Judgment rules:** the inventory is in `docs/judgment-rules.md`. Rule from Alex: a limit stays only if Infinitary (our reference harness) has the same requirement.

## Release order
1. **0.9.133 first, as the bridge release.**
   - This branch refuses databases older than v190 ("update through v0.9.133 first"), so 0.9.133 must ship before it.
   - 0.9.133 = `release-0.9.133` + `fix/0.9.133-audit-polish` + `interactive-fast`.
   - Needs Alex's yes to start CI.
2. **This refactor next.**

## Queued work, in Alex's order
1. **Direct phone connection.** See `direct-phone-connection.md` (rev 3, reviewed by Codex twice; about 24 agent-days).
   - Direct pinned mutual TLS over LAN or Tailscale.
   - QR or link pairing only, with no codes-match step.
   - The relay becomes opt-in.
   - Tap-to-approve signed by the phone key, default scope Everything; passkey (Face ID) approvals become opt-in.
   - No migration: existing phones get one tap to pair again.
   - Open item: 1Password fills follow each phone's passkey setting.
2. **Token efficiency.** See `token-efficiency.md`. The first three fixes, then the cheap extras:
   1. A stable prefix for the lead's prompt.
   2. Caching on the direct-API lead.
   3. Cache-ratio metrics plus a fixed-context budget test.
   4. Then the cheap extras: a per-turn `--effort` setting, and Haiku for the memory and contradiction checks.
3. **Product pass** (ideas from Infinitary and Regia):
   - Home becomes one decision deck on web and phone. Decisions are unlimited and sortable; each carries its recommended answer, marked but not pre-picked; and an Activity log sits beside it.
   - Per-project "standing orders" as editable text, the home for removed judgment rules.
   - Approvals as named grants created from the card.
   - Results that show their evidence first, with before/after screenshots.
   - Hide the internal machinery concepts.
   - A per-Mac queue for heavy runs.
   - A warning when two agents touch the same files.
   - A replay gate for changes to the lead.
4. **Slow-phone speed, optional:**
   - per-page group stylesheets (about 25–30 KB brotli);
   - finer JS chunking through the UI-kit barrels (15–40 KB);
   - the task page and Result tab.
5. **iPhone app, blocked on Alex:**
   - APNs push needs the `.p8` key. The design follows Infinitary's sealed-payload relay.
   - TestFlight needs the export-compliance answer.
   - Siri has to be checked on a real device.

## Loose ends
- `INFRA_RERUNS_PER_INCIDENT` is documented policy that nothing enforces. Either enforce it or reword it.
- 249 Knip exports and 56 types are kept on purpose; the reasons are in `knip.jsonc`.
- Browsers with JavaScript off get only the bare view since M3. That was decided as acceptable.
