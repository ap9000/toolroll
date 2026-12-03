// @vitest-environment happy-dom
/** Selecting an unavailable or refused agent must never send a reply to the previous agent. */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DirectChatDetailView } from "./views/agent-threads-view.js";
import type { BrowserDirectChatDetailView } from "./views/extra-types.js";

let host: HTMLElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

test.each([false, true])("reply stays blocked when the selected agent cannot take over (ready: %s)", async ready => {
  const fetcher = vi.fn(async () => ({ ok: false, json: async () => ({ ok: false, error: "The agent's check expired." }) }));
  vi.stubGlobal("fetch", fetcher);
  const view: BrowserDirectChatDetailView = {
    kind: "direct-chat-detail", id: "chat-1", title: "Review the changes", project: "Sample project",
    provider: "claude", providerLabel: "Claude", modelId: "sonnet", running: false, isLegacy: false,
    turns: [], diff: { unread: false, changedFiles: [], diffText: "", truncated: false }, ships: [], reviewAgain: false, requestId: "1".repeat(32),
    models: [{ provider: "claude", id: "sonnet", label: "Sonnet", efforts: [], defaultEffort: null }],
    agents: [
      { id: "claude", label: "Claude", ready: true, mark: null, reason: null, fix: null },
      { id: "cursor", label: "Cursor", ready, mark: ready ? null : "not installed", reason: ready ? null : "Install Cursor to chat with it.", fix: null },
    ],
  };
  await act(async () => root.render(createElement(DirectChatDetailView, { view })));
  const select = host.querySelector<HTMLSelectElement>("[data-direct-chat-agents]")!;
  await act(async () => { select.value = "cursor"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(fetcher).toHaveBeenCalledTimes(ready ? 1 : 0);
  const form = host.querySelector<HTMLFormElement>('form[action$="/reply"]')!;
  expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
  const submit = new Event("submit", { bubbles: true, cancelable: true });
  await act(async () => { form.dispatchEvent(submit); });
  expect(submit.defaultPrevented).toBe(true);
});
