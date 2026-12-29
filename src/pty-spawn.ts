/** Opening one terminal with node-pty, and nothing else: the worker that starts a sign-in (agent-pty-worker.ts) loads this
 * while its three seconds run, so it must not bring the rest of Toolroll with it. */
import { createRequire } from "node:module";

/** The slice of node-pty this module uses, so tests can stand a fake in. */
export type Pty = {
  readonly pid: number;
  /** The terminal device its processes have as their controlling terminal ("ttys012", "pts/3"); null when unknown. */
  readonly tty: string | null;
  /** Typed bytes queued for the program and not yet taken by the kernel; Infinity when it can't be measured. */
  pendingInput(): number;
  onData(listener: (data: string) => void): unknown;
  onExit(listener: (exit: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  /** Stop and start reading the program's output (flow control: the program blocks on a full terminal meanwhile). */
  pause?(): void;
  resume?(): void;
  /** Let go of typed bytes the program never read, when it is ending: they can't reach it, and writing them after the
   * terminal closes fails (EIO, EBADF) where nothing handles it. */
  dropInput?(): void;
};
export type PtySpawn = (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number }) => Pty;

/** A device path as `ps` prints it: /dev/ttys012 → ttys012, /dev/pts/3 → pts/3. */
const ttyName = (path: unknown): string | null => typeof path === "string" && /^\/dev\/(ttys\d+|pts\/\d+|tty[a-z]?\d+)$/.test(path) ? path.slice(5) : null;

/**
 * node-pty's write queue (@lydell/node-pty 1.2.0-beta.15, pinned exactly): typed input waits in its
 * `_writeStream._writeQueue` until the kernel takes it. A shape this doesn't recognise is unmeasurable: Infinity, so
 * input is refused rather than queued without bound (a test pins the shape against the installed package).
 */
export function pendingInputOf(pty: unknown): number {
  const queue = (pty as { _writeStream?: { _writeQueue?: unknown } })?._writeStream?._writeQueue;
  if (!Array.isArray(queue)) return Infinity;
  let bytes = 0;
  for (const task of queue as Array<{ buffer?: unknown; offset?: unknown }>) {
    if (!Buffer.isBuffer(task?.buffer) || typeof task.offset !== "number") return Infinity;
    bytes += task.buffer.byteLength - task.offset;
  }
  return bytes;
}

/** Empty a pinned node-pty's queue of typed bytes not yet taken by the kernel, and cancel its next retry (the same
 * shape pendingInputOf reads). False when the shape isn't the pinned one (nothing is touched then). */
export function dropPendingInput(pty: unknown): boolean {
  const stream = (pty as { _writeStream?: { _writeQueue?: unknown; _writeImmediate?: unknown } })?._writeStream;
  if (stream === undefined || !Array.isArray(stream._writeQueue)) return false;
  stream._writeQueue.length = 0;
  if (stream._writeImmediate !== undefined) {
    clearImmediate(stream._writeImmediate as NodeJS.Immediate);
    stream._writeImmediate = undefined;
  }
  return true;
}

const nativeSpawns = new WeakSet<PtySpawn>();

/** Whether a spawn is the real node-pty, not a stand-in. */
export const isNativeSpawn = (spawn: PtySpawn): boolean => nativeSpawns.has(spawn);

/** node-pty, if this install has it (an optional dependency with prebuilt binaries); null when it doesn't load. */
export function loadPtySpawn(): PtySpawn | null {
  try {
    const pty = createRequire(import.meta.url)("@lydell/node-pty") as typeof import("@lydell/node-pty");
    const spawn: PtySpawn = (file, args, options) => {
      const native = pty.spawn(file, args, { name: "xterm-256color", cwd: options.cwd, env: options.env as Record<string, string>, cols: options.cols, rows: options.rows });
      return {
        get pid() { return native.pid; },
        tty: ttyName((native as unknown as { ptsName?: unknown }).ptsName),
        pendingInput: () => pendingInputOf(native),
        onData: listener => native.onData(listener),
        onExit: listener => native.onExit(listener),
        write: data => native.write(data),
        resize: (cols, rows) => native.resize(cols, rows),
        kill: signal => native.kill(signal),
        pause: () => native.pause(),
        resume: () => native.resume(),
        dropInput: () => { dropPendingInput(native); },
      };
    };
    nativeSpawns.add(spawn);
    return spawn;
  } catch {
    return null;
  }
}
