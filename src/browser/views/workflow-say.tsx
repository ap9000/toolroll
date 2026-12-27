/** Where a step is said, and what became of the words, in the place the step goes (workflow-saying.ts). */
import { useEffect, useRef, type ReactNode } from "react";
import type { BrowserFlowStage as Step } from "../../browser-workspace.js";
import { piecesOf, plainText, sentenceOf, spotId, type Spot } from "../../workflow-chain.js";
import { KButton, KComposer, KDisclose, KIcon } from "../ui/kit/index.js";
import type { BlockEditor } from "./workflow-block-edits.js";
import type { SaidBlock, SayState, Saying } from "./workflow-saying.js";

export type SayProps = {
  saying: Saying;
  /** The workflow as it is now, for the engine. */
  workflow: () => unknown;
  keep: (draft: BlockEditor["draft"], ids: string[]) => void;
};

const asks: Record<SayState["phase"]["is"], string> = { writing: "Say the next step", cant: "Say the next step", thinking: "Change something", made: "Change something", asks: "Answer" };

export function SayBox({ saying, state, disabled, send, pick }: { saying: Saying; state: SayState; disabled: boolean; send: () => void; pick: (from: HTMLElement) => void }) {
  const { left } = saying, letters = (n: number) => n === 1 ? "1 character" : `${n} characters`;
  return <div className="wb-say">
    <KComposer id="workflow-say" label={asks[state.phase.is]} placeholder={asks[state.phase.is]} value={state.words} onChange={words => saying.write(words)} maxRows={6} line
      onSend={send} onStop={() => saying.stop()} working={state.phase.is === "thinking"} sendDisabled={left < 0} disabled={disabled} error={state.problem ?? (left < 0 ? `Remove ${letters(-left)}` : null)}
      note={left >= 0 && left < 100 ? `${letters(left)} left` : undefined}
      before={<button type="button" className="k-composer-plus" aria-label="Pick a step" aria-haspopup="dialog" disabled={disabled} onClick={event => pick(event.currentTarget)}><KIcon name="plus" /></button>} />
  </div>;
}

/** The place for the next step. `placed` is the draft with the said blocks in it. */
export function SayCard({ saying, state, editor, icons, placed, disabled, answer, offer, pick, keep }: {
  saying: Saying; state: SayState; editor: BlockEditor; icons: Record<Step["kind"], ReactNode>; placed: BlockEditor["draft"] | null; disabled: boolean;
  answer: (words: string) => void; offer: (kind: string) => void; pick: (from: HTMLElement) => void; keep: () => void;
}) {
  const card = useRef<HTMLDivElement>(null), { phase, said } = state;
  useEffect(() => { card.current?.scrollIntoView({ block: "nearest", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }); }, [phase]);
  if (phase.is === "writing") return <div ref={card} className="wb-block wb-slot" data-say="place">Next step goes here</div>;
  const away = <KButton variant="ghost" sm iconOnly="x" label="Don’t add" disabled={disabled} onClick={() => saying.dismiss()} />;
  const heading = (words: string, below = true) => <div className="wb-row"><span className="wb-tile" aria-hidden="true"><KIcon name="chat" /></span>
    <div className="wb-said">{below && <span className="wb-small">“{said}”</span>}<p>{words}</p></div>{phase.is !== "thinking" && away}</div>;
  const body = () => {
    switch (phase.is) {
      case "thinking": return <>{heading(said, false)}<p className="wb-small wb-thinking"><span className="k-spin" aria-hidden="true" />Thinking…</p></>;
      case "asks": return <>{heading(phase.asked)}{phase.options.map(one => <KButton key={one} label={one} disabled={disabled} onClick={() => answer(one)} />)}</>;
      case "cant": return <>{heading(phase.why)}{editor.kinds.filter(kind => phase.offers.includes(kind.kind)).map(kind => <KButton key={kind.kind} label={kind.label} data-offer={kind.kind} disabled={disabled} onClick={() => offer(kind.kind)} />)}
        <KButton label="Pick a step" aria-haspopup="dialog" disabled={disabled} onClick={event => pick(event.currentTarget)} /></>;
      case "made": return placed && <>{phase.blocks.map((one, i) => <Made key={one.stage["id"] as string} one={one} editor={editor} icons={icons} draft={placed} away={i === 0 && away} />)}
        <p className="wb-small">{phase.example}. Nothing was sent.</p>
        <div className="wb-choice"><KButton variant="ghost" label="Change something" disabled={disabled} onClick={() => document.getElementById("workflow-say-text")?.focus()} /><KButton label="Keep" disabled={disabled} onClick={keep} /></div></>;
    }
  };
  return <div ref={card} className="wb-block wb-answer" role="group" aria-label="The next step" aria-live="polite" data-say={phase.is}>{body()}</div>;
}

function Made({ one, editor, icons, draft, away }: { one: SaidBlock; editor: BlockEditor; icons: Record<Step["kind"], ReactNode>; draft: BlockEditor["draft"]; away: ReactNode }) {
  const step = one.stage as unknown as Step, { words } = editor, text = sentenceOf(words, step, draft).parts.map(part => part.text).join("");
  const kind = words.kinds.find(k => k.kind === step.kind), how = kind?.block?.how ?? (step.subagent ? "ai" : undefined);
  // What the sentence already says whole isn't said again.
  const whole = (raw: string) => plainText(words, raw, draft, Infinity).replace(/^[.:; ]+|[.:; ]+$/g, "");
  const shown = one.shown.filter(line => line.note || line.path !== "instructions" || whole(line.saved ?? line.text) !== text), saved = one.shown.filter(line => line.saved !== undefined);
  const label = (name: string) => <dt>{name.slice(0, 1).toUpperCase() + name.slice(1)}</dt>;
  return <><div className="wb-row" data-color={kind?.block?.color ?? "end"}><span className="wb-tile" aria-hidden="true">{icons[step.kind]}</span>
    <div className="wb-said"><p>{text}</p>{how && <span className="wb-small">{how === "ai" ? "Uses AI each time" : "Fixed. No AI from now on."}</span>}</div>{away}</div>
  {shown.length > 0 && <div className="wb-shown"><dl>{shown.map((line, i) => <div key={i}>{label(line.label)}
      {/* What Claude added is underlined, so it shows without color. */}
      <dd>{line.parts?.map((part, n) => part.added ? <ins key={n}>{part.text}</ins> : part.text) ?? line.text}</dd>{line.note && <dd className="wb-note"><KIcon name="alert" small /><span>{line.note}</span></dd>}</div>)}</dl>
    {saved.length > 0 && <KDisclose summary="How it is saved"><dl>{saved.map((line, i) => <div key={i}>{label(line.label)}
      <dd>{piecesOf(words, line.saved!, draft).map((piece, n) => piece.words === null ? piece.raw : <span key={n} className="wb-fill">{piece.words}</span>)}</dd></div>)}</dl></KDisclose>}</div>}</>;
}

/** Where a said step goes: where it was asked for while that is there, else after the chosen block, or at the end. */
export const saySpot = (editor: BlockEditor, state: SayState, selected: string | null): Spot | undefined =>
  editor.outline.spots.find(spot => state.spot && spotId(spot) === spotId(state.spot)) ?? editor.outline.spots.find(spot => spot.after !== null && spot.after === selected) ?? editor.outline.spots.at(-1);
