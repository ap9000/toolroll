/**
 * The revamp kit's client behaviour (src/design/KIT.md) for React kit components (`./k-*.tsx`).
 *
 * - The composer grows from its rows to its max rows, then scrolls, and keeps "has text" (the send's ink state).
 * - A gated send does nothing while the box is empty.
 * - The phone keyboard: html.kb-open and --kb from the visual viewport, so a docked composer rides above it.
 * - Overlays (popover, drawer, sheet, menu): role=dialog, the page behind inert, Tab kept inside, Escape and the
 *   labelled Close and the scrim close the top one, focus returns to the trigger (or a visible stand-in).
 *   A popover or menu becomes a bottom sheet on a phone. One at a time, except an approval asked from inside an
 *   open overlay, which stacks over it.
 */
import { renderMatches } from "../../render-env.js";

const PHONE = "(max-width: 760px)";
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
/** A phone-width viewport: the pinned width during a server or hydrating render (render-env.ts), else the browser's own. */
export const isPhone = (): boolean => renderMatches(PHONE);
const reducedMotion = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// ---- composer ---------------------------------------------------------------------------------------------------

/** Grow the box with its text (rows → max rows, then scroll) and keep "has text" and a gated send in step. */
export function composerSync(textarea: HTMLTextAreaElement): void {
  const box = textarea.closest<HTMLElement>(".k-composer");
  if (box === null) return;
  sizedFor.set(textarea, textarea.value);
  const style = getComputedStyle(textarea);
  const line = parseFloat(style.lineHeight) || 21;
  const pad = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  const max = line * (Number(textarea.dataset["max"]) || 8) + pad;
  const min = line * (Number(textarea.dataset["min"]) || 1) + pad;
  textarea.style.height = "auto";
  textarea.style.height = `${Math.max(min, Math.min(textarea.scrollHeight, max))}px`;
  textarea.style.overflowY = textarea.scrollHeight > max + 1 ? "auto" : "hidden";
  const on = textarea.value.trim() !== "";
  box.classList.toggle("has-text", on);
  for (const send of box.querySelectorAll<HTMLButtonElement>(".k-send[data-gate]:not(:disabled)")) send.setAttribute("aria-disabled", String(!on));
}

/** The value each composer was last sized for. */
const sizedFor = new WeakMap<HTMLTextAreaElement, string>();
/** Sizes a composer once the browser has laid the page out (its first observation comes after the frame's own layout),
 * and again when its width changes the wrapping: measuring then reads a layout already done, where measuring at once
 * would make the browser restyle and lay out the whole page on the spot (right after hydration, the costliest moment). */
const composerSizer = typeof ResizeObserver === "function"
  ? new ResizeObserver(entries => { for (const entry of entries) if (entry.target instanceof HTMLTextAreaElement) composerSync(entry.target); })
  : null;
const watched = new WeakSet<HTMLTextAreaElement>();
/** Keep a composer sized without measuring now: its send gate and mark at once (no layout), its height from the sizer's
 * next observation; a value changed since it was last sized (a draft put back, a sent message cleared) is sized now. */
export function composerWatch(textarea: HTMLTextAreaElement): void {
  const box = textarea.closest<HTMLElement>(".k-composer");
  if (box === null) return;
  if (composerSizer === null) { composerSync(textarea); return; }
  if (!watched.has(textarea)) { watched.add(textarea); composerSizer.observe(textarea); }
  else if (sizedFor.has(textarea) && sizedFor.get(textarea) !== textarea.value) { composerSync(textarea); return; }
  const on = textarea.value.trim() !== "";
  box.classList.toggle("has-text", on);
  for (const send of box.querySelectorAll<HTMLButtonElement>(".k-send[data-gate]:not(:disabled)")) send.setAttribute("aria-disabled", String(!on));
}

/** Show or clear the composer's refusal under the whole box; the words stay in it. */
export function composerError(id: string, message: string | null): void {
  const slot = document.getElementById(`${id}-err`);
  const textarea = document.getElementById(`${id}-text`);
  if (slot) slot.textContent = message ?? "";
  if (textarea) {
    if (message) textarea.setAttribute("aria-invalid", "true");
    else textarea.removeAttribute("aria-invalid");
  }
}

