# Agent use cases

Generated from [the table](../test/agent-use-cases.ts) by `node --import tsx -e 'import("./test/agent-use-cases.ts").then(m => process.stdout.write(m.page()))' > docs/USE_CASES.md`.

✓ works in the [offline contract](../src/agent-use-cases.slow.test.ts) for that agent and row. G marks a gap. – means not offered. Numbers refer to notes below.

OpenRouter supplies models to Codex. New Gemini chats use Antigravity after its check. Existing agy chats can stay on agy. Claude includes the Anthropic API for Lead.
The contract checks launch and reply formats. ACP agents share the recorded v1 protocol. Effort requires an advertised variant. Sign-in can show unknown where the agent provides no status check.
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
| Live commands and output | ✓ | ✓ | ✓ | G5 | G6 | ✓ | ✓ | ✓ |
| Offer project tools to builds | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Offer project tools in chat | ✓ | ✓ | ✓ | G7 | ✓ | ✓ | ✓ | ✓ |
| Secret card | ✓ | ✓ | –8 | –8 | –8 | –8 | –8 | –8 |
| Pause once and recover after sign-in | ✓ | ✓ | ✓ | ✓ | ✓ | G9 | G9 | G9 |
| Wait for plan reset | ✓ | ✓ | –10 | –10 | –10 | ✓ | –10 | –10 |
| Missing or crashed at start | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Offline failure | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Record usage | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Price metered work | ✓ | ✓ | ✓ | ✓ | –11 | –11 | –11 | –11 |
| Select model | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Select effort | ✓ | ✓ | –12 | –12 | ✓ | ✓ | ✓ | ✓ |
| Share skills in chat | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Read-only investigation | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Correct a plan | ✓ | ✓ | ✓ | ✓ | –1 | –1 | –1 | –1 |

Other ACP includes opencode, cursor, cline, qwen, goose, copilot, kiro, amp, droid.

- **–1** Builds and repairs only. Choose Claude or Codex to plan or research.
- **–2** Cannot isolate a reviewer. Choose Claude or Codex for review.
- **–3** No Lead connection. Choose a supported Lead in Settings.
- **–4** No separate helper stream is recorded. Follow the main run.
- **G5** The command finishes without showing its output. [src/live-records.ts:865](../src/live-records.ts#L865)
- **G6** The task log can omit both the command and its output. [src/live-records.ts:1094](../src/live-records.ts#L1094)
- **G7** Gemini chats started before the Antigravity check lack project tools. Check Gemini and start a new chat. [src/agent-thread/chat-tools.ts:35](../src/agent-thread/chat-tools.ts#L35)
- **–8** No private card in this chat. Use a Claude or Codex chat for secrets.
- **G9** An authentication request can fail the task without pausing it or showing a sign-in notice. [src/exhaustion.ts:57](../src/exhaustion.ts#L57)
- **–10** No plan reset reading. A failed turn follows normal failure handling.
- **–11** Usage is self-reported. No verified dollar total is shown.
- **–12** No reliable task effort setting. The selected model uses its default.
