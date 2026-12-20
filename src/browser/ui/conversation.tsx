/**
 * Adapted from AI Elements Conversation and Message, Copyright 2023 Vercel, Inc.
 * Apache-2.0; source and changes recorded in THIRD_PARTY_NOTICES.md.
 */
import { useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { KButton } from "./kit/index.js";
import { cn } from "./utils.js";

export type ConversationProps = ComponentProps<"div"> & { contentClassName?: string };

/** The space kept above the sent message, in pixels. */
const TURN_TOP = 16;

/** Follow the latest message until the reader scrolls up. Only scrolling back to the end, choosing Jump or sending
 * resumes following, never a change in layout. `turnAt`: a selector for the message just sent from this page. It moves to
 * the top and the answer grows below it: the room left under a short answer shrinks as the answer grows, so nothing
 * already on screen moves. */
export function Conversation({ className, contentClassName, children, turnAt = null, ...props }: ConversationProps & { turnAt?: string | null }) {
  const box = useRef<HTMLDivElement>(null);
  const thread = useRef<HTMLDivElement>(null);
  const room = useRef<HTMLDivElement>(null);
  const readingTop = useRef<number | null>(null);
  const turn = useRef(turnAt);
  const place = useRef<() => void>(() => undefined);
  const [reading, setReading] = useState(false);

  function jump() {
    readingTop.current = null;
    setReading(false);
    const node = box.current!;
    node.scrollTop = node.scrollHeight;
  }

  useLayoutEffect(() => {
    const node = box.current!;
    const end = () => Math.max(0, node.scrollHeight - node.clientHeight);
    let lastTop = node.scrollTop;
    const scroll = () => {
      const top = Math.max(0, node.scrollTop);
      // A scroll event from our last resize may arrive after a newer layout.
      if (top === lastTop) return;
      // A shrinking reply can clamp the browser to the new end. Keep the
      // previous position so we can restore it when the reply grows back.
      if (top < end() - 1) {
        readingTop.current = top;
        setReading(true);
      } else if (top > lastTop) {
        readingTop.current = null;
        setReading(false);
      }
      lastTop = top;
    };
    const resize = () => {
      const sent = turn.current === null ? null : thread.current!.querySelector(turn.current);
      const content = thread.current!.getBoundingClientRect();
      const left = sent === null ? 0 : Math.max(0, Math.floor(node.clientHeight - (content.bottom - sent.getBoundingClientRect().top) - TURN_TOP));
      if (room.current!.style.height !== `${left}px`) room.current!.style.height = `${left}px`;
      const bottom = end();
      const target = Math.min(readingTop.current ?? bottom, bottom);
      if (node.scrollTop !== target) node.scrollTop = target;
      lastTop = node.scrollTop;
    };
    place.current = resize;
    resize();
    node.addEventListener("scroll", scroll, { passive: true });
    const observer = new ResizeObserver(resize);
    observer.observe(thread.current!);
    observer.observe(node); // Keyboard and composer changes resize the viewport.
    return () => {
      node.removeEventListener("scroll", scroll);
      observer.disconnect();
    };
  }, []);

  // Sending is asking to see the answer: follow it again, even from further up.
  useLayoutEffect(() => {
    turn.current = turnAt;
    if (turnAt === null) return;
    readingTop.current = null;
    setReading(false);
    place.current();
  }, [turnAt]);

  return <div className={cn("ui-conversation", className)} role="log" aria-label="Conversation" {...props}>
    {/* Native scroll anchoring can otherwise move the reader when the New divider disappears. */}
    <div ref={box} style={{ scrollbarGutter: "stable both-edges", overflowAnchor: "none" }}>
      <div ref={thread} className={cn("ui-conversation-content", contentClassName)}>{children}</div>
      <div ref={room} aria-hidden="true" />
    </div>
    {reading && <KButton iconOnly="chevron" label="Jump to the latest message" className="lc-jump" onClick={jump} />}
  </div>;
}
export function Message({ className, from, ...props }: ComponentProps<"article"> & { from: "user" | "assistant" | "system" }) {
  return <article className={cn("ui-message", `ui-message--${from}`, className)} data-from={from} {...props} />;
}
export function MessageContent({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("ui-message-content", className)} {...props} />;
}
