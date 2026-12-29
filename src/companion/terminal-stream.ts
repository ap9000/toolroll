import { LIMITS } from "./relay-core.js";
import { randomBytes } from "node:crypto";
import { PHONE_QUEUE_BYTES, type StartReservation, type TerminalHost, type TerminalViewer, type WriterState } from "../live-terminal.js";
import { FrameType, INITIAL_STREAM_CREDIT, TerminalTag as Tag, terminalInput, TokenBucket, type CompanionFrame } from "./framing.js";

/** The relay already saw the encrypted frame. Count even rejected input, plus
 * credits and unrelated traffic. Keep the device's budget through a reconnect. */
export class TerminalRelayBudget {
  private frames: TokenBucket;
  private bytes: TokenBucket;
  private typing: TokenBucket;
  constructor(now: number) {
    const { framesPerMin, framesBurst, bytesPerMin, bytesBurst } = LIMITS.phoneUp;
    this.frames = new TokenBucket(framesPerMin, framesBurst, now);
    this.bytes = new TokenBucket(bytesPerMin, bytesBurst, now);
    this.typing = new TokenBucket(360, 12, now);
  }

  take(frame: CompanionFrame, now: number) {
    // Header and Noise authentication tag are part of the hosted payload.
    if (!this.frames.take(1, now) || !this.bytes.take(frame.payload.length + 13 + 16, now)) return "exhausted";
    if (frame.type === FrameType.TERM_IN && frame.payload[0] !== 3 &&
        (this.frames.available(now) < 12 || this.bytes.available(now) < 4096 || !this.typing.take(1, now))) return "slow";
    return "ok";
  }
}

export type TerminalSink = {
  now(): number;
  backlog(): number;
  wake(): void;
  abort(code: string): void;
  retain?: boolean;
  subscribe?(check: () => void): () => void;
};
type Pending = { tag: number; payload: Buffer; sent?: () => void };
export type Authority = { operation: string; typed?(): void; valid(): boolean; audit(outcome: string, epoch: number): void };
type Lease = Authority & {
  epoch: number; hard: number; idle: number; last: number; grid: boolean; timer?: NodeJS.Timeout;
  monotonicHard: number; monotonicIdle: number;
};

export class TerminalStream {
  private readonly nonce = randomBytes(16);
  readonly attachment = this.nonce.toString("hex");
  private readonly queue: Pending[] = [];
  private readonly rate: TokenBucket;
  private bytes = 0;
  private credit = INITIAL_STREAM_CREDIT;
  private out = 0;
  private next = 1;
  private unacked = 0;
  private lastGrid = 0;
  private unackedBytes = 0;
  private replayed = false;
  private ready = false;
  private ended = false;
  private closed = false;
  private unsubscribe: (() => void) | undefined;
  private detach: (() => void) | undefined;
  private lease: Lease | undefined;
  private readonly viewer: TerminalViewer;
  lastCredit: number;
  private lastOutput = -Infinity;
  private batch: NodeJS.Timeout | undefined;
  private batchBytes = 0;
  private parts: Buffer[] = [];

  constructor(private host: TerminalHost, readonly id: string, private sink: TerminalSink,
    private visible: () => boolean, private initial?: { ticket: StartReservation; authority: Authority }) {
    this.lastCredit = sink.now();
    this.rate = new TokenBucket(256 * 1024 * 60, 256 * 1024, this.lastCredit);
    this.viewer = {
      overflow: () => this.fail("overflow"),
      backlog: () => this.closed ? 0 : Math.min(PHONE_QUEUE_BYTES, this.sink.backlog()),
      passive: {
        ...(initial ? { reservation: initial.ticket } : {}),
        failed: () => this.fail("snapshot_failed"),
        replay: (grid, screen, shortened, ended, writer) => {
          if (!this.check()) return;
          this.record(Tag.meta, { attachment: this.attachment, terminal: id, ...grid, shortened });
          if (screen) this.chunks(Tag.snapshot, Buffer.from(screen, "utf8"));
          this.record(Tag.ready, { ended });
          this.presence(writer, false, () => { this.ready = true; });
        },
        caughtUp: () => { this.replayed = true; this.sink.wake(); },
        grid: grid => this.record(Tag.grid, grid),
      },
      output: data => this.output(data),
      control: m => {
        if (this.closed || this.ended) return;
        if (m.t === "control") {
          if (m.role !== "controller") this.invalidate("displaced");
          this.presence({ epoch: m.epoch, identity: m.controller }, m.role === "controller");
        } else if (m.t === "exit") {
          this.invalidate("ended");
          this.ended = true;
          this.record(Tag.exit, { code: m.code, signal: m.signal });
        }
      },
    };
  }

