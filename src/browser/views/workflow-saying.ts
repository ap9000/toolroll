/** Saying a step: the words, and where their answer stands (src/workflow-try.ts answers them). Nothing here changes the
 * workflow. Keep does, in the editor. */
import type { Spot } from "../../workflow-chain.js";
import type { SaidReply } from "../../workflow-try.js";

export type SaidBlock = Extract<SaidReply, { state: "blocks" }>["blocks"][number];
type Phase = { is: "writing" } | { is: "thinking" } | { is: "made"; blocks: SaidBlock[]; example: string } | { is: "asks"; asked: string; options: string[] } | { is: "cant"; why: string; offers: string[] };
/** `spot`: where the block goes, fixed once its words are sent. `said`: what was sent last. */
export type SayState = { words: string; said: string; phase: Phase; problem: string | null; spot: Spot | null };
/** A refusal in the engine's words, and what it is about. Anything else thrown is a lost connection. */
export class SayRefused extends Error { constructor(readonly path: string, said: string) { super(said); } }

const LONGEST = 1_000, LOST_READS = 20;
const writing: Phase = { is: "writing" };
export const silent: SayState = { words: "", said: "", phase: writing, problem: null, spot: null };

type Engine = {
  post: (asked: Record<string, unknown>) => Promise<SaidReply>;
  /** Someone else saved the workflow meanwhile. Whether their version could be read. */
  stale: () => Promise<boolean>;
  pause: () => Promise<void>;
};

export class Saying {
  state = silent;
  /** Blocks kept from here that no request has been through. */
  readonly untried = new Set<string>();
  private earlier: string | undefined;
  /** Only the newest turn may answer. */
  private turn = 0;
  private before: Pick<SayState, "phase" | "said"> = silent;
  private readonly told = new Set<() => void>();
  constructor(private readonly engine: Engine) {}

  readonly subscribe = (tell: () => void) => { this.told.add(tell); return () => { this.told.delete(tell); }; };
  readonly now = () => this.state;
  private put(next: Partial<SayState>) { this.state = { ...this.state, ...next }; for (const tell of this.told) tell(); }

  get left() { return LONGEST - this.state.words.trim().length; }
  get canSend() { return this.state.words.trim() !== "" && this.left >= 0 && this.state.phase.is !== "thinking"; }
  /** Something that would be lost on leaving. */
  get holds() { return this.state.phase.is !== "writing" || this.state.words.trim() !== ""; }

  write(words: string) { this.put({ words, problem: null }); }

  /** `workflow` is asked for when it is sent: the draft as it is then. */
  async send(at: Spot, workflow: () => unknown): Promise<void> {
    if (!this.canSend) return;
    const mine = ++this.turn, { phase, said, words } = this.state, goesOn = phase.is === "made" || phase.is === "asks";
    this.before = { phase, said };
    if (!goesOn) this.earlier = undefined;
    const spot = goesOn ? this.state.spot ?? at : at, sent = words.trim();
    this.put({ words: "", said: sent, phase: { is: "thinking" }, problem: null, spot });
    try {
      let reply = await this.engine.post({ workflow: workflow(), said: sent, after: spot.after, link: spot.link, ...this.earlier && { earlier: this.earlier } });
      for (let lost = 0; mine === this.turn && reply.state === "working";) {
        await this.engine.pause();
        if (mine !== this.turn) break;
        try { reply = await this.engine.post({ id: reply.id }); lost = 0; }
        catch (error) { if (error instanceof SayRefused || ++lost > LOST_READS) throw error; }
      }
      if (mine !== this.turn) {
        if (reply.state === "working") await this.engine.post({ id: reply.id, stop: true }).catch(() => undefined);
        return;
      }
      this.earlier = reply.id;
      if (reply.state === "blocks") this.put({ phase: { is: "made", blocks: reply.blocks, example: reply.example } });
      else if (reply.state === "question") this.put({ phase: { is: "asks", asked: reply.said, options: reply.options } });
      else if (reply.state === "cant") this.refuse(reply.said, reply.offers);
    } catch (error) {
      if (mine !== this.turn) return;
      this.back();
      if (!(error instanceof SayRefused)) return this.put({ problem: "Couldn’t reach Toolroll. Your words are still here." });
      if (error.path === "earlier") { this.earlier = undefined; this.put({ phase: writing }); }
      if (error.path !== "revision") return this.put({ problem: error.message });
      const read = await this.engine.stale();
      if (mine === this.turn) this.put({ problem: read ? "Someone else changed this workflow. Their changes are here now. Send it again." : "Someone else changed this workflow. Try again." });
    }
  }

  /** It can't be done, or not here any more. Its words go back in the box. */
  refuse(why: string, offers: string[] = []) { this.put({ phase: { is: "cant", why, offers }, words: this.state.words.trim() ? this.state.words : this.state.said }); }

  private back() { this.put({ ...this.before, words: this.state.words.trim() ? this.state.words : this.state.said }); }

  /** Ends the turn and puts its words back in the box. */
  stop() { if (this.state.phase.is === "thinking") { this.turn++; this.back(); } }

  /** Lets go of the answer. What is in the box stays. */
  dismiss() { this.turn++; this.earlier = undefined; this.put({ ...silent, words: this.state.words }); }

  reset() { this.dismiss(); this.put(silent); }
}
