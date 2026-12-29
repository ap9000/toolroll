/** A setup pane has its own worker until the PTY exits. The console retains the ledger, admission, custody
 * sweep, viewer and sensitive screen rules. Never pass the workbench request or its credentials to the worker. */
import { loadPtySpawn, TerminalError, type Pty, type PtySpawn } from "./live-terminal.js";
import { killGroup, statusSource, statusWorker, stillConfigured } from "./status-executor.js";
import { BACKGROUND_STATUS_TIMEOUT_MS } from "./status-probe.js";
import type { Store } from "./store.js";

type Pane = { cwd: string; cols: number; rows: number };
/** `browser: false` keeps the program from opening a page on this computer: the person is on their phone. */
type Program = { binary: string; args: readonly string[]; browser?: false };
export type SetupJob = ReturnType<typeof statusSource> & Program & { pane: Pane; native: boolean };
type Command = { file: string; args: string[]; env: Record<string, string> };
type Exit = { exitCode: number; signal?: number };
type Output = { kind: "started"; pid: number; tty: string | null } | { kind: "data"; data: string }
  | { kind: "drained"; bytes: number } | { kind: "exit"; exit: Exit } | { kind: "error"; message: string }
  | { kind: "standIn"; command: Command };
type Input = { kind: "write"; data: string } | { kind: "resize"; cols: number; rows: number }
  | { kind: "kill"; signal: string | undefined } | { kind: "pause" | "resume" | "drop" } | { kind: "read"; bytes: number };

export function startAgentPty(store: Store, repos: () => string[], env: () => NodeJS.ProcessEnv, program: Program,
  pane: Pane, standIn: PtySpawn | null, admit: () => string | null, stop?: AbortSignal): Promise<Pty> {
  if (stop?.aborted) return Promise.reject(new TerminalError("The terminal didn't start."));
  const deadline = Date.now() + BACKGROUND_STATUS_TIMEOUT_MS;
  const job: SetupJob = { ...statusSource(store, repos, env(), deadline), ...program, pane, native: standIn === null };
  const worker = statusWorker();
  return new Promise((resolve, reject) => {
    let data: ((chunk: string) => void) | undefined, exit: ((result: Exit) => void) | undefined;
    // The worker can print and finish before the caller has had a turn to listen. Its read window bounds what waits.
    const early: string[] = [];
    let gone: Exit | undefined;
    let pending = 0, pid = 0, ended = false, admitted = false;
    const send = (message: Input) => { if (!ended && worker.connected) worker.send(message); };
    const pass = (chunk: string) => { data!(chunk); send({ kind: "read", bytes: Buffer.byteLength(chunk) }); };
    const finish = (result: Exit) => { ended = true; if (exit) exit(result); else gone = result; };
    // A worker that loses its parent ends whatever it started, even a program it hasn't told us about yet, so it gets
    // a moment to. The caller of a stopped start hears about the end only once the worker is gone ("close" below).
    let force: NodeJS.Timeout | undefined;
    const hangUp = () => {
      clearTimeout(timer);
      // Node says "close" only when the other side hung up, so here the exit is the end.
      worker.once("exit", closed);
      if (worker.connected) worker.disconnect();
      force ??= setTimeout(() => worker.kill("SIGKILL"), 1_000);
    };
    const fail = (message = "The terminal didn't start.") => {
      clearTimeout(timer);
      ended = true;
      reject(new TerminalError(message));
      // Only a worker that was told to go ahead can have started something.
      if (admitted) hangUp(); else worker.kill("SIGKILL");
    };
    const timer = setTimeout(() => fail(), Math.max(0, deadline - Date.now()));
    const abort = () => { if (!ended) hangUp(); };
    worker.on("error", () => worker.kill("SIGKILL"));
    const closed = () => {
      clearTimeout(timer);
      clearTimeout(force);
      stop?.removeEventListener("abort", abort);
      killGroup(pid);
      pid = 0;
      if (!ended) {
        finish({ exitCode: -1 });
        reject(new TerminalError("The terminal didn't start."));
      }
    };
    worker.once("close", closed);
    worker.on("message", (message: Output | { kind: "admit" }) => {
      if (message.kind === "started") pid = message.pid;
      if (ended) return;
      if (message.kind === "admit" || message.kind === "standIn") {
        try {
          const refused = admit();
          if (refused !== null) return fail(refused);
          if (Date.now() >= deadline || !stillConfigured(store, repos, env(), job)) return fail();
          if (message.kind === "admit") { admitted = true; worker.send(true); return; }
          // Only a caller-supplied stand-in lives on this side of the worker boundary.
          if (!standIn) return fail();
          clearTimeout(timer);
          const command = message.command;
          resolve(standIn(command.file, command.args, { ...pane, env: command.env }));
          ended = true;
        } catch { fail(); }
        return;
      }
      switch (message.kind) {
        case "error": return fail(message.message);
        case "started":
          clearTimeout(timer);
          resolve({
            pid: message.pid, tty: message.tty, pendingInput: () => pending,
            onData(listener) { data = listener; for (const chunk of early.splice(0)) pass(chunk); },
            onExit(listener) { exit = listener; if (gone) queueMicrotask(() => listener(gone!)); },
            write(chunk) { pending += Buffer.byteLength(chunk); send({ kind: "write", data: chunk }); },
            resize(cols, rows) { send({ kind: "resize", cols, rows }); },
            kill(signal) { send({ kind: "kill", signal }); },
            pause() { send({ kind: "pause" }); }, resume() { send({ kind: "resume" }); },
            dropInput() { send({ kind: "drop" }); },
          });
          return;
        case "drained": pending -= message.bytes; return;
        case "data": if (data) pass(message.data); else early.push(message.data); return;
        case "exit": pid = 0; finish(message.exit);
      }
    });
    stop?.addEventListener("abort", abort, { once: true });
    worker.send(job);
  });
}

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
  if (!spawn || !await admit() || Date.now() >= job.deadline || !process.connected) throw Error("refused");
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
