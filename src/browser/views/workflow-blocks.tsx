/** A workflow as a chain of blocks: what starts it, then each block with one plain sentence, joined by what it hands on.
 * The words in a sentence that can be changed are buttons. Side by side where there is room, one below the other on a phone.
 * Opened only for editing, with its own stylesheet (scripts/browser-build.mjs). */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import type { BrowserFlowStage as Step } from "../../browser-workspace.js";
import { chosenIs, fillInsAt, firstBegins, get, isFilled, plainText, set, spotId, targetOf, type Chain, type ChainField, type Link, type Spot } from "../../workflow-chain.js";
import { createLazyStyleLoader } from "../lazy-style.js";
import { KButton, KIcon, KInput, KSelect, KSwitchInput, KTextarea } from "../ui/kit/index.js";
import { cn } from "../ui/index.js";
import type { BlockEditor } from "./workflow-block-edits.js";
import { SayBox, SayCard, saySpot, type SayProps } from "./workflow-say.js";
import { silent } from "./workflow-saying.js";
export { Saying, SayRefused } from "./workflow-saying.js";
export { addStep, blockEditor } from "./workflow-block-edits.js";
export { mergeDrafts } from "./workflow-merge.js";

declare const __SO_WORKFLOW_BLOCKS_CSS__: string | undefined;
export const ensureStyles = createLazyStyleLoader(() => typeof __SO_WORKFLOW_BLOCKS_CSS__ === "string" ? __SO_WORKFLOW_BLOCKS_CSS__ : "", 3000);

type Props = {
  editor: BlockEditor; icons: Record<Step["kind"], ReactNode>; selected: string | null; disabled: boolean;
  select: (id: string) => void;
  /** A word that can be changed, and the button it is. */
  word: (step: Step, path: string, from: HTMLElement) => void;
  add: (spot: Spot, from: HTMLElement) => void;
  /** Moves it to a place, or one place up or down. */
  move: (step: Step, to: Spot | -1 | 1) => void;
  remove: (id: string) => void;
  /** Where the next step is said, when the engine takes words. */
  say?: SayProps | undefined;
};

const noSay = { subscribe: () => () => undefined, now: () => silent };

/** A setting that is changed right at its word. A list and a time limit need the block's own settings. */
export const wordField = (editor: BlockEditor, step: Step, path: string): ChainField | undefined => path === "title"
  ? { path, label: "Name", input: "text", max: 60 }
  : editor.words.kinds.find(k => k.kind === step.kind)?.fields.find(f => f.path === path && !["list", "limit"].includes(f.input) && (!f.when || f.when.is.includes(get(step, f.when.path))));

