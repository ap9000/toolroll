import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { flushSync } from "react-dom";
import { bareEscape } from "../turn-escape.js";
import { openOverlay } from "../ui/kit/index.js";

const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export function canvasEscape(event: KeyboardEvent, history = false) {
  return bareEscape(event) && (history || !(event.target instanceof HTMLSelectElement)) &&
    !document.querySelector('[role=dialog]:not([data-canvas-pane]):not([hidden]),dialog[open],[role=menu]:not([hidden]),[aria-expanded=true][aria-haspopup]');
}

export function move(card: HTMLElement, opening: boolean, update: () => void, selector = "[data-canvas-pane]") {
  const pane = () => document.querySelector<HTMLElement>(selector);
  const from = opening ? card : pane();
  if (!from || document.hidden) { flushSync(update); return; }
  if (reduced()) {
    flushSync(update);
    if (card.matches(".lc-page")) (opening ? pane() : card)?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120 });
    return;
  }
  const animate = (node: HTMLElement | null, reverse: boolean) => node?.animate(
    [{opacity:0, transform:"translateY(10px)"}, {opacity:1, transform:"none"}],
    { duration:160, easing:"ease-out", direction:reverse ? "reverse" : "normal" });
  if (!document.startViewTransition) {
    if (!opening) animate(from, true);
    flushSync(update);
    animate(opening ? pane() : card, false);
    return;
  }
  const name = "canvas-page";
  from.style.viewTransitionName = name;
  let to: HTMLElement | null = null;
  const transition = document.startViewTransition(() => {
    from.style.viewTransitionName = "";
    flushSync(update);
    to = opening ? pane() : card;
    if (to) to.style.viewTransitionName = name;
  });
  const clear = () => { if (to) to.style.viewTransitionName = ""; };
  transition.ready.then(clear, clear);
}

export function usePane(trigger: HTMLElement | null, close: () => void, leaveHistory?: () => void) {
  const panel = useRef<HTMLElement>(null);
  const [focus, setFocus] = useState(false);
  const [phone, setPhone] = useState(() => matchMedia("(max-width: 760px)").matches);
  const dismiss = useRef(close);
  dismiss.current = leaveHistory ?? close;
  const history = !!leaveHistory;
  useLayoutEffect(() => {
    if (!trigger) return;
    const mq = matchMedia("(max-width: 760px)");
    const sync = () => { setPhone(mq.matches); setFocus(false); };
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, [trigger]);
  useLayoutEffect(() => {
    const node = panel.current;
    if (!trigger || !node) return;
    const first = node.querySelector<HTMLElement>("button");
    if (!phone) { first?.focus({preventScroll:true}); return; }
    let disposed = false;
    first?.setAttribute("autofocus", "");
    const stop = openOverlay(node, trigger, {onClose: () => { if (!disposed) dismiss.current(); }});
    first?.removeAttribute("autofocus");
    node.classList.remove("k-grow-in");
    return () => {
      disposed = true;
      stop();
      node.hidden = false;
      node.removeAttribute("aria-modal");
    };
  // A phone overlay can also be dismissed by its scrim. Restore the page overlay when History leaves.
  }, [trigger, phone, phone && history]);
  useLayoutEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if ((!trigger && !history) || panel.current?.querySelector(".cv-writing") || !canvasEscape(event, history)) return;
      event.preventDefault();
      event.stopPropagation();
      if (focus && !history) setFocus(false);
      else dismiss.current();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [trigger, focus, history]);

  const drag = useRef<{id:number; start:number; last:number; time:number; speed:number} | null>(null);
  function finish(event: PointerEvent, cancelled: boolean) {
    const d = drag.current, node = panel.current;
    if (!node || !d || d.id !== event.pointerId) return;
    drag.current = null;
    const dy = Math.max(0, d.last - d.start);
    if (!cancelled && (dy > node.clientHeight * .28 || (dy > 24 && d.speed > .65 && event.timeStamp - d.time < 90))) {
      dismiss.current();
      return;
    }
    node.style.transform = "";
    if (!reduced()) node.animate([{transform:`translateY(${dy}px)`}, {transform:"none"}], {duration:260, easing:"cubic-bezier(.23,1,.32,1)"});
  }
  const bar = {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (!phone || !trigger || !event.isPrimary || event.button !== 0 || (event.target as Element).closest("button,a")) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = {id:event.pointerId, start:event.clientY, last:event.clientY, time:event.timeStamp, speed:0};
    },
    onPointerMove(event: PointerEvent) {
      const d = drag.current;
      if (!panel.current || !d || d.id !== event.pointerId) return;
      d.speed = (event.clientY - d.last) / Math.max(1, event.timeStamp - d.time);
      d.last = event.clientY;
      d.time = event.timeStamp;
      panel.current.style.transform = `translateY(${Math.max(0, d.last - d.start)}px)`;
    },
    onPointerUp: (event: PointerEvent) => finish(event, false),
    onPointerCancel: (event: PointerEvent) => finish(event, true),
    onLostPointerCapture: (event: PointerEvent) => finish(event, true),
  };
  return {panel, focus, setFocus, phone, bar};
}
