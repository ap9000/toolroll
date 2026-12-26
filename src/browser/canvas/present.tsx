import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PageRead } from "../../contracts/canvas-page.js";
import { KButton } from "../ui/kit/index.js";
import { Preview } from "./markdown.js";
import { slides } from "./slides.js";

export default function Present({ detail, done }: { detail: PageRead; done: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const start = useRef<[number, number] | null>(null);
  const [index, set] = useState(0);
  const { frontmatter: { title }, body } = detail.page;
  const deck = useMemo(() => slides(title, body), [title, body]);
  const move = (delta: number) => set(i => Math.max(0, Math.min(deck.length - 1, i + delta)));
  useLayoutEffect(() => {
    const node = dialog.current!;
    const trigger = node.previousElementSibling;
    node.showModal();
    const key = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.isComposing) return;
      if (!["ArrowLeft", "ArrowRight", "Escape"].includes(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") done();
      else move(e.key === "ArrowLeft" ? -1 : 1);
    };
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      node.close();
      if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true });
    };
  }, []);
  return <dialog className="cv-deck" ref={dialog} aria-label={title} onCancel={done}>
    <div className="cv-slide" tabIndex={0} ref={node => { if (node) node.scrollTop = 0; }}
      onTouchStart={e => {
        const t = e.touches[0]!;
        start.current = e.touches.length === 1 && !(e.target instanceof Element ? e.target : (e.target as Node).parentElement)?.closest("pre,table") ? [t.clientX,t.clientY] : null;
      }}
      onTouchEnd={e => {
        const from = start.current;
        start.current = null;
        if (!from || e.touches.length) return;
        const t = e.changedTouches[0]!, dx = t.clientX - from[0];
        if (Math.abs(dx) > Math.max(48, Math.abs(t.clientY - from[1]) * 1.5)) move(dx < 0 ? 1 : -1);
      }}>
      <Preview text={deck[index] || title} project={detail.project.id} />
    </div>
    <footer>
      <KButton label="Previous" variant="ghost" disabled={!index} onClick={() => move(-1)} />
      <span role="status">{index + 1} of {deck.length}</span>
      <KButton label="Next" variant="ghost" disabled={index === deck.length - 1} onClick={() => move(1)} />
      <KButton label="Done" onClick={done} />
    </footer>
  </dialog>;
}
