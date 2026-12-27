import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { BrowserFlowStage as Step, BrowserFlowView } from "../../browser-workspace.js";
import { KButton, KInput, KNotice, KSelect } from "../ui/kit/index.js";
import { StepLibrary } from "./workflow-step-library.js";
import type { Spot } from "../../workflow-chain.js";
import type { Draft } from "./workflow-steps.js";

type Kind = BrowserFlowView["kinds"][number];
type Props = {
  view: BrowserFlowView; draft: Draft; selected: Step | undefined; icons: Record<Step["kind"], ReactNode>;
  setDraft: (draft: Draft) => void; select: (id: string | null) => void;
  /** The blocks, and the one setting a word in them opens. A setting that needs more room opens the step. */
  chain: (open: { add: (spot: Spot, from: HTMLElement) => void; word: (step: Step, path: string, from: HTMLElement) => void }) => ReactNode;
  setting: (step: string, path: string) => { label: string; body: ReactNode } | null;
  /** Where a block can go right after the selected one, and what the library offers at a place. */
  spots: Spot[]; offered: (spot?: Spot, changing?: boolean) => BrowserFlowView;
  add: (kind: Kind, spot?: Spot) => void; change: (kind: Kind) => void; changing: HTMLElement | null; setChanging: (from: HTMLElement | null) => void;
  dirty: boolean; busy: boolean; error: string | null; note: ReactNode; discard: () => void; save: () => void; children: ReactNode;
};