  attach() {
    const detach = this.host.attach(this.id, this.viewer);
    if (this.closed) detach();
    else {
      if (this.ended && this.sink.retain) detach();
      else this.detach = detach;
      this.unsubscribe = this.sink.subscribe?.(() => { this.check(); });
    }
  }

  get pending() { return this.queue.length > 0 || this.batchBytes > 0; }
  get liveEdge() { return this.ready && this.replayed && !this.pending && !this.ended && !this.closed; }
  private get deadline() { return this.lease ? Math.min(this.lease.hard, this.lease.idle) : null; }

  check(): boolean {
    if (this.closed) return false;
    try {
      if (!this.visible()) return this.fail("not_found");
      if (this.bytes + this.batchBytes + this.sink.backlog() > PHONE_QUEUE_BYTES) return this.fail("overflow");
      if (this.lease) {
        const now = this.sink.now();
        if (!this.lease.valid()) return this.fail("not_found");
        if (!Number.isSafeInteger(now) || now < this.lease.last || now >= this.deadline! ||
            performance.now() >= Math.min(this.lease.monotonicHard, this.lease.monotonicIdle)) this.release("expired");
        else this.lease.last = now;
      }
      return !this.closed;
    } catch { return this.fail("not_found"); }
  }

  private invalidate(reason: string) {
    const grant = this.lease;
    if (!grant) return;
    this.lease = undefined;
    clearTimeout(grant.timer);
    try { grant.audit(reason, grant.epoch); } catch { /* loss of audit cannot keep a writer */ }
  }

  release(reason: string) {
    this.initial = undefined;
    this.invalidate(reason);
    this.host.releaseControl(this.id, this.viewer);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe?.();
    clearTimeout(this.batch);
    this.parts = [];
    this.queue.length = 0;
    this.release("detached");
    this.detach?.();
  }

  private fail(code: string): false {
    if (!this.closed) { this.close(); this.sink.abort(code); }
    return false;
  }

  private schedule(lease: Lease) {
    clearTimeout(lease.timer);
    lease.timer = setTimeout(() => {
      if (this.lease === lease && this.check() && this.lease === lease) this.schedule(lease);
    }, Math.max(1, Math.min(this.deadline! - this.sink.now(), Math.min(lease.monotonicHard, lease.monotonicIdle) - performance.now())));
    lease.timer.unref();
  }

  grant(authority: Authority, writer: WriterState, ticket?: StartReservation) {
    const now = this.sink.now();
    if (!this.liveEdge || this.lease || !this.check() || !authority.valid() || !Number.isSafeInteger(now)) return false;
    const mono = performance.now();
    const grant = { ...authority, epoch: writer.epoch + 1, hard: now + 300_000, idle: now + 60_000, last: now, grid: false,
      monotonicHard: mono + 300_000, monotonicIdle: mono + 60_000 };
    this.lease = grant;
    if (!this.host.claim(this.id, this.viewer, writer, ticket) || this.lease !== grant) {
      this.invalidate("refused");
      return false;
    }
    if (ticket) {
      try { grant.audit("redeemed", grant.epoch); } catch { this.release("failed"); return false; }
    }
    this.schedule(grant);
    return true;
  }

  input(frame: CompanionFrame) {
    if (!this.check()) return;
    const lease = this.lease;
    const input = lease && terminalInput(frame, this.nonce, lease.epoch, this.next);
    if (!lease || !input || !this.ready || !this.host.writerLive(this.id, this.viewer, lease.epoch)) return this.fail("input_stopped");
    this.next++;
    if (input.kind === 3) { this.release("released"); return; }
    const bytes = frame.payload.length - 25;
    const now = this.sink.now();
    if (this.unacked >= 16 || this.unackedBytes + bytes > 32 * 1024 || !this.rate.take(bytes, now))
      return this.fail("input_stopped");
    try {
      if (input.kind === 2) {
        lease.grid = false;
        this.lastGrid = frame.seq;
        if (!this.host.resize(this.id, input.cols, input.rows)) return this.fail("grid_changed");
      } else {
        if (!lease.grid) return this.fail("grid_changed");
        if (!this.host.input(this.id, input.text)) {
          this.release("input-full");
          this.record(Tag.inputFull, {});
          return;
        }
        lease.typed?.();
        lease.idle = now + 60_000;
        lease.monotonicIdle = performance.now() + 60_000;
        this.schedule(lease);
      }
      this.unacked++;
      this.unackedBytes += bytes;
      this.record(Tag.ack, { seq: frame.seq, epoch: lease.epoch, deadline: this.deadline }, () => {
        this.unacked--;
        this.unackedBytes -= bytes;
        if (input.kind === 2 && this.lastGrid === frame.seq) lease.grid = true;
      });
    } catch { this.fail("input_stopped"); }
  }

