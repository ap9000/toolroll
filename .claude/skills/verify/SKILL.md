---
name: verify
description: Choose the smallest checks for a Toolroll change or UI review across web, Mac and iOS, or check a branch before pushing.
---

# Verify a change

Start at the checkout root. Use the request, `git status --short` and
`git diff --name-only origin/main...HEAD` to pick the affected clients.
Read each matching guide, including both Apple clients for shared Swift UI.

- [Web](web/SKILL.md) covers browser pages, including phone layouts.
- [Mac](mac/SKILL.md) covers native windows and menus.
- [iOS](ios/SKILL.md) covers the iPhone and iPad apps in Simulator.
- For other changes, follow [focused checks](../../../docs/TESTING.md) and the [testing rules](../../rules/testing.md).

## Set up evidence

Run once per candidate in the same shell as the chosen commands. Use only
disposable test data. Keep this folder uncommitted.

```sh
mkdir -p evidence && out=$(mktemp -d "$PWD/evidence/verify.XXXXXX") && printf '%s\n' "$out"
```

For a visible fix, show the same journey failing before and passing after.
For task review, open the result, inspect changes, leave feedback and
confirm one revision. Follow [docs/DESIGN.md](../../../docs/DESIGN.md) in light and dark.
Check empty, long and failed states for overlap and readable controls.
Can a newcomer see what happened and one next action without extra instructions?
Record the candidate, commands, exits, observed difference, evidence paths
and any gaps. Label demo data.

## Before a push

Run `npm run check:push` on a build host. Require exit 0 and PASS for
every selected part. To preview only, use `npm run check:push -- --plan`.
The [preview](../../../scripts/check-push.mjs) needs an existing native engine.
If missing, the Git config check can fail. The full command builds it as needed.