/** Swap the send for Stop while the work runs (the icon morphs; nothing fades). */
export function composerWorking(id: string, working: boolean): void {
  const box = document.querySelector<HTMLElement>(`[data-k-composer="${CSS.escape(id)}"]`);
  if (!box) return;
  if (box.classList.contains("working") && !working) box.classList.add("was-working");
  box.classList.toggle("working", working);
}

// ---- the phone keyboard -----------------------------------------------------------------------------------------

/** The visual viewport shrinks when the on-screen keyboard opens: --kb is how much of the layout it covers. */
export function trackKeyboard(): void {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const covered = Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop));
  document.documentElement.style.setProperty("--kb", `${covered}px`);
  document.documentElement.classList.toggle("kb-open", covered > 80);
}

// ---- overlays ---------------------------------------------------------------------------------------------------

type Open = {
  panel: HTMLElement;
  scrim: HTMLElement;
  trigger: HTMLElement | null;
  inerted: HTMLElement[];
  released: HTMLElement[];
  onClose: ((how: "close" | "escape" | "scrim" | "removed") => void) | undefined;
};
const stack: Open[] = [];

/** Place a popover beside its trigger at a desk (below, or above when there is no room). */
export function anchor(panel: HTMLElement, trigger: HTMLElement | null): void {
  if (trigger === null || !trigger.isConnected) return;
  const at = trigger.getBoundingClientRect();
  const width = panel.offsetWidth || 336;
  const height = panel.offsetHeight || 200;
  const left = Math.min(Math.max(8, at.right - width), window.innerWidth - width - 8);
  const below = at.bottom + 6;
  const top = below + height > window.innerHeight - 8 ? Math.max(8, at.top - height - 6) : below;
  panel.style.left = `${Math.round(left)}px`;
  panel.style.top = `${Math.round(top)}px`;
  panel.style.setProperty("--origin", `${at.right - left}px ${top >= below ? 0 : height}px`);
}

/**
 * Open a kit overlay panel (.k-pop, .k-drawer, .k-sheet; a menu is a .k-pop.k-pop-menu). Returns a function that
 * closes it. `stacked` opens it over an overlay already open.
 */
export function openOverlay(panel: HTMLElement, trigger: HTMLElement | null, options: { dim?: boolean; onClose?: Open["onClose"] } = {}): () => void {
  const stacked = stack.length > 0;
  if (stacked && !panel.classList.contains("k-pop")) closeAll("close");
  const floating = panel.classList.contains("k-pop");
  const phone = isPhone();
  if (!panel.isConnected) document.body.append(panel);
  const scrim = document.createElement("div");
  scrim.className = `k-scrim${options.dim ?? (!floating || phone) ? " dim" : ""}${stack.length > 0 ? " stacked" : ""}`;
  panel.before(scrim);
  panel.hidden = false;
  panel.setAttribute("role", panel.getAttribute("role") ?? "dialog");
  panel.setAttribute("aria-modal", "true");
  if (!panel.hasAttribute("tabindex")) panel.tabIndex = -1;
  panel.classList.toggle("stacked", stack.length > 0);
  panel.classList.toggle("as-sheet", floating && phone);
  if (floating && !phone) anchor(panel, trigger);
  if (!reducedMotion()) { panel.classList.remove("k-grow-in"); void panel.offsetWidth; panel.classList.add("k-grow-in"); }
  const released: HTMLElement[] = [];
  for (let node: HTMLElement | null = panel; node && node !== document.body; node = node.parentElement) {
    if (node.inert) { node.inert = false; released.push(node); }
  }
  const inerted: HTMLElement[] = [];
  for (let node: HTMLElement = panel; node !== document.body && node.parentElement; node = node.parentElement) {
    for (const sibling of Array.from(node.parentElement.children) as HTMLElement[]) {
      if (sibling === node || sibling === scrim || sibling.inert) continue;
      sibling.inert = true;
      inerted.push(sibling);
    }
  }
  const entry: Open = { panel, scrim, trigger, inerted, released, onClose: options.onClose };
  watchRemovals();
  stack.push(entry);
  scrim.addEventListener("click", () => close(entry, "scrim"));
  (panel.querySelector<HTMLElement>("[autofocus]") ?? panel.querySelector<HTMLElement>(`input:not([type="hidden"]), textarea, select`) ?? panel).focus();
  return () => close(entry, "close");
}

