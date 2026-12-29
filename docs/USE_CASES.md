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
| Plan | G1 | ✓ | ✓ | ✓ | –2 | –2 | –2 | –2 |
| Research | G1 | ✓ | ✓ | ✓ | –2 | –2 | –2 | –2 |
| Build and hand off | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Correct a bad handoff | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Automatic review | ✓ | ✓ | ✓ | –3 | –3 | –3 | –3 | –3 |
| Lead with tools | ✓ | ✓ | ✓ | ✓ | –4 | –4 | ✓ | –4 |
| Direct Chat | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Stop a chat | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Continue a chat | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Queue a chat message | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Send a note during a build | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Ask and receive an answer | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Live helpers | ✓ | –5 | –5 | –5 | –5 | –5 | –5 | –5 |
| Live commands and output | ✓ | ✓ | ✓ | G6 | G7 | ✓ | ✓ | ✓ |
| Offer project tools to builds | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Offer project tools in chat | ✓ | ✓ | ✓ | G8 | ✓ | ✓ | ✓ | ✓ |
| Secret card | ✓ | ✓ | –9 | –9 | –9 | –9 | –9 | –9 |
| Pause once and recover after sign-in | ✓ | ✓ | ✓ | ✓ | ✓ | G10 | G10 | G10 |
| Wait for plan reset | ✓ | ✓ | –11 | –11 | –11 | ✓ | –11 | –11 |
| Missing or crashed at start | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Offline failure | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Record usage | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Price metered work | ✓ | ✓ | ✓ | ✓ | –12 | –12 | –12 | –12 |
| Select model | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Select effort | ✓ | ✓ | –13 | –13 | ✓ | ✓ | ✓ | ✓ |
| Share skills in chat | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Read-only investigation | G1 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Correct a plan | G1 | ✓ | ✓ | ✓ | –2 | –2 | –2 | –2 |

Other ACP includes opencode, cursor, cline, qwen, goose, copilot, kiro, amp, droid.

- **G1** On a Mac a read-only turn can ask you to sign in again while builds still work. [src/agent-fence.ts:1410](../src/agent-fence.ts#L1410)
- **–2** Builds and repairs only. Choose Claude or Codex to plan or research.
- **–3** Cannot isolate a reviewer. Choose Claude or Codex for review.
- **–4** No Lead connection. Choose a supported Lead in Settings.
- **–5** No separate helper stream is recorded. Follow the main run.
- **G6** The command finishes without showing its output. [src/live-records.ts:865](../src/live-records.ts#L865)
- **G7** The task log can omit both the command and its output. [src/live-records.ts:1094](../src/live-records.ts#L1094)
- **G8** Gemini chats started before the Antigravity check lack project tools. Check Gemini and start a new chat. [src/agent-thread/chat-tools.ts:35](../src/agent-thread/chat-tools.ts#L35)
- **–9** No private card in this chat. Use a Claude or Codex chat for secrets.
- **G10** An authentication request can fail the task without pausing it or showing a sign-in notice. [src/exhaustion.ts:57](../src/exhaustion.ts#L57)
- **–11** No plan reset reading. A failed turn follows normal failure handling.
- **–12** Usage is self-reported. No verified dollar total is shown.
- **–13** No reliable task effort setting. The selected model uses its default.
