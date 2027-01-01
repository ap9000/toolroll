# Models

Settings → Models shows which AI tools are installed and lets you pick a model for each role from lists that stay current.

## Where the lists come from

| Provider | Source | Prices |
| --- | --- | --- |
| Claude | Anthropic models in OpenRouter's public list, mapped to the ids the Claude CLI and API use (`anthropic/claude-opus-5.6` → `claude-opus-5-6`) | OpenRouter list price |
| Codex | The Codex CLI's own list for your account (`~/.codex/models_cache.json`) | OpenRouter's `openai/…` price when listed |
| Gemini | Google text models in OpenRouter's public list | OpenRouter list price |
| OpenRouter | OpenRouter's full public list, filtered to models that support tool calling | OpenRouter list price |

The public list needs no key, and nothing about you or your projects is sent. Each check is saved in `orders.db` (schema 76), so pickers, chat pricing and notices all use the same snapshot. Saved choices keep their names even if a model disappears from the list.

## Claude versions and short names

Choose `claude-opus-5-6` or `claude-sonnet-5-6` to run version 5.6. The installed Claude CLI decides which version `opus`, `sonnet` and `haiku` run. It may be an earlier release than the newest one listed.

**Opus 5.6 requires 30-day data retention.** If your organisation uses zero data retention, choose Opus 5.5 instead. Both Opus 5.5 and Sonnet 5.5 remain available in Settings → Models and Direct Chat.

## Default agents

A Toolroll update keeps your saved choices. To adopt the current versions, select a preset and choose **Review changes**.

Planner, Builder, Reviewer and Repair set the installation defaults, the same rows as `toolroll config set <phase>`. New tasks use them. Approved tasks keep the agents they were approved with.

A few rules still apply:

- Gemini cannot review.
- Repair must use the builder's provider. When you change the builder to another provider, Repair goes back to following the builder.

## CLI updates

The page compares `claude --version`, `codex --version` and `gemini --version` with the npm registry. If a CLI is behind and was installed with `npm -g`, you'll see an **Update** button. For Claude Code from its own installer, run `claude update` in a terminal. It runs only when no task, chat turn or session is in progress, then reads the version again. Anything already running keeps the version it started with.

## Automatic checks and notices

Checks start enabled. An approver can pause them in Models → Automatic checks or run `toolroll models watch off`. While on, the service checks every 6 hours and sends one message per event through your usual channel (Telegram, Slack, Discord or Teams):

- **New model:** e.g. "Anthropic released Claude Opus 5.6 ($4 / $20 per 1M tokens). Choose it in Settings → Models." Each model is announced once. The first check only records the current list and announces nothing.
- **CLI update:** e.g. "Codex 0.156.0 is available". Each version is announced once.

Opening the Models page also refreshes the lists if the last check is more than an hour old.

### Install a staged native release when idle

Claude and Codex default to reminders. Run `toolroll models watch codex` to see the policy. Use `off` to mute update notices for that tool, or `remind` to restore them. Both revoke pending permission to install. Substitute `claude` for Claude Code.

On macOS an operator can authorize one exact same-major release. First run `toolroll models check`. The native launcher must be a direct link at `~/.local/bin/<tool>`. Stage the verified executable alongside the installed release at `~/.codex/packages/standalone/<version>/bin/codex` or `~/.local/share/claude/versions/<version>`. Obtain the target's SHA-256 independently from a trusted source. Toolroll does not download or run an installer.

```
toolroll models watch codex auto-when-idle <version> <sha256>
```

Confirm with a fresh operator password. With checks enabled, Toolroll waits at least 24 hours after approval, restarts the wait if the channel changes and switches the link only while the provider is idle. An unverified or interrupted attempt has a 24-hour cooldown and at most one retry. Success returns the tool to reminders. The private `cli-maintenance/<tool>.json` in the state folder records the versions and rollback arguments. If verification fails, inspect the current link and version before restoring the old link while idle.

## Chat

When you choose a direct-API chat model (Anthropic API or OpenRouter), spend is reserved at the live list price, rounded up to whole micro-dollars per token. If the catalog has never been fetched, the built-in price table is used instead. The chat model box suggests the live Claude and Codex lists with their prices.

Leads can read all of this with the `get_models` tool: each default agent and its configured model, CLI versions and updates, and models from the last two weeks. Changes are made on the Models page.

## Terminal

```
toolroll models status          # CLI versions, updates, new models, automatic checks
toolroll models list --provider claude|codex|gemini|openrouter
toolroll models check           # fetch the lists and check versions now
toolroll models update codex    # only while nothing is running
toolroll models watch on|off
```
