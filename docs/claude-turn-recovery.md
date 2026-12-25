# Claude turn recovery

## What already survives

- **Direct Chat** saves the request and turn together with any spending reservation. A repeated request ID finds that turn. The detached wrapper owns Claude, its pipes and its tools. On reconnect or restart the host checks both process identities and follows the same log from the saved byte offset. It rebuilds the timeline and background work from the prefix. The thread holds the session ID for the next message (`src/agent-thread/direct-host.ts`, `chat-turn.ts`, `chat-spend.ts`).
- **Terminal** uses that same Claude session. Its transcript follower catches up after restart and reports unfinished answers (`src/session-view.ts`, `reconcileAfterRestart`).
- **Task runs** record a session ID and adopt the live or exited run host from its event cursor (`src/invoke.ts`, `src/run-host.ts`). Builder checkpoints save milestone progress. The builder already resumes eligible sessions for handoff and repair (`src/builder.ts`). A milestone doesn't establish which tools ran or what Claude charged.

## Gap in Direct Chat

The host could save the log offset before the session ID, lose a message boundary on restart, or settle a dead process before reaching the end of a long log. Partial text or a tool event alone could count as success and release queued work.

Recover by following the original log through the last available result. A Claude session ID lets a **new** message continue the conversation. The launch path sends a user frame even with `--resume` (`src/agent-thread/chat-turn.ts`). It has no receipt that makes resending a lost request or an unconfirmed tool safe. If Claude is gone without a final result, keep the partial reply, files and existing spending reservation, show the interruption and wait for the person. Never launch a replacement prompt during recovery.

Queued messages have another crash window. A batch gets one turn ID, and the queue files used to record its individual request IDs only after launch. The host now records each ID against the thread and turn sequence in `service_cursor` when admitting the turn. An unstarted launch releases those records. A conversation rewind removes records for discarded turns before their sequence numbers can be reused. A restored queue omits messages already carried by a saved turn.

The scripted **Direct Chat live turn** journey checks that a missing result leaves the edit and partial answer visible after reload. The next message uses the same session and finds one edit. The spending tests cover the crash windows with a reopened database.
