# Skill: `/release`

Inspect the current read-only status of a Toolroll release and return the console link if a release is waiting for the user's approval.

## Inputs

- `task` (optional): specific release task ID. Omit to inspect the newest recorded release.

## Validation

- If `task` is provided, verify it is a valid task ID (at most 64 characters, no whitespace or control characters).
- Only `release status` is permitted. Never run any other `release` subcommand.

## Commands

Read release steps and current state:

```bash
toolroll release status --as grok --json
toolroll release status <task> --as grok --json
```

Check whether a release is waiting for person approval (to get its exact console link):

```bash
toolroll needs --as grok --json
```

## Output Format

Parse the `release status` JSON envelope (`task`, `release.version`, `release.tag`, `release.pr`, `release.steps`, `release.stopped`, `release.building`):

- If `ok` is `false` with `reason: "no-release"`: report `No release has recorded steps yet.`
- Otherwise, report:
  - **Release**: version, tag, pull request number (if present), and task ID.
  - **Steps**: one concise line per step (`step`, `state`, elapsed `seconds`, and `detail` if present).
  - **Stopped / Building**: highlight `stopped.step` and `stopped.message` if stopped, or active build number if building.
- From `needs --as grok --json`, filter items where `group === "release"`. If any exist, display each item's exact console approval link (`url` or `href`) and tell the user to open it on Mac, web, or phone to approve.

## Approval Boundaries

- Strictly read-only.
- **Never run `toolroll release <version>`, `toolroll release prepare`, `toolroll release approve`, `toolroll release carry`, `toolroll release revoke`, `toolroll release nightly`, `toolroll release auto-approve`, `toolroll release publish-ok`, or `toolroll publish`.**
- Release approval requires a live person action (passkey/console ceremony) by the user.
