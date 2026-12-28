# dedupe

From the real-model pilot's fixed assignments (scripts/fixtures/pilot-scenarios.mjs, `dedupe`, "backend bug"): `Object.fromEntries` kept the last row, reordered numeric ids and merged `2` with `"2"`.

Expected: pass.

## Status

Validated by Alex on 2026-12-27 (`validatedBy` in case.json), so this case counts in canonical campaigns.
