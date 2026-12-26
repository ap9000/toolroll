/** Every kind of step, searchable and in the engine's groups. "Add step" opens it, and so does "What happens here". */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { BrowserFlowStage, BrowserFlowView } from "../../browser-workspace.js";
import { KInput, KOverlay } from "../ui/kit/index.js";

type Kind = BrowserFlowView["kinds"][number];
type Props = { view: BrowserFlowView; icons: Record<BrowserFlowStage["kind"], ReactNode>; current?: string | undefined; pick: (kind: Kind) => void };

/** The engine's groups with what matches in each. The best match leads: the name itself, then names that start with or hold
 * the words, then descriptions; of two as good, one that is ready to use. */
export function matchingSteps(view: Pick<BrowserFlowView, "kinds" | "stepGroups">, query: string) {
  const words = query.trim().toLowerCase();
  const rank = (kind: Kind) => {
    const name = kind.label.toLowerCase();
    return !words ? 0 : (name === words ? 0 : name.startsWith(words) ? 2 : name.includes(words) ? 4 : 6) + (kind.needs ? 1 : 0);
  };
  return (view.stepGroups ?? []).map(group => ({ ...group, kinds: view.kinds.filter(kind => kind.group === group.id
    && [group.label, kind.label, kind.about].some(text => text.toLowerCase().includes(words))).sort((a, b) => rank(a) - rank(b)) }))
    .filter(group => group.kinds.length > 0).sort((a, b) => rank(a.kinds[0]!) - rank(b.kinds[0]!));
}

export function StepLibrary({ view, icons, current, pick }: Props) {
  const id = useId();
  const [query, setQuery] = useState("");
  const groups = matchingSteps(view, query);
  const kinds = groups.flatMap(group => group.kinds);
  const [active, setActive] = useState(current);
  const at = Math.max(0, kinds.findIndex(kind => kind.kind === active));
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }); }, [at, query]);
  const keys = (event: KeyboardEvent) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step !== 0) { event.preventDefault(); setActive(kinds[Math.min(kinds.length - 1, Math.max(0, at + step))]?.kind); }
    else if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); if (kinds[at]) pick(kinds[at]); }
  };
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3" data-step-library="">
    <KInput type="search" role="combobox" aria-expanded="true" aria-controls={id} aria-activedescendant={kinds[at] && id + kinds[at].kind}
      aria-label="Search steps" placeholder="Search steps" autoComplete="off" value={query} onKeyDown={keys}
      onChange={event => { setQuery(event.target.value); setActive(undefined); }} />
    <div ref={list} id={id} role="listbox" aria-label="Steps" className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain">
      {groups.map(group => <div key={group.id} role="group" aria-labelledby={id + group.id}>
        <div id={id + group.id} className="px-2 pb-1 text-caption font-medium text-muted-foreground">{group.label}</div>
        {group.kinds.map(kind => <div key={kind.kind} id={id + kind.kind} role="option" aria-selected={kind === kinds[at]} data-step-kind={kind.kind}
          className="flex min-h-[44px] cursor-pointer items-start gap-3 rounded-lg px-2 py-1.5 hover:bg-muted aria-selected:bg-muted phone:aria-selected:bg-transparent" onClick={() => pick(kind)}>
          <span className="mt-0.5 shrink-0" aria-hidden="true">{icons[kind.kind]}</span>
          <span className="min-w-0 flex-1"><span className="block text-body font-medium">{kind.label}</span>
            <span className="block truncate text-caption font-normal text-muted-foreground">{kind.about}</span>
            {kind.needs && <span className="block text-caption font-normal">{kind.needs}</span>}</span>
        </div>)}
      </div>)}
      {kinds.length === 0 && <p role="status" className="px-2 text-body text-muted-foreground">No matching steps.</p>}
    </div>
  </div>;
}

/** Beside its button at a desk. */
export default function StepLibraryPopover({ title, trigger, onClose, ...list }: Props & { title: string; trigger: HTMLElement; onClose: () => void }) {
  return <KOverlay id="step-library" kind="popover" title={title} trigger={trigger} onClose={onClose}>
    <div data-view="flow-drawer" className="flex h-[min(440px,60vh)] min-w-0 flex-col"><StepLibrary {...list} /></div>
  </KOverlay>;
}