export default function WorkflowBlocks({ editor, icons, selected, disabled, select, word, add, move, remove, say }: Props) {
  const { words, draft, outline, find, nameOf, kinds } = editor, hint = useId(), root = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ step: Step; places: Set<string>; over?: string } | null>(null);
  // A moved block can be drawn in another chain. Focus goes along.
  const follow = useRef<string | null>(null);
  useLayoutEffect(() => {
    const id = follow.current;
    follow.current = null;
    if (id) root.current?.querySelector<HTMLElement>(`[data-edit-step="${CSS.escape(id)}"]`)?.focus();
  }, [draft]);
  const saying = say?.saying, state = useSyncExternalStore(saying?.subscribe ?? noSay.subscribe, saying?.now ?? noSay.now, noSay.now), [inBox, setInBox] = useState(false);
  const spot = say && saySpot(editor, state, selected), { phase } = state;
  // An answer belongs where it was asked for. Once that is gone it is refused, not put somewhere else.
  const lost = (phase.is === "made" || phase.is === "asks") && !!state.spot && !outline.spots.some(one => spotId(one) === spotId(state.spot!));
  const placed = useMemo(() => phase.is === "made" && spot && !lost ? editor.placing(phase.blocks.map(one => one.stage), spot) : null, [editor, phase, spot, lost]);
  // A block is only shown to keep where it can be kept, also when the workflow changes around it.
  const gone = lost ? "Its place in the workflow is gone. Say it again." : placed && "refused" in placed ? placed.refused : null;
  useEffect(() => { if (gone) saying?.refuse(gone); }, [gone]);
  const send = () => { if (say && spot) void say.saying.send(spot, say.workflow); };
  const pick = (from: HTMLElement) => { if (spot) add(spot, from); };
  const keep = (next: BlockEditor["draft"], ids: string[]) => {
    for (const id of ids) saying!.untried.add(id);
    saying!.reset();
    follow.current = ids.at(-1)!;
    say!.keep(next, ids);
  };
  /** Nothing did it as said, so this kind gets the words to work from. */
  const offer = (name: string) => {
    const kind = kinds.find(one => one.kind === name)!;
    let n = 1;
    while (find(`said-${n}`)) n++;
    const stage = { ...kind.defaults, id: `said-${n}`, kind: name, title: kind.label, instructions: state.said }, fits = spot && editor.placing([stage], spot);
    if (fits && "draft" in fits) keep(fits.draft, [stage.id]); else if (fits) saying!.refuse(fits.refused);
  };
  /** What became of the words, in the place the step goes. */
  const slot = (at: Spot | null) => saying && spot && at && spotId(at) === spotId(spot) && (phase.is !== "writing" || inBox || state.words.trim() !== "")
    ? <SayCard saying={saying} state={state} editor={editor} icons={icons} placed={placed && "draft" in placed ? placed.draft : null} disabled={disabled} offer={offer} pick={pick}
      answer={words => { saying.write(words); send(); }} keep={() => { if (placed && "draft" in placed && phase.is === "made") keep(placed.draft, phase.blocks.map(one => String(one.stage["id"]))); }} /> : null;
  const keys = (event: KeyboardEvent, step: Step) => {
    const by = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    const all = [...root.current!.querySelectorAll<HTMLElement>("[data-edit-step]")], here = all.indexOf(event.currentTarget as HTMLElement);
    if ((event.key === "Delete" || event.key === "Backspace") && !disabled) {
      event.preventDefault();
      remove(step.id);
      requestAnimationFrame(() => { if (document.activeElement === document.body) (all[here + 1] ?? all[here - 1])?.focus(); });
    }
    if (by === 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    if (event.altKey) { if (!disabled) { follow.current = step.id; move(step, by); } return; }
    all[here + by]?.focus();
  };
  /** A place a dragged block can land, right under what it follows. */
  const landing = (spot: Spot | null) => !spot || !drag?.places.has(spotId(spot)) ? {} : {
    "data-over": drag.over === spotId(spot) || undefined,
    onDragOver: (event: DragEvent) => { event.preventDefault(); event.stopPropagation(); if (drag.over !== spotId(spot)) setDrag({ ...drag, over: spotId(spot) }); },
    onDrop: (event: DragEvent) => { event.preventDefault(); event.stopPropagation(); setDrag(null); move(drag.step, spot); },
  };
  // Not a button element: that never breaks across lines, and these are words in a sentence.
  const parts = (step: Step, said: readonly { text: string; path?: string }[]) => said.map((part, i) => part.path === undefined || disabled ? <span key={i}>{part.text}</span>
    : <span key={i} role="button" tabIndex={0} className="wb-word" data-word={part.path} aria-label={`${part.text}. Change this`} onClick={event => word(step, part.path!, event.currentTarget)}
      onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); word(step, part.path!, event.currentTarget); } }}>{part.text}</span>);
  const joint = (spot: Spot | null, gives: string | null, more: boolean) => !spot ? null : <div className="wb-joint">
    {gives !== null && <span className="wb-gives" aria-hidden="true">↓ {gives}</span>}
    {more && !disabled && <button type="button" className="wb-insert" aria-label={`Add step here, ${spot.label.toLowerCase()}`} onClick={event => add(spot, event.currentTarget)}><KIcon name="plus" small /></button>}
  </div>;

  const marks = (id: string, how?: string) => [how === "ai" ? "Uses AI" : how === "fixed" ? "Fixed" : "", saying?.untried.has(id) ? "Not tried yet" : ""].filter(Boolean);
  const block = (link: Link, last: boolean) => {
    const step = find(link.id)!, kind = words.kinds.find(k => k.kind === step.kind), said = editor.sentence(step), notes = outline.notes.get(step.id) ?? [];
    const how = kind?.block?.how ?? (step.subagent ? "ai" : undefined), name = said.name;
    const spoken = [name, said.parts.map(one => one.text).join(""), ...link.asides.map(one => `${one.label}, ${one.back ? "goes back to" : "goes to"} ${nameOf(find(one.to)!)}`),
      ...link.begins.map(one => "Also starts here: " + one), ...notes, ...marks(step.id, how), said.gives && "Hands on: " + said.gives].filter(Boolean).join(". ");
    return <li key={link.id} className="wb-item" {...landing(link.spot)}>
      <div className={cn("wb-block", notes.length > 0 && "wrong")} data-block={step.id} data-selected={selected === step.id || undefined} data-color={kind?.block?.color ?? "end"}
        draggable={!disabled && editor.canMove(step)} onDragEnd={() => setDrag(null)}
        onDragStart={event => { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", nameOf(step)); setDrag({ step, places: new Set(editor.placesOf(step).map(spotId)) }); }}>
        <button type="button" className="wb-open" data-edit-step={step.id} aria-pressed={selected === step.id} aria-label={spoken} {...!disabled && { "aria-describedby": hint }}
          onClick={() => select(step.id)} onKeyDown={event => keys(event, step)} />
        <span className="wb-tile" aria-hidden="true">{icons[step.kind]}</span>
        <div className="wb-said">
          {link.begins.map(one => <span key={one} className="wb-small">Also starts here: {one}</span>)}
          {name && <span className="wb-small">{name}</span>}
          <p>{parts(step, said.parts)}</p>
          {link.asides.map(one => <p key={one.path} className="wb-small">{one.label}, {one.back ? "goes back to " : "goes to "}{parts(step, [{ text: nameOf(find(one.to)!), path: one.path }])}</p>)}
          {notes.map(one => <p key={one} className="wb-note"><KIcon name="alert" small /><span>{one}</span></p>)}
        </div>
        {marks(step.id, how).length > 0 && <span className="wb-how" aria-hidden="true">{marks(step.id, how).join(" · ")}</span>}
      </div>
      {link.ways.length > 0 && <div className="wb-ways">{link.ways.map(lane)}</div>}
      {joint(link.spot, said.gives, !last)}
      {slot(link.spot)}
    </li>;
  };
  const end = (chain: Chain) => {
    const { end: to, links } = chain, from = links.at(-1)?.id ?? chain.spot?.after ?? null, spot = links.length ? links.at(-1)!.spot : chain.spot, step = find(from ?? "");
    switch (to.is) {
      case "finished": return null;
      case "closed": return <p className="wb-end">Ends here</p>;
      case "open": return spot && !disabled ? <KButton variant="ghost" sm lead="plus" label="Add step" data-add-step={spotId(spot)} aria-label={`Add step, ${spot.label.toLowerCase()}`} onClick={event => add(spot, event.currentTarget)} /> : null;
      case "back": case "joins": default: return <p className="wb-end">{to.is === "back" ? "Goes back to " : "Goes on to "}{step && spot ? parts(step, [{ text: nameOf(find(to.to)!), path: spot.link }]) : nameOf(find(to.to)!)}</p>;
    }
  };
  const line = (chain: Chain) => <>{chain.links.length > 0 && <ol className="wb-chain">{chain.links.map((link, i) => block(link, i === chain.links.length - 1))}</ol>}{end(chain)}</>;
  const lane = (chain: Chain) => <section key={chain.id} className="wb-lane" aria-label={chain.label ?? ""}>
    <h4 className="wb-label" {...landing(chain.spot)}><span aria-hidden="true">↳ </span>{chain.label}</h4>
    <div>{slot(chain.spot)}{line(chain)}</div>
  </section>;
  return <div ref={root} className="wb" data-blocks="">
    <p id={hint} className="sr-only">The arrow keys go through the blocks. With Alt they move this one. Delete removes it.</p>
    <div>
      <div className="wb-item" {...landing(outline.main.spot)}>
        <div className="wb-block" data-color="start" data-begins=""><span className="wb-tile" aria-hidden="true"><KIcon name="bolt" /></span>
          <div className="wb-said">{firstBegins(words, draft).map(one => <p key={one}>{one}</p>)}</div></div>
        {joint(outline.main.spot, words.begins?.find(one => !one.step || one.step === draft.start)?.gives ?? "Request", outline.main.links.length > 0)}
        {slot(outline.main.spot)}
      </div>
      {line(outline.main)}
    </div>
    {[...outline.detours, ...outline.loose].map(lane)}
    {saying && spot && <div className="wb-box" onFocus={() => setInBox(true)} onBlur={() => setInBox(false)}><SayBox saying={saying} state={state} disabled={disabled} send={send} pick={pick} /></div>}
  </div>;
}

/** One setting, where its word is. Text that Toolroll fills in has what there is to insert beside it, and reads out what it says. */
export function WordSetting({ editor, step, path, change }: { editor: BlockEditor; step: Step; path: string; change: (step: Step) => void }) {
  const box = useRef<HTMLTextAreaElement & HTMLInputElement>(null);
  const field = wordField(editor, step, path);
  if (!field) return null;
  const now = get(step, path), text = typeof now === "string" ? now : "", put = (value: unknown) => change(set(step, path, value));
  const steps = editor.draft.stages.filter(s => s.id !== step.id).map(s => [s.id, editor.nameOf(s)] as const);
  const insert = (raw: string) => {
    const { selectionStart: from, selectionEnd: to } = box.current!;
    put(text.slice(0, from) + raw + text.slice(to));
    requestAnimationFrame(() => { box.current?.focus(); box.current?.setSelectionRange(from + raw.length, from + raw.length); });
  };
  // Whatever holds this says its name.
  const props = { "aria-label": field.label }, control = () => {
    switch (field.input) {
      case "choice": {
        const options = field.options ?? [], at = options.findIndex(one => chosenIs(one, step));
        return <KSelect {...props} wide value={at} items={[...at < 0 ? [["-1", text || "Choose"] as const] : [], ...options.map((one, i) => [String(i), one.label] as const)]}
          onChange={event => { const one = options[Number(event.target.value)]; if (one) change(Object.entries(one.set).reduce((next, [key, value]) => set(next, key, value ?? undefined), step)); }} />;
      }
      case "toggle": return <KSwitchInput label={field.label} checked={now === true} onChange={event => put(event.target.checked)} />;
      case "step": return <KSelect {...props} wide value={targetOf(step, path) ?? ""} items={[["", field.empty ?? "Wait here"], ...steps]} onChange={event => put(event.target.value || null)} />;
      case "duration": {
        const minutes = Number(now) || 1, unit = minutes % 1440 === 0 ? 1440 : minutes % 60 === 0 ? 60 : 1, clamp = (one: number) => put(Math.min(43_200, Math.max(1, Math.round(one))));
        return <span className="wb-length"><KInput {...props} type="number" min={1} value={minutes / unit} onChange={event => { if (Number(event.target.value) >= 1) clamp(Number(event.target.value) * unit); }} />
          <KSelect aria-label="Unit" value={unit} items={[["1", "minutes"], ["60", "hours"], ["1440", "days"]]} onChange={event => clamp(minutes / unit * Number(event.target.value))} /></span>;
      }
      case "time": return <KInput {...props} type="time" value={text} onChange={event => put(event.target.value)} />;
      case "longText": return <KTextarea {...props} ref={box} rows={5} maxLength={field.max} value={text} onChange={event => put(event.target.value)} />;
      case "text": case "percent": case "list": case "limit": default: return <KInput {...props} ref={box} maxLength={field.max} value={text} onChange={event => put(event.target.value)} />;
    }
  };
  return <div className="wb-setting">
    {control()}
    {/* What the step gives its script stays when another is chosen, so it is said where that is done. */}
    {path === "script" && <div role="status">
      {!!step.secrets?.length && <p className="wb-gets"><span>It gets {new Intl.ListFormat("en").format(step.secrets)}.</span><KButton variant="ghost" sm label="Take away" aria-label="Take the secrets away" onClick={() => change(set(step, "secrets", undefined))} /></p>}
      {step.browser && <p className="wb-gets"><span>It may start a browser.</span><KButton variant="ghost" sm label="Take away" aria-label="Take the browser away" onClick={() => change(set(step, "browser", undefined))} /></p>}
    </div>}
    {field.hint && !isFilled(path) && <p className="k-note">{field.hint}</p>}
    {isFilled(path) && <>
      <KSelect sm wide aria-label="Insert" value="" items={[["", "Insert…"], ...fillInsAt(editor.words, step.id, editor.draft).map(one => [one.raw, one.words] as const)]} onChange={event => { if (event.target.value) insert(event.target.value); }} />
      {text.includes("{{") && <p className="k-note" aria-live="polite">Reads “{plainText(editor.words, text, editor.draft, 400)}”</p>}
    </>}
  </div>;
}