function close(entry: Open, how: "close" | "escape" | "scrim" | "removed"): void {
  const at = stack.indexOf(entry);
  if (at < 0) return;
  for (const over of stack.slice(at + 1).reverse()) close(over, "removed");
  stack.splice(at, 1);
  if (stack.length === 0) { observer?.disconnect(); observer = null; }
  for (const element of entry.inerted) element.inert = false;
  for (const element of entry.released) if (element.isConnected) element.inert = true;
  entry.scrim.remove();
  entry.panel.hidden = true;
  entry.panel.classList.remove("k-grow-in", "as-sheet", "stacked");
  restoreFocus(entry.trigger);
  entry.onClose?.(how);
}

/** An overlay whose panel a re-render or navigation removed settles as cancelled and gives the page back. */
export function releaseRemoved(): void {
  for (const entry of stack.slice().reverse()) if (!entry.panel.isConnected) close(entry, "removed");
  if (stack.length === 0) { observer?.disconnect(); observer = null; }
}
let observer: MutationObserver | null = null;
function watchRemovals(): void {
  if (observer !== null || typeof MutationObserver === "undefined") return;
  observer = new MutationObserver(() => { if (stack.some(entry => !entry.panel.isConnected)) releaseRemoved(); });
  observer.observe(document.body, { childList: true, subtree: true });
}

/** Close every open overlay (a navigation, a re-render): each settles as cancelled. */
export function closeAll(how: "close" | "removed" = "removed"): void {
  for (const entry of stack.slice().reverse()) close(entry, how);
}

function visible(element: HTMLElement | null | undefined): element is HTMLElement {
  return element !== null && element !== undefined && element.isConnected && element.getClientRects().length > 0;
}
function restoreFocus(trigger: HTMLElement | null): void {
  const open = trigger?.getAttribute("data-k-open");
  if (visible(trigger)) { trigger.focus(); return; }
  const twin = open ? Array.from(document.querySelectorAll<HTMLElement>(`[data-k-open="${CSS.escape(open)}"]`)).find(visible) : undefined;
  (twin ?? Array.from(document.querySelectorAll<HTMLElement>(".k-dock .k-btn")).find(visible))?.focus();
}

function trapTab(event: KeyboardEvent): void {
  const top = stack[stack.length - 1];
  if (!top) return;
  if (event.key === "Escape") { event.preventDefault(); close(top, "escape"); return; }
  if (event.key !== "Tab") return;
  const items = Array.from(top.panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(visible);
  if (items.length === 0) { event.preventDefault(); top.panel.focus(); return; }
  const first = items[0]!, last = items[items.length - 1]!;
  if (event.shiftKey && (document.activeElement === first || document.activeElement === top.panel)) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}

// ---- menus a composer builds ------------------------------------------------------------------------------------

/** A menu of actions: a popover by its trigger at a desk, a bottom sheet on a phone. */
export function openMenu(trigger: HTMLElement, title: string, items: ReadonlyArray<{ label: string; current?: boolean; act: () => void }>): () => void {
  const phone = isPhone();
  const panel = document.createElement("div");
  const titleId = `k-menu-${Math.random().toString(36).slice(2, 8)}`;
  panel.className = phone ? "k-sheet" : "k-pop k-pop-menu";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-labelledby", titleId);
  const head = document.createElement("div");
  head.className = phone ? "k-sheet-h" : "k-pop-h";
  const heading = document.createElement(phone ? "h2" : "h3");
  heading.id = titleId;
  heading.textContent = title;
  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.className = "k-btn k-btn-ghost k-btn-sm k-btn-icon";
  closeButton.setAttribute("aria-label", "Close");
  closeButton.setAttribute("data-k-close", "");
  closeButton.textContent = "×";
  head.append(heading, closeButton);
  const menu = document.createElement("div");
  menu.className = "k-menu";
  let done: () => void = () => {};
  for (const item of items) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = item.current ? `${item.label} · current` : item.label;
    if (item.current) button.setAttribute("aria-current", "true");
    button.addEventListener("click", () => { done(); item.act(); });
    menu.append(button);
  }
  panel.append(head, menu);
  done = openOverlay(panel, trigger, { onClose: () => panel.remove() });
  return done;
}

