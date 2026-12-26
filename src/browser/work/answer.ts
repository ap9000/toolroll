/**
 * Answer a question in place. Replacing the page ends the listener and discards any late response.
 * The POST itself continues because the server may already have taken the answer.
 */
import { loadDocument } from "../navigate.js";

export type AnswerDeps = { fetch: typeof fetch; load: (href: string) => void };

export function answerWork(signal: AbortSignal, deps: AnswerDeps = { fetch: (input, init) => fetch(input, init), load: href => loadDocument(href) }): void {
  if (signal.aborted) return;
  document.addEventListener("submit", event => {
    const form = event.target as HTMLFormElement | null;
    if (!form || !form.classList || !form.classList.contains("decide-inline")) return;
    event.preventDefault();
    const card = form.closest("[data-decision-id]");
    const task = card?.closest<HTMLElement>("[data-task-page]");
    const taskId = task?.dataset.taskPage;
    // The action attribute, not form.action: a field named "action" would shadow that property (DOM clobbering).
    const to = new URL(HTMLFormElement.prototype.getAttribute.call(form, "action") || "", window.location.href).href;
    const page = to.replace(/\/answer$/, "");
    const current = (): boolean => !signal.aborted && (!task || (task.isConnected && task.dataset.taskPage === taskId));
    const leave = (): void => { if (current()) deps.load(page); };
    // `new FormData(form)` fires `formdata`, so the shell's key fill adds this tab's key as on any form.
    // The pressed answer's own name and value go with the form, as the browser itself would send them.
    const pressed = (event as SubmitEvent).submitter;
    const told = pressed?.getAttribute("data-answer") ?? null;
    const body = new URLSearchParams(new FormData(form, pressed) as unknown as Record<string, string>).toString();
    deps.fetch(to, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/x-www-form-urlencoded" }, body })
      .then(response => response.text().then(text => ({ response, text })))
      .then(({ response, text }) => {
        if (!current()) return;
        let landed = "";
        try { landed = new URL(response.url).pathname; } catch { /* no address: not the decision's page */ }
        if (!response.ok || landed !== new URL(page, window.location.href).pathname) { leave(); return; }
        if (!card) { leave(); return; }
        // A live read may have removed the card. Bubble once from the card or its original task.
        const target = card.isConnected && card.closest("[data-task-page]") === task ? card : task;
        if (told !== null && target && !target.dispatchEvent(new CustomEvent("decision-answered", { detail: told, bubbles: true, cancelable: true }))) return;
        if (target !== card) return;
        const receipt = new DOMParser().parseFromString(text, "text/html").querySelector(".answered");
        if (receipt) card.replaceChildren(document.importNode(receipt, true)); else card.remove();
      }, leave);
  }, { signal });
}
