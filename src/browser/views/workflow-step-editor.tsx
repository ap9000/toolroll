import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { BrowserFlowStage as Step, BrowserFlowView } from "../../browser-workspace.js";
import { KButton, KInput, KNotice, KSelect } from "../ui/kit/index.js";
import { StepLibrary } from "./workflow-step-library.js";
import { lastStep, moveStep, unreachedWords, type Draft } from "./workflow-steps.js";

type Kind = BrowserFlowView["kinds"][number];
type Props = {
  view: BrowserFlowView; draft: Draft; order: Step[]; selected: Step | undefined; icons: Record<Step["kind"], ReactNode>;
  setDraft: (draft: Draft) => void; select: (id: string | null) => void;
  add: (kind: Kind, after?: Step, branch?: number) => void; change: (kind: Kind) => void; changing: HTMLElement | null; setChanging: (from: HTMLElement | null) => void;
  dirty: boolean; busy: boolean; error: string | null; discard: () => void; save: () => void; children: ReactNode;
};

const FAILURE: Partial<Record<Step["kind"], string>> = { wait: "If no reply", sort: "If it isn't sure", approval: "If sent back", choose: "If they reply" };

export default function WorkflowStepEditor({ view, draft, order, selected, icons, setDraft, select, add, change, changing, setChanging, dirty, busy, error, discard, save, children }: Props) {
  // The step library takes the sheet's place while it is open.
  const [adding, setAdding] = useState<{ from: HTMLElement; after?: Step | undefined; branch?: number } | null>(null);
  /** The button that opened it. */
  const library = adding?.from ?? changing;
  const closeLibrary = () => { setAdding(null); setChanging(null); };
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
    if (library) sheet.current?.querySelector<HTMLElement>(window.matchMedia("(pointer: coarse)").matches ? "h2" : '[role="combobox"]')?.focus({ preventScroll: true });
    else if (was && was.step === selected?.id) was.from.focus();
  }, [library]);

  if (typeof document === "undefined") return null;
  const title = (id: string) => order.find(s => s.id === id)?.title ?? (id === "end" ? "Ignore the card" : "Choose a step");
  // The kind in a word or two, or what it means when the title already says that.
  const does = (step: Step) => {
    const kind = view.kinds.find(k => k.kind === step.kind);
    return kind && step.title === kind.label ? kind.about : kind?.label;
  };
  const branches = selected?.sort?.answers ?? selected?.options;
  const starts = view.triggers.filter(t => t.state !== "removed").map(t => (t.state === "paused" ? "Paused · " : "") + t.words);
  return createPortal(<dialog ref={sheet} data-kit-page="" data-view="flow-drawer" data-workflow-editor=""
    aria-labelledby="edit-heading" onCancel={event => { event.preventDefault(); if (library) closeLibrary(); else if (selected) select(null); else if (!busy) discard(); }}
    className="fixed inset-x-0 mx-auto my-0 flex max-h-none w-full desk:max-w-xl phone:max-w-none border-0 flex-col overflow-hidden bg-background p-0 text-foreground
      [&_button]:min-h-[44px] [&_button]:min-w-[44px] [&_.k-btn]:whitespace-nowrap [&_input]:min-w-0 [&_select]:min-w-0 [&_select]:max-w-full
      [&_textarea]:min-w-0 [&_textarea]:max-h-[35dvh] [&_textarea]:text-[16px]! [&_input]:text-[16px]! [&_.fl-kind]:text-[16px]! [&_select]:text-[16px]!
      [&_input:not([type=checkbox])]:min-h-[44px] [&_select]:min-h-[44px] [&_label:has(input[type=checkbox])]:min-h-[44px] [&_summary]:min-h-[44px]
      [&_.grid]:grid-cols-[minmax(0,1fr)] [&_.grid.grid-cols-2]:grid-cols-2 [&_.border]:border-0">
    <header className="flex min-h-14 shrink-0 items-center gap-3 px-4 pt-[env(safe-area-inset-top)]">
      <h2 id="edit-heading" tabIndex={-1} className="flex-1 text-title font-semibold outline-none">{library ? changing ? "What happens here" : "Add step" : selected ? "Edit step" : view.template ? "New workflow" : "Edit workflow"}</h2>
      {library ? <KButton variant="ghost" label="Cancel" onClick={closeLibrary} /> : selected && <KButton variant="ghost" label="Done" onClick={() => select(null)} />}
    </header>
    {library && <div className="flex min-h-0 flex-1 px-4 pb-[env(safe-area-inset-bottom)]">
      <StepLibrary view={view} icons={icons} current={changing ? selected?.kind : undefined} pick={kind => {
        closeLibrary();
        if (changing) change(kind); else add(kind, adding?.after, adding?.branch);
      }} />
    </div>}
    <div ref={content} hidden={library !== null} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4 [overflow-wrap:anywhere]">
      {(error || view.editReadOnly) && <div className="mb-3"><KNotice>{error ?? view.editReadOnly}</KNotice></div>}
      {selected ? <>
        {children}
        <div className="mt-3 flex flex-wrap gap-2 pb-[env(safe-area-inset-bottom)]">
          {([-1, 1] as const).map(offset => {
            const moved = moveStep(draft, order, selected, offset);
            return moved && <KButton key={offset} label={offset === -1 ? "Move up" : "Move down"} onClick={() => { setDraft(moved); select(null); }} />;
          })}
          {branches ? <details className="w-full"><summary>Add step</summary>
            {branches.map((branch, i) => <button key={i} className="block w-full text-left whitespace-normal" onClick={event => setAdding({ from: event.currentTarget, after: selected, branch: i })}>
              {"answer" in branch ? branch.answer : branch.label} → {title(branch.to)}
            </button>)}</details>
            : selected.kind !== "done" && <KButton label="Add step" lead="plus" onClick={event => setAdding({ from: event.currentTarget, after: selected })} />}
        </div>
      </> : <fieldset disabled={busy || !!view.editReadOnly} className="grid min-w-0 gap-3">
        <label className="grid gap-1">Name<KInput aria-label="Workflow name" value={draft.name} maxLength={80} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
        {view.approvers.length > 1 && <label className="grid gap-1">Owner<KSelect aria-label="Workflow owner" value={draft.owner}
          items={[...new Set([draft.owner, ...view.approvers])].map(name => [name, name] as const)} onChange={e => setDraft({ ...draft, owner: e.target.value })} /></label>}
        <section><h3 className="font-semibold">Steps</h3>
          <ol>{order.map(step => <li key={step.id}>
            <button type="button" data-edit-step={step.id} className="flex w-full items-center gap-3 py-3 text-left whitespace-normal" onClick={() => select(step.id)}>
              {icons[step.kind]}<span className="min-w-0 flex-1">
                <strong className="block">{step.title || "Unnamed step"}</strong>
                <span className="k-note block truncate">{does(step)}</span>
                {(step.sort?.answers ?? step.options ?? step.routes ?? []).map((route, i) =>
                  <span key={i} className="k-note block">{"answer" in route ? route.answer : route.label} → {title(route.to)}</span>)}
                {step.onFail && <span className="k-note block">{FAILURE[step.kind] ?? "If it fails"} → {title(step.onFail)}</span>}
              </span>
            </button>
          </li>)}</ol>
          <KButton lead="plus" label="Add step" onClick={event => setAdding({ from: event.currentTarget, after: lastStep(draft, order) })} />
          <p role="status" className="k-note">{unreachedWords(draft, view.triggers)}</p>
        </section>
        <section><h3 className="font-semibold">Starts</h3>
          <div className="k-note whitespace-pre-line">{view.template?.starts ?? (starts.join("\n") || "When you start it")}</div></section>
      </fieldset>}
    </div>
    {!selected && !library && <footer className="flex shrink-0 items-center justify-between gap-3 px-4 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
      <KButton variant="ghost" label={view.editReadOnly ? "Close" : "Discard"} disabled={busy} onClick={discard} />
      {!view.editReadOnly && <KButton variant="primary" label={view.template ? "Create workflow" : "Save workflow"} disabled={!view.template && !dirty || busy} busy={busy && "Saving…"} onClick={save} />}
    </footer>}
  </dialog>, document.body);
}
