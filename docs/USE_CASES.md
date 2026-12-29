# Agent use cases

Generated from [the table](../test/agent-use-cases.ts) by `node --import tsx -e 'import("./test/agent-use-cases.ts").then(m => process.stdout.write(m.page()))' > docs/USE_CASES.md`.

✓ works in the [offline contract](../src/agent-use-cases.slow.test.ts) for that agent and row. G marks a gap. – means not offered. Numbers refer to notes below.

OpenRouter supplies models to Codex. Gemini chats can use project tools on the next message after a local Antigravity check offers their model and the project allows it. Claude includes the Anthropic API for Lead.
The contract checks launch and reply formats. ACP agents share the recorded v1 protocol. Only a typed authentication request pauses them. Effort requires an advertised variant. Sign-in can show unknown where the agent provides no status check.
Access checks inspect the launch policy and fixture sign-ins. Tool checks cover selection and launch settings. The test runs without installed agents, OS sandbox enforcement or a live tool server.
Metered builds use reported cost or catalogue prices. Subscription use can be unpriced. ACP usage is the agent’s own report.

| Use case | claude | codex | openrouter | gemini | pi | antigravity | grok | Other ACP |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Detect and show sign-in state | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Plan | ✓ | ✓ | ✓ | ✓ | –1 | –1 | –1 | –1 |
| Research | ✓ | ✓ | ✓ | ✓ | –1 | –1 | –1 | –1 |
| Build and hand off | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Correct a bad handoff | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Automatic review | ✓ | ✓ | ✓ | –2 | –2 | –2 | –2 | –2 |
| Lead with tools | ✓ | ✓ | ✓ | ✓ | –3 | –3 | ✓ | –3 |
| Direct Chat | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Stop a chat | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Continue a chat | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Queue a chat message | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Send a note during a build | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Ask and receive an answer | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Live helpers | ✓ | –4 | –4 | –4 | –4 | –4 | –4 | –4 |
| Live commands and output | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Offer project tools to builds | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Offer project tools in chat | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Secret card | ✓ | ✓ | –5 | –5 | –5 | –5 | –5 | –5 |
| Pause once and recover after sign-in | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Wait for plan reset | ✓ | ✓ | –6 | –6 | –6 | ✓ | –6 | –6 |
| Missing or crashed at start | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Offline failure | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Record usage | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Price metered work | ✓ | ✓ | ✓ | ✓ | –7 | –7 | –7 | –7 |
| Select model | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Select effort | ✓ | ✓ | –8 | –8 | ✓ | ✓ | ✓ | ✓ |
| Share skills in chat | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Read-only investigation | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Correct a plan | ✓ | ✓ | ✓ | ✓ | –1 | –1 | –1 | –1 |

Other ACP includes opencode, cursor, cline, qwen, goose, copilot, kiro, amp, droid.

- **–1** Builds and repairs only. Choose Claude or Codex to plan or research.
- **–2** Cannot isolate a reviewer. Choose Claude or Codex for review.
- **–3** No Lead connection. Choose a supported Lead in Settings.
- **–4** No separate helper stream is recorded. Follow the main run.
- **–5** No private card in this chat. Use a Claude or Codex chat for secrets.
- **–6** No plan reset reading. A failed turn follows normal failure handling.
- **–7** Usage is self-reported. No verified dollar total is shown.
- **–8** No reliable task effort setting. The selected model uses its default.
