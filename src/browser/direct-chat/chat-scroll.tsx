/**
 * Scroll container for Direct Chat, matching LeadScroll (src/browser/lead-scroll.tsx):
 * opens at the latest message, follows the end while the agent works, stops following the instant the reader scrolls
 * up, and puts "Jump to latest" in its own bar below the scroll viewport so it never covers words being read.
 */
import { useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { KButton } from "../ui/kit/index.js";

export type DirectChatScrollProps = ComponentProps<"div"> & {
  contentClassName?: string;
  /** Changing this key (e.g. thread id) snaps back to the bottom for the newly opened chat. */
  resetKey?: string;
};

export function DirectChatScroll({ className, contentClassName, resetKey, children, ...props }: DirectChatScrollProps) {
  const box = useRef<HTMLDivElement>(null);
  const thread = useRef<HTMLDivElement>(null);
  const readingTop = useRef<number | null>(null);
  const place = useRef<() => void>(() => undefined);
  const [offScreen, setOffScreen] = useState(false);

  function jump() {
    readingTop.current = null;
    setOffScreen(false);
    const node = box.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }

  useLayoutEffect(() => {
    const node = box.current;
    const content = thread.current;
    if (!node || !content) return;
    const end = () => Math.max(0, node.scrollHeight - node.clientHeight);
    let lastTop = node.scrollTop;

    const syncOffScreen = () => {
      const bottom = end();
      setOffScreen(readingTop.current !== null && bottom > 2 && node.scrollTop < bottom - 2);
    };

    const onScroll = () => {
      if (node.clientHeight === 0) return;
      const top = Math.max(0, node.scrollTop);
      if (top === lastTop) return;
      const bottom = end();
      if (top < bottom - 4) {
        readingTop.current = top;
        setOffScreen(true);
      } else if (top >= bottom - 4 && top > lastTop) {
        readingTop.current = null;
        setOffScreen(false);
      } else {
        syncOffScreen();
      }
      lastTop = top;
    };

    const syncPosition = () => {
      if (node.clientHeight === 0) return;
      const bottom = end();
      const target = readingTop.current === null ? bottom : Math.min(readingTop.current, bottom);
      if (node.scrollTop !== target) node.scrollTop = target;
      lastTop = node.scrollTop;
      syncOffScreen();
    };

    place.current = syncPosition;
    // Open at the latest message immediately.
    readingTop.current = null;
    syncPosition();

    node.addEventListener("scroll", onScroll, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(syncPosition);
      observer.observe(content);
      observer.observe(node);
    }
    return () => {
      node.removeEventListener("scroll", onScroll);
      observer?.disconnect();
    };
  }, [resetKey]);

  return (
    <div className={className ? `ui-conversation ${className}` : "ui-conversation"} role="region" aria-label="Conversation" {...props}>
      <div ref={box} className="lc-scroll-body" data-direct-chat-scroll-body="" style={{ scrollbarGutter: "stable both-edges", overflowAnchor: "none" }}>
        <div ref={thread} className={contentClassName ? `ui-conversation-content ${contentClassName}` : "ui-conversation-content"}>{children}</div>
      </div>
      {offScreen && (
        <footer className="lc-jump-bar" data-jump-bar="">
          <KButton variant="tinted" sm lead="chevron" label="Jump to latest" className="lc-jump" data-jump-latest="" onClick={jump} />
        </footer>
      )}
    </div>
  );
}
