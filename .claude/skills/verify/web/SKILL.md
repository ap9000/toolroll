---
name: web
description: Verify a Toolroll browser change on desktop and phone with Playwright, scripted journeys and screenshots.
---

# Verify the web console

Use the [evidence setup](../SKILL.md) and Playwright Chromium. For layout,
run `npm run screens -- --only web --out "$out/web"` against a current
build. Require exit 0 and inspect the [demo pages](../../../../scripts/screens/web.mjs)
in `$out/web/index.html` at 1280×820 and 390×844 in both appearances.

For behavior, pick the relevant group with `node scripts/app-e2e.mjs --groups`.
For example, check feedback, revision, long content and failure with
`npm run e2e:app -- --journeys scripted --group easy-start --output "$out/easy-start"`.
Check exit 0, the expected passes in `$out/easy-start/report.md` and the saved result.

For a focused [interactive check](../../../../.cursor/skills/verify-toolroll/SKILL.md)
on a host with `setsid` and `script -qec`, choose a [feature](../../../../.cursor/skills/verify-toolroll/features/README.md).
Override the default screenshot path. Use only this launch's printed `STATE=...`
line in the same shell before the second block.

```sh
session=.cursor/skills/verify-toolroll/scripts/session.mjs
node "$session" launch --repo . --build --name web --shots "$out/session"
```

```sh
(
  trap 'node "$session" cleanup --state "$STATE"' EXIT
  node "$session" doctor --state "$STATE" &&
    node "$session" drive --state "$STATE" --feature direct-chat
)
```

Confirm cleanup even after failure. Require `doctor: ready`, `drive: ok`,
both images and zero phone overflow in `$out/session/web-report.json`. The
helper resizes after the action. Exercise the action at both sizes for touch changes.
