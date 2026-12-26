---
name: mac
description: Verify native Toolroll Mac window layout, appearance and behavior with the offscreen Swift harness and focused tests.
---

# Verify the Mac app

Use the [evidence setup](../SKILL.md) on macOS with Swift 6.2 or later.
For all demo windows run `npm run screens -- --only mac --out "$out/screens"`.
For a focused review instead, choose names from the
[window harness](../../../../mac/Tests/ToolrollMacUITests/WindowRenderHarness.swift).

```sh
TOOLROLL_WINDOW_ONLY=main,chat npm run screens -- --only mac --out "$out/screens"
```

Require exit 0. Open `$out/screens/index.html` and inspect both light and dark
PNGs in `$out/screens/mac/` for each requested window. A misspelled filter can
produce zero images. [Offscreen rendering](../../../../scripts/screens/mac.mjs)
can leave Settings forms and sidebar lists blank.

For behavior, run the matching Swift test, for example
`swift test --package-path mac --filter DemoWorkspaceTests` for the
[demo workspace](../../../../mac/Tests/ToolrollMacUITests/DemoWorkspaceTests.swift).
Confirm the selected tests ran and passed. Check blank rows, keyboard focus
and shortcuts in an isolated demo window or report them as unverified.