export default function WorkflowStepEditor({ view, draft, selected, icons, chain, setting, spots, offered, setDraft, select, add, change, changing, setChanging, dirty, busy, error, note, discard, save, children }: Props) {
  // The step library takes the sheet's place while it is open.
  const [adding, setAdding] = useState<{ from: HTMLElement; spot?: Spot } | null>(null);
  const [word, setWord] = useState<{ from: HTMLElement; step: string; path: string } | null>(null);
  const changed = word && setting(word.step, word.path);
  /** The button that opened it. */
  const library = changed ? word.from : adding?.from ?? changing;
  const closeLibrary = () => { setAdding(null); setChanging(null); setWord(null); };
  const sheet = useRef<HTMLDialogElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const last = useRef<string | null>(null);
  const hadError = useRef(false);
  useLayoutEffect(() => {
    const dialog = sheet.current!;
    dialog.showModal();
    const viewport = window.visualViewport;
    const fillScreen = () => {
      dialog.style.height = viewport ? viewport.height + "px" : "100dvh";
      dialog.style.top = (viewport?.offsetTop ?? 0) + "px";
      if (dialog.contains(document.activeElement) && document.activeElement !== dialog)
        document.activeElement?.scrollIntoView({ block: "nearest" });
    };
    fillScreen();
    viewport?.addEventListener("resize", fillScreen);
    viewport?.addEventListener("scroll", fillScreen);
    return () => {
      viewport?.removeEventListener("resize", fillScreen);
      viewport?.removeEventListener("scroll", fillScreen);
      dialog.close();
    };
  }, []);
  useLayoutEffect(() => {
    const body = content.current!;
    const clearing = hadError.current && !error;
    hadError.current = !!error;
    if (clearing && last.current === (selected?.id ?? null)) return;
    const row = last.current && body.querySelector<HTMLElement>(`[data-edit-step="${CSS.escape(last.current)}"]`);
    if (row && !error) row.focus();
    else {
      body.scrollTop = 0;
      sheet.current?.querySelector("h2")?.focus({ preventScroll: true });
    }
    last.current = selected?.id ?? null;
  }, [selected?.id, error]);
  // Focus goes into the library, and back to its button, unless another step has opened meanwhile. On a touch screen it
  // goes to the heading: a keyboard would cover the list.
  const opened = useRef<{ from: HTMLElement; step: string | undefined } | null>(null);
  useLayoutEffect(() => {
    const was = opened.current;
    opened.current = library && { from: library, step: selected?.id };
    if (library) sheet.current?.querySelector<HTMLElement>(window.matchMedia("(pointer: coarse)").matches ? "h2" : '[role="combobox"], .wb-setting :is(input, select, textarea)')?.focus({ preventScroll: true });
    else if (was && was.step === selected?.id) was.from.focus();
  }, [library]);

  if (typeof document === "undefined") return null;
  return createPortal(<dialog ref={sheet} data-kit-page="" data-view="flow-drawer" data-workflow-editor=""
    aria-labelledby="edit-heading" onCancel={event => { event.preventDefault(); if (library) closeLibrary(); else if (selected) select(null); else if (!busy) discard(); }}
    className="fixed inset-x-0 mx-auto my-0 flex max-h-none w-full desk:max-w-xl phone:max-w-none border-0 flex-col overflow-hidden bg-background p-0 text-foreground">
    <header className="flex min-h-14 shrink-0 items-center gap-3 px-4 pt-[env(safe-area-inset-top)]">
      <h2 id="edit-heading" tabIndex={-1} className="flex-1 text-title font-semibold outline-none">{changed ? changed.label : library ? changing ? "What happens here" : "Add step" : selected ? "Edit step" : view.template ? "New workflow" : "Edit workflow"}</h2>
      {library ? <KButton variant="ghost" label={changed ? "Done" : "Cancel"} onClick={closeLibrary} /> : selected && <KButton variant="ghost" label="Done" onClick={() => select(null)} />}
    </header>
    {library && <div className="flex min-h-0 flex-1 px-4 pb-[env(safe-area-inset-bottom)]">
      {changed ? <div className="-mx-4 min-w-0 flex-1 overflow-y-auto px-4 py-1">{changed.body}</div> : <StepLibrary view={offered(adding?.spot, changing !== null)} icons={icons} current={changing ? selected?.kind : undefined} pick={kind => {
        closeLibrary();
        if (changing) change(kind); else add(kind, adding?.spot);
      }} />}
    </div>}
    <div ref={content} hidden={library !== null} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4 [overflow-wrap:anywhere]">
      {(error || view.editReadOnly) && <div className="mb-3"><KNotice>{error ?? view.editReadOnly}</KNotice></div>}
      {note && <div className="mb-3">{note}</div>}
      {selected ? <>
        {children}
        <div className="mt-3 flex flex-wrap gap-2 pb-[env(safe-area-inset-bottom)]">
          {spots.length > 1 ? <details className="w-full"><summary>Add step</summary>
            {spots.map(spot => <button key={spot.link} className="block w-full text-left whitespace-normal" onClick={event => setAdding({ from: event.currentTarget, spot })}>{spot.label}</button>)}</details>
            : spots[0] && !view.editReadOnly && <KButton label="Add step" lead="plus" onClick={event => setAdding({ from: event.currentTarget, spot: spots[0]! })} />}
        </div>
      </> : <fieldset disabled={busy || !!view.editReadOnly} className="grid min-w-0 gap-3">
        <label className="grid gap-1">Name<KInput aria-label="Workflow name" value={draft.name} maxLength={80} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
        {view.approvers.length > 1 && <label className="grid gap-1">Owner<KSelect aria-label="Workflow owner" value={draft.owner}
          items={[...new Set([draft.owner, ...view.approvers])].map(name => [name, name] as const)} onChange={e => setDraft({ ...draft, owner: e.target.value })} /></label>}
        <section className="grid gap-2"><h3 className="font-semibold">Steps</h3>
          {chain({ add: (spot, from) => setAdding({ from, spot }), word: (step, path, from) => { if (setting(step.id, path)) setWord({ from, step: step.id, path }); else select(step.id); } })}
        </section>
      </fieldset>}
    </div>
    {!selected && !library && <footer className="flex shrink-0 items-center justify-between gap-3 px-4 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
      <KButton variant="ghost" label={view.editReadOnly ? "Close" : "Discard"} disabled={busy} onClick={discard} />
      {!view.editReadOnly && <KButton variant="primary" label={view.template ? "Create workflow" : "Save workflow"} disabled={!view.template && !dirty || busy} busy={busy && "Saving…"} onClick={save} />}
    </footer>}
  </dialog>, document.body);
}
