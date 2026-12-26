/** Scroll container for the lead chat: follows the end until the reader scrolls up, never moves someone who scrolled up
 * (even when they send a follow-up), and puts the "New reply" button in its own bar below the scroll viewport so it
 * never covers words being read. */
import { useLayoutEffect, useRef, useState, type ComponentProps, type RefObject } from "react";
import { KButton } from "./ui/kit/index.js";

/** The space kept above a newly sent turn-starting message when the reader is already at the end. */
const TURN_TOP = 16;

export type LeadScrollProps = ComponentProps<"div"> & {
  contentClassName?: string;
  rowKeys: string;
  turnAt?: string | null;
  readingTop: RefObject<number | null>;
  onLatest?: (() => void) | undefined;
};

export function LeadScroll({ className, contentClassName, children, rowKeys, turnAt = null, readingTop, onLatest, ...props }: LeadScrollProps) {
  const box = useRef<HTMLDivElement>(null);
  const thread = useRef<HTMLDivElement>(null);
  const room = useRef<HTMLDivElement>(null);
  const turn = useRef(turnAt);
  const place = useRef<() => void>(() => undefined);
  const [offScreen, setOffScreen] = useState(false);

  function jump() {
    readingTop.current = null;
    setOffScreen(false);
    // A detached page must be replaced before measuring the end.
    if (onLatest) onLatest();
    else place.current();
  }

  useLayoutEffect(() => {
    const node = box.current!;
    const end = () => Math.max(0, node.scrollHeight - node.clientHeight);
    readingTop.current = null;
    let lastTop = node.scrollTop;
    // Remember a row, not just a pixel count. Prepends and offscreen rows taking
    // their measured heights can both move the same words inside the scroller.
    let anchor: { row: HTMLElement; top: number } | undefined;
    const position = (row: HTMLElement) => row.getBoundingClientRect().top - node.getBoundingClientRect().top + node.scrollTop;
    const capture = () => {
      const edge = node.getBoundingClientRect().top;
      const row = [...thread.current!.querySelectorAll<HTMLElement>("[data-item]")].find(item => item.getBoundingClientRect().bottom > edge);
      anchor = row && { row, top: position(row) };
    };
    const scroll = () => {
      const top = Math.max(0, node.scrollTop);
      // A scroll event from our last resize may arrive after a newer layout.
      if (top === lastTop) return;
      const bottom = end();
      // A shrinking reply can clamp the browser to the new end. Keep the
      // previous position so we can restore it when the reply grows back.
      if (top < bottom - 1) {
        readingTop.current = top;
        capture();
      } else if (top > lastTop) {
        readingTop.current = null;
      }
      setOffScreen(top < bottom - 1);
      lastTop = top;
    };
    const resize = () => {
      if (readingTop.current !== null && anchor?.row.isConnected) {
        const top = position(anchor.row);
        readingTop.current = Math.max(0, readingTop.current + top - anchor.top);
        anchor.top = top;
      }
      // Never adjust the bottom spacer while the reader is scrolled up reading earlier content.
      if (readingTop.current === null) {
        const sent = turn.current === null ? null : thread.current!.querySelector(turn.current);
        const content = thread.current!.getBoundingClientRect();
        const left = sent === null ? 0 : Math.max(0, Math.floor(node.clientHeight - (content.bottom - sent.getBoundingClientRect().top) - TURN_TOP));
        if (room.current!.style.height !== `${left}px`) room.current!.style.height = `${left}px`;
      }
      const bottom = end();
      const target = Math.min(readingTop.current ?? bottom, bottom);
      if (node.scrollTop !== target) node.scrollTop = target;
      lastTop = node.scrollTop;
      // A reset or trim can remove the anchor without a scroll event at the top.
      if (readingTop.current !== null && !anchor?.row.isConnected) capture();
      setOffScreen(lastTop < bottom - 1);
    };
    place.current = resize;
    node.addEventListener("scroll", scroll, { passive: true });
    const observer = new ResizeObserver(resize);
    observer.observe(thread.current!);
    observer.observe(node); // Keyboard and composer changes resize the viewport.
    return () => {
      node.removeEventListener("scroll", scroll);
      observer.disconnect();
    };
  }, [readingTop]);

  // A prepend can replace the same height at the other end without a resize.
  // Only row changes, turn placement and switching windows need a synchronous pass.
  const detached = !!onLatest;
  useLayoutEffect(() => {
    turn.current = turnAt;
    place.current();
  }, [turnAt, rowKeys, detached, readingTop]);

  return <div className={className ? `ui-conversation ${className}` : "ui-conversation"} role="region" aria-label="Conversation" {...props}>
    {/* Native scroll anchoring can otherwise move the reader when the New divider disappears. */}
    <div ref={box} className="lc-scroll-body" style={{ scrollbarGutter: "stable both-edges", overflowAnchor: "none" }}>
      <div ref={thread} className={contentClassName ? `ui-conversation-content ${contentClassName}` : "ui-conversation-content"}>{children}</div>
      <div ref={room} aria-hidden="true" />
    </div>
    {(offScreen || onLatest) && <footer className="lc-jump-bar" data-jump-bar>
      <KButton variant="tinted" sm lead="chevron" label={onLatest ? "Jump to latest" : "New reply"} className="lc-jump" data-jump-latest onClick={jump} />
    </footer>}
  </div>;
}