// ---- install ----------------------------------------------------------------------------------------------------

let installed = false;
const savedFaces = new WeakMap<HTMLButtonElement, ChildNode[]>();
function trackFocusModality(): void {
  const root = document.documentElement;
  root.classList.add("k-js");
  document.addEventListener("keydown", event => { if (event.key === "Tab" || event.key === "F6") root.classList.add("k-kbd"); }, true);
  document.addEventListener("pointerdown", () => { root.classList.remove("k-kbd"); }, true);
}

export function installKitBehavior(): void {
  if (installed || typeof document === "undefined") return;
  installed = true;
  document.addEventListener("input", event => {
    const target = event.target;
    if (target instanceof HTMLTextAreaElement && target.classList.contains("k-composer-ta")) composerSync(target);
  });
  document.addEventListener("click", event => {
    const target = event.target as Element | null;
    if (target === null) return;
    const gated = target.closest<HTMLButtonElement>('.k-send[data-gate][aria-disabled="true"]');
    if (gated) { event.preventDefault(); return; }
    const opener = target.closest<HTMLElement>("[data-k-open]");
    if (opener) {
      const panel = document.getElementById(opener.dataset["kOpen"] ?? "");
      if (panel) { event.preventDefault(); openOverlay(panel, opener); }
      return;
    }
    if (target.closest("[data-k-close]")) {
      const top = stack[stack.length - 1];
      if (top && top.panel.contains(target)) { event.preventDefault(); close(top, "close"); }
      return;
    }
    if (target.closest("[data-k-print]")) { event.preventDefault(); window.print(); }
  });
  document.addEventListener("submit", event => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || event.defaultPrevented) return;
    const button = (event.submitter instanceof HTMLButtonElement ? event.submitter : null) ?? form.querySelector<HTMLButtonElement>("button[type=submit][data-k-busy]");
    const busy = button?.dataset["kBusy"];
    if (button === null || button === undefined || busy === undefined) return;
    if (form.getAttribute("aria-busy") === "true") { event.preventDefault(); return; }
    form.setAttribute("aria-busy", "true");
    const face = button.querySelector(".k-face");
    if (face !== null) {
      savedFaces.set(button, Array.from(face.childNodes));
      face.replaceChildren(Object.assign(document.createElement("span"), { className: "k-spin" }), document.createTextNode(busy));
      face.firstElementChild?.setAttribute("aria-hidden", "true");
    }
    button.classList.add("busy");
  });
  window.addEventListener("pageshow", () => {
    for (const form of document.querySelectorAll<HTMLFormElement>("form[aria-busy=true]")) {
      form.removeAttribute("aria-busy");
      for (const button of Array.from(Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements")!.get!.call(form) as HTMLFormControlsCollection)) {
        if (!(button instanceof HTMLButtonElement) || !button.classList.contains("busy") || button.dataset["kBusy"] === undefined) continue;
        button.classList.remove("busy");
        const face = button.querySelector(".k-face");
        const saved = savedFaces.get(button);
        if (face !== null && saved !== undefined) face.replaceChildren(...saved);
      }
    }
  });
  document.addEventListener("keydown", trapTab, true);
  trackFocusModality();
  const syncAll = (): void => { releaseRemoved(); for (const textarea of document.querySelectorAll<HTMLTextAreaElement>(".k-composer-ta")) composerWatch(textarea); };
  window.addEventListener("standing-orders:workspace-rendered", syncAll);
  window.visualViewport?.addEventListener("resize", trackKeyboard);
  window.visualViewport?.addEventListener("scroll", trackKeyboard);
  syncAll();
}
