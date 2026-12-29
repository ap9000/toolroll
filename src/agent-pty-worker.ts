import type { Command, Input, Output, SetupJob } from "./agent-pty.js";
import { loadPtySpawn } from "./pty-spawn.js";
import { killGroup } from "./status-executor.js";

/** The deadline ended this start, not anything wrong with the program. */
export class Late extends Error {}

/** Worker side. Keep both directions bounded across the worker hop. Input counts until the native write queue
 * drains. Pause reads while a window of output is in transit, independently of viewer flow control. */
export async function runAgentPty(job: SetupJob, command: Command, admit: () => Promise<boolean>): Promise<void> {
  // The console may already have hung up. Without a listener that is an uncaught error, which would end this worker
  // before it could end the program it just started.
  const send = (message: Output) => process.send?.(message, () => {});
  if (!job.native) {
    send({ kind: "standIn", command });
    process.disconnect?.();
    return;
  }
  const spawn = loadPtySpawn();
  if (!spawn) throw Error("refused");
  const admitted = await admit();
  if (Date.now() >= job.deadline) throw new Late(); // wall-clock: the console's deadline, read in another process
  if (!admitted || !process.connected) throw Error("refused");
  const pty = spawn(command.file, command.args, { ...job.pane, env: command.env });
  // For its first moments a program doesn't lead its group yet, so end it by its own number first. It is still this
  // worker's child, so that number can't be anyone else's.
  process.once("disconnect", () => {
    if (!live) return;
    try { process.kill(pty.pid, "SIGKILL"); } catch { /* already gone */ }
    killGroup(pty.pid);
  });
  let live = true;
  send({ kind: "started", pid: pty.pid, tty: pty.tty });
  let pending = 0, inTransit = 0, paused = false;
  let drain: NodeJS.Timeout | undefined;
  const acknowledge = () => {
    if (pty.pendingInput() > 0) { drain = setTimeout(acknowledge, 10); return; }
    drain = undefined;
    send({ kind: "drained", bytes: pending });
    pending = 0;
  };
  const window = 64 * 1024;
  pty.onData(data => {
    inTransit += Buffer.byteLength(data);
    if (inTransit >= window) pty.pause?.();
    send({ kind: "data", data });
  });
  pty.onExit(exit => {
    live = false;
    clearTimeout(drain);
    pty.dropInput?.();
    send({ kind: "exit", exit });
    process.disconnect?.();
  });
  process.on("message", (message: Input) => {
    switch (message.kind) {
      case "write":
        pending += Buffer.byteLength(message.data);
        pty.write(message.data);
        if (!drain) acknowledge();
        return;
      case "resize": pty.resize(message.cols, message.rows); return;
      case "kill": pty.kill(message.signal); return;
      case "drop": pty.dropInput?.(); return;
      case "pause": paused = true; pty.pause?.(); return;
      case "resume": paused = false; break;
      case "read": inTransit -= message.bytes; break;
    }
    if (!paused && inTransit < window) pty.resume?.();
  });
}