  private presence(writer: WriterState, mine: boolean, sent?: () => void) {
    this.record(Tag.control, { role: mine ? "controller" : "observer", owner: mine ? "self" : writer.identity ? "other" : null,
      epoch: writer.epoch, deadline: mine ? this.deadline : null }, sent);
  }

  private output(data: Buffer) {
    if (this.closed || this.ended || !data.length || !this.check()) return;
    if (this.bytes + this.batchBytes + data.length + this.sink.backlog() > PHONE_QUEUE_BYTES) return this.fail("overflow");
    const now = this.sink.now();
    if (now - this.lastOutput >= 4 || this.batchBytes + data.length >= 16384) {
      this.flush();
      this.chunks(Tag.data, data);
    } else {
      this.parts.push(data);
      this.batchBytes += data.length;
      this.batch ??= setTimeout(() => this.flush(), 4);
    }
    this.lastOutput = now;
  }

  private flush() {
    clearTimeout(this.batch);
    this.batch = undefined;
    if (!this.batchBytes || this.closed) return;
    const data = Buffer.concat(this.parts, this.batchBytes);
    this.parts = [];
    this.batchBytes = 0;
    this.chunks(Tag.data, data);
  }

  private chunks(tag: number, bytes: Buffer) {
    for (let i = 0; i < bytes.length && !this.closed; i += 16384) this.push(tag, bytes.subarray(i, i + 16384));
  }

  private record(tag: number, body: object, sent?: () => void) {
    this.flush();
    this.push(tag, Buffer.from(JSON.stringify(body)), sent);
  }

  private push(tag: number, data: Buffer, sent?: () => void) {
    if (this.closed) return;
    if (!this.pending) this.lastCredit = this.sink.now();
    this.bytes += data.length + 14;
    if (this.bytes + this.sink.backlog() > PHONE_QUEUE_BYTES) { this.fail("overflow"); return; }
    const payload = Buffer.allocUnsafe(data.length + 1);
    payload[0] = tag;
    data.copy(payload, 1);
    this.queue.push({ tag, payload, ...(sent ? { sent } : {}) });
    this.sink.wake();
  }

  creditBy(n: number) {
    if (n !== 8 || this.credit + n > INITIAL_STREAM_CREDIT) return this.fail("invalid_credit");
    this.credit += n;
    this.lastCredit = this.sink.now();
    this.sink.wake();
  }

  private pumping = false;
  pump(streamId: number, allow: (bytes: number) => boolean, emit: (frame: CompanionFrame) => boolean) {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length && this.credit > 0 && this.check()) {
        const item = this.queue[0]!;
        if (this.out >= 0xffff_fffe) return this.fail("overflow");
        if (!allow(13 + item.payload.length + (item.tag === Tag.exit ? 13 : 0))) return;
        if (!this.check()) return;
        this.queue.shift();
        this.bytes -= item.payload.length + 13;
        this.credit--;
        if (!emit({ type: FrameType.CHUNK, streamId, seq: this.out++, payload: item.payload })) return;
        item.sent?.();
        if (item.tag === Tag.exit) {
          // A phone retaining scrollback keeps only the authorization
          // subscription until CANCEL or refusal. Other clients get END.
          if (this.sink.retain) {
            this.initial = undefined;
            this.detach?.();
            this.detach = undefined;
            return;
          }
          if (this.check()) emit({ type: FrameType.END, streamId, seq: this.out++, payload: Buffer.alloc(0) });
          this.close();
          return;
        }
      }
      if (this.initial && this.liveEdge) {
        const { ticket, authority } = this.initial;
        this.initial = undefined;
        this.grant(authority, { epoch: 1, identity: null }, ticket);
      }
    } catch { this.fail("not_found"); }
    finally { this.pumping = false; }
    if (!this.closed && this.queue.length && this.credit) this.sink.wake();
  }
}
