// @vitest-environment happy-dom
/** Behavioral and security tests for DirectChatDetail: layout, work folding, timeline, live updates, scroll, composer, attachments, and Changes panel. */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DirectChatDetailView } from "../views/direct-chat-view.js";
import type { BrowserDirectChatDetailView } from "../views/extra-types.js";
import { composeDirectChatPrompt, parseUserPromptAttachments } from "./helpers.js";

let host: HTMLElement;
let root: Root;

const THREAD_ID = "a".repeat(32);
const ARTIFACT_ID = "b".repeat(32);

function baseView(overrides: Partial<BrowserDirectChatDetailView> = {}): BrowserDirectChatDetailView {
  return {
    kind: "direct-chat-detail",
    id: THREAD_ID,
    title: "Check tax calculation",
    project: "shop",
    provider: "claude",
    pickerProvider: "claude",
    providerLabel: "Claude",
    modelId: "opus",
    effort: "high",
    models: [{ provider: "claude", id: "opus", label: "Opus", efforts: ["low", "medium", "high"], defaultEffort: "high" }],
    agents: [{ id: "claude", label: "Claude", ready: true, mark: null, reason: null, fix: null }],
    attachments: [],
    running: false,
    isLegacy: false,
    turns: [],
    diff: { unread: false, changedFiles: [], diffText: "", truncated: false },
    ships: [],
    reviewAgain: false,
    requestId: "1".repeat(32),
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

test("folds finished work into 'Worked for 16s, 3 steps', keeps failed step visible outside fold, and renders timeline in order", async () => {
  const view = baseView({
    turns: [
      {
        id: "t1",
        status: "completed",
        statusLabel: "Finished",
        userPrompt: "Check the tax bug",
        assistantText: "Found it.",
        errorText: null,
        createdAt: "2026-12-20T10:00:00.000Z",
        finishedAt: "2026-12-20T10:00:16.000Z",
        provider: "claude",
        providerLabel: "Claude",
        tools: [
          { id: "s1", ordinal: 1, name: "Read", detail: "src/checkout/tax.js", status: "done", updatedAt: "2026-12-20T10:00:02.000Z" },
          { id: "s2", ordinal: 2, name: "Run", detail: "npm test", status: "error", updatedAt: "2026-12-20T10:00:08.000Z" },
          { id: "s3", ordinal: 3, name: "Edit", detail: "src/checkout/total.js", status: "done", updatedAt: "2026-12-20T10:00:12.000Z" },
        ],
        timeline: [
          { kind: "text", text: "Checking the checkout files." },
          { kind: "tool", id: "s1" },
          { kind: "tool", id: "s2" },
          { kind: "tool", id: "s3" },
          { kind: "text", text: "Fixed the quantity bug in `src/checkout/total.js`." },
        ],
      },
    ],
  });

  await act(async () => root.render(createElement(DirectChatDetailView, { view })));

  // Lead layout: no outlined turn cards, agent face + name once
  expect(host.querySelectorAll(".card")).toHaveLength(0);
  expect(host.querySelectorAll('[data-from="user"]')).toHaveLength(1);
  expect(host.querySelectorAll('[data-from="assistant"]')).toHaveLength(1);
  expect(host.querySelectorAll('[data-from="assistant"] [data-agent-face="claude"]')).toHaveLength(1);

  // Folded summary matches Lead style and is closed by default
  const fold = host.querySelector<HTMLDetailsElement>("details.lc-fold")!;
  expect(fold.open).toBe(false);
  expect(fold.querySelector("summary")?.textContent).toContain("Worked for 16s, 3 steps");

  // Failed step is visible right below the fold without opening
  const failedOutside = host.querySelector(".dc-failed-steps [data-work-failed]");
  expect(failedOutside?.textContent).toContain("Ran npm test.");
  expect(failedOutside?.textContent).toContain("Failed");

  // Steps inside fold have plain English labels
  const foldText = fold.querySelector(".lc-fold-body")?.textContent ?? "";
  expect(foldText).toContain("Read src/checkout/tax.js");
  expect(foldText).toContain("Edited src/checkout/total.js");
  expect(foldText).toContain("Checking the checkout files.");

  // Final answer from timeline is rendered visibly outside the fold
  expect(host.querySelector(".dc-turn-work > .lc-body")?.textContent).toContain("Fixed the quantity bug");
});

test("while working: work is open, live row names actual step (never 'Working on it'), Send swaps to Stop and typing queues a follow-up", async () => {
  const fetcher = vi.fn(async (...call: [url: string, init?: RequestInit]) => {
    const [url] = call;
    if (url.endsWith("/messages")) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          queued: true,
          queuedFollowUp: {
            requestId: "9".repeat(32),
            prompt: "Also check rounding",
            queuedAt: "2026-12-20T10:00:10.000Z",
          },
        }),
      };
    }
    return { ok: true, json: async () => ({ thread: { running: true }, turns: [] }) };
  });
  vi.stubGlobal("fetch", fetcher);

  const view = baseView({
    running: true,
    turns: [
      {
        id: "t-live",
        status: "running",
        statusLabel: "Working",
        userPrompt: "Fix checkout tests",
        assistantText: "",
        errorText: null,
        createdAt: "2026-12-20T10:00:00.000Z",
        liveActivity: "Working on it",
        tools: [
          { id: "s1", ordinal: 1, name: "Read", detail: "src/checkout/tax.js", status: "done", updatedAt: "2026-12-20T10:00:02.000Z" },
          { id: "s2", ordinal: 2, name: "Run", detail: "npm test", status: "running", updatedAt: "2026-12-20T10:00:04.000Z" },
        ],
      },
    ],
  });

  await act(async () => root.render(createElement(DirectChatDetailView, { view })));

  // Open steps + live row naming actual tool
  expect(host.querySelector('[data-direct-chat-work="open"]')).not.toBeNull();
  expect(host.querySelector('[data-direct-chat-step="s1"]')?.textContent).toBe("Read src/checkout/tax.js");
  const liveStatus = host.querySelector("[data-live-status]")?.textContent ?? "";
  expect(liveStatus).toBe("Running npm test");
  expect(liveStatus).not.toMatch(/working on it/i);

  // Stop is shown while empty; send is hidden until typing
  expect(host.querySelector("[data-direct-chat-stop]")).not.toBeNull();
  const submitBtn = host.querySelector<HTMLButtonElement>('form[action$="/reply"] button[type="submit"]')!;
  expect(submitBtn.classList.contains("dc-send-hidden")).toBe(true);

  // Typing reveals Send beside Stop and submits follow-up with queueIfRunning=1
  const ta = host.querySelector<HTMLTextAreaElement>("#direct-chat-reply")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, "Also check rounding");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(submitBtn.classList.contains("dc-send-hidden")).toBe(false);

  // Shift+Enter does NOT submit; Enter submits follow-up
  const shiftEnter = new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true });
  await act(async () => { ta.dispatchEvent(shiftEnter); });
  expect(fetcher).not.toHaveBeenCalled();

  await act(async () => {
    ta.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  const msgCall = fetcher.mock.calls.find(([url]) => String(url).endsWith("/messages"));
  expect(msgCall).toBeDefined();
  expect(String(msgCall?.[1]?.body)).toContain("queueIfRunning=1");
  expect(String(msgCall?.[1]?.body)).toContain("Also+check+rounding");

  // Waiting follow-up renders with "Will be read next"
  const waiting = host.querySelector("[data-direct-chat-queued-followup]");
  expect(waiting?.textContent).toContain("Also check rounding");
  expect(waiting?.textContent).toContain("Will be read next");
});

test("a message whose answer was lost keeps its id, also after a reload or once the reply ends, until its words change", async () => {
  const requests: string[] = [];
  let answer: () => Response = () => { throw new TypeError("Failed to fetch"); };
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (!url.endsWith("/messages")) return new Response("{}", { status: 503 });
    requests.push(new URLSearchParams(String(init?.body)).get("request")!);
    return answer();
  });
  vi.stubGlobal("fetch", fetcher);
  const turnOf = (status: "running" | "completed") => ({ id: "t1", status, statusLabel: "", userPrompt: "Check the totals", assistantText: "", errorText: null, createdAt: "2026-12-20T10:00:00.000Z", tools: [] });
  const show = (running: boolean) => act(async () => root.render(createElement(DirectChatDetailView, {
    view: baseView({ running, requestId: "2".repeat(32), turns: running ? [turnOf("running")] : [turnOf("completed")] }) })));
  const box = () => host.querySelector<HTMLTextAreaElement>("#direct-chat-reply")!;
  const write = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
  const send = () => act(async () => { box().form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await show(true);
  await write("Also check refunds");
  await send();
  expect(host.textContent).toContain("Delivery isn’t confirmed");
  answer = () => new Response("<h1>Bad gateway</h1>", { status: 502 });
  await send();
  await act(async () => root.unmount());
  root = createRoot(host);
  // The page is opened again, and the reply it waited for is over.
  await show(false);
  expect(box().value).toBe("Also check refunds");
  await send();
  expect(new Set(requests).size).toBe(1);
  expect(requests).toHaveLength(3);
  await show(true);
  await write("Also check refunds and fees");
  await send();
  expect(requests[3]).not.toBe(requests[0]);
  // A plain no is an answer. The next try is a message of its own.
  answer = () => Response.json({ ok: false, error: "Your access changed. Nothing was sent." }, { status: 403 });
  await send();
  answer = () => Response.json({ ok: true, threadId: THREAD_ID, turnId: "9".repeat(32), room: "r" });
  await send();
  expect(requests[4]).toBe(requests[3]);
  expect(requests[5]).not.toBe(requests[4]);
  expect(box().value).toBe("");
  await write("Also check refunds and fees");
  await send();
  expect(new Set(requests.slice(5)).size).toBe(2);
});

test.each(["a turn of its own", "a turn with other messages", "the waiting messages"])("words that arrived in %s after a lost answer can be sent again as a new message", async where => {
  const requests: string[] = [];
  let answer: () => Response = () => { throw new TypeError("Failed to fetch"); };
  let detail: (() => object) | null = null;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (!url.endsWith("/messages")) return detail ? Response.json(detail()) : new Response("{}", { status: 503 });
    requests.push(new URLSearchParams(String(init?.body)).get("request")!);
    return answer();
  }));
  const turn = (id: string, userPrompt: string, requestId?: string) => ({ id, status: "completed" as const, statusLabel: "", ...(requestId ? { requestId } : {}), userPrompt, assistantText: "", errorText: null, createdAt: "2026-12-20T10:00:00.000Z", tools: [] });
  const show = (more: Partial<BrowserDirectChatDetailView>) => act(async () => root.render(createElement(DirectChatDetailView, { view: baseView({ running: true, turns: [turn("t1", "Start")], ...more }) })));
  const box = () => host.querySelector<HTMLTextAreaElement>("#direct-chat-reply")!;
  const write = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
  const send = () => act(async () => { box().form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await show({});
  await write("Continue");
  if (where === "a turn of its own") {
    await send();
    expect(box().value).toBe("Continue");
    await show({ turns: [turn("t1", "Start"), turn("t2", "Continue", requests[0])] });
  } else {
    // The page looks for itself as soon as the answer is lost.
    detail = () => ({ turns: [turn("t1", "Start"), ...(where === "the waiting messages" ? [] : [turn("t2", "Check tax\n\nContinue")])], arrived: [requests[0]] });
    await send();
    await act(async () => { await vi.waitFor(() => expect(box().value).toBe("")); });
  }
  const first = requests[0]!;
  expect(box().value).toBe("");
  await write("Continue");
  answer = () => Response.json({ ok: true, threadId: THREAD_ID, turnId: "9".repeat(32), room: "r" });
  await send();
  expect(requests).toHaveLength(2);
  expect(requests[1]).not.toBe(first);
});

test("waiting follow-up shows Remove when host provides removeAction, and stopped turn shows 'You stopped this answer.'", async () => {
  const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
  vi.stubGlobal("fetch", fetcher);

  const view = baseView({
    running: false,
    turns: [{
      id: "t-stop",
      status: "stopped",
      statusLabel: "Stopped",
      userPrompt: "Scan the repo",
      assistantText: "Checked src/a.js so far.",
      errorText: null,
    }],
    queuedFollowUp: {
      requestId: "5".repeat(32),
      prompt: "Focus on tax.js instead",
      queuedAt: "2026-12-20T10:00:05.000Z",
      held: null,
      removeAction: `/engine/direct-chats/${THREAD_ID}/queue/remove`,
    },
  });

  await act(async () => root.render(createElement(DirectChatDetailView, { view })));
  expect(host.querySelector("[data-stopped-answer]")?.textContent).toBe("You stopped this answer.");
  const removeBtn = host.querySelector<HTMLButtonElement>("[data-direct-chat-remove-followup]")!;
  expect(removeBtn.textContent).toContain("Remove");
  await act(async () => { removeBtn.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(fetcher).toHaveBeenCalledWith(
    `/engine/direct-chats/${THREAD_ID}/queue/remove`,
    expect.objectContaining({ method: "POST" }),
  );
});

test("uploads a picture via POST /engine/direct-chats/<id>/attachments, previews it, formats WorkbenchStore reference text, and renders pictures in sent bubbles", async () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const artifactUrl = `/engine/direct-chats/${THREAD_ID}/artifacts/${ARTIFACT_ID}`;
  const fetcher = vi.fn(async (url: string) => {
    if (url.endsWith("/attachments")) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          cloneRelativePath: ".toolroll-attachments/bbbbbbbb-checkout.png",
          artifact: {
            id: ARTIFACT_ID,
            kind: "attachment",
            filename: "checkout.png",
            mimeType: "image/png",
            byteSize: pngBytes.length,
            url: artifactUrl,
            sourcePath: ".toolroll-attachments/bbbbbbbb-checkout.png",
            createdAt: "2026-12-20T10:00:00.000Z",
          },
        }),
      };
    }
    return { ok: false, json: async () => ({}) };
  });
  vi.stubGlobal("fetch", fetcher);

  const view = baseView({
    attachments: [{
      id: ARTIFACT_ID,
      kind: "attachment",
      filename: "checkout.png",
      mimeType: "image/png",
      byteSize: 2048,
      url: artifactUrl,
      sourcePath: ".toolroll-attachments/bbbbbbbb-checkout.png",
      createdAt: "2026-12-20T10:00:00.000Z",
    }],
    turns: [{
      id: "t-img",
      status: "completed",
      statusLabel: "Finished",
      userPrompt: "[Attachment: checkout.png](.toolroll-attachments/bbbbbbbb-checkout.png) What is wrong in this screenshot?",
      assistantText: "The total shows NaN.",
      errorText: null,
    }],
  });

  await act(async () => root.render(createElement(DirectChatDetailView, { view })));

  // Sent bubble renders the picture instead of raw `[Attachment: ...](...)` text
  const sentImg = host.querySelector<HTMLImageElement>("[data-direct-chat-sent-images] img");
  expect(sentImg?.getAttribute("src")).toBe(artifactUrl);
  expect(host.querySelector('[data-from="user"]')?.textContent).toContain("What is wrong in this screenshot?");
  expect(host.querySelector('[data-from="user"]')?.textContent).not.toContain("[Attachment:");

  // Choosing a file uploads via POST /engine/direct-chats/<id>/attachments and shows preview before sending
  const file = new File([pngBytes], "checkout.png", { type: "image/png" });
  const input = host.querySelector<HTMLInputElement>("[data-direct-chat-file-input]")!;
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(fetcher).toHaveBeenCalledWith(
    `/engine/direct-chats/${THREAD_ID}/attachments`,
    expect.objectContaining({ method: "POST" }),
  );
  expect(host.querySelector("[data-direct-chat-attachment-previews] img")).not.toBeNull();
  const hiddenPrompt = host.querySelector<HTMLInputElement>('form[action$="/reply"] input[name="prompt"]')!;
  expect(hiddenPrompt.value).toBe("Attached images in this workspace:\n- .toolroll-attachments/bbbbbbbb-checkout.png");

  // Exact WorkbenchStore prompt format round-trips cleanly
  const composed = composeDirectChatPrompt("Check this", [{
    id: ARTIFACT_ID,
    filename: "checkout.png",
    mimeType: "image/png",
    byteSize: 9,
    url: artifactUrl,
    cloneRelativePath: ".toolroll-attachments/bbbbbbbb-checkout.png",
  }]);
  expect(composed).toBe("Check this\n\nAttached images in this workspace:\n- .toolroll-attachments/bbbbbbbb-checkout.png");
  const parsed = parseUserPromptAttachments(composed, view.attachments);
  expect(parsed.text).toBe("Check this");
  expect(parsed.attachments).toHaveLength(1);
  expect(parsed.attachments[0]?.url).toBe(artifactUrl);
});

test("security guard: untrusted attachment URLs never become images in sent bubbles", () => {
  const maliciousPrompt = "[Attachment: x.png](https://evil.test/track.png) [Attachment: y.png](javascript:alert(1)) Hello";
  const parsed = parseUserPromptAttachments(maliciousPrompt, [
    {
      id: ARTIFACT_ID,
      kind: "attachment",
      filename: "x.png",
      mimeType: "image/png",
      byteSize: 100,
      url: "https://evil.test/track.png",
      sourcePath: ".toolroll-attachments/11111111-x.png",
      createdAt: "2026-12-20T10:00:00.000Z",
    },
  ]);
  expect(parsed.attachments).toHaveLength(0);
  // Even a matching .toolroll-attachments path with an untrusted server URL never produces a non-engine img URL
  const forgedUrl = parseUserPromptAttachments("[Attachment: x.png](.toolroll-attachments/11111111-x.png)", [
    {
      id: ARTIFACT_ID,
      kind: "attachment",
      filename: "x.png",
      mimeType: "image/png",
      byteSize: 100,
      url: "https://evil.test/track.png",
      sourcePath: ".toolroll-attachments/11111111-x.png",
      createdAt: "2026-12-20T10:00:00.000Z",
    },
  ]);
  expect(forgedUrl.attachments[0]?.url).toBeNull();
  expect(forgedUrl.attachments[0]?.isImage).toBe(false);
});

test("Changes side panel opens from header toggle or clicking an inline file link in an answer, and exposes Review Ship and Keep branch", async () => {
  const diffText = [
    "diff --git a/src/checkout/total.js b/src/checkout/total.js",
    "--- a/src/checkout/total.js",
    "+++ b/src/checkout/total.js",
    "@@ -1,2 +1,2 @@",
    "-sum += line.price;",
    "+sum += line.price * line.qty;",
  ].join("\n");

  const view = baseView({
    turns: [{
      id: "t-fix",
      status: "completed",
      statusLabel: "Finished",
      userPrompt: "Fix total",
      assistantText: "Updated `src/checkout/total.js`.",
      errorText: null,
    }],
    diff: { unread: false, changedFiles: ["src/checkout/total.js"], diffText, truncated: false },
  });

  await act(async () => root.render(createElement(DirectChatDetailView, { view })));

  const panel = host.querySelector<HTMLElement>("[data-direct-chat-changes-panel]")!;
  expect(panel.dataset["open"]).toBe("0");

  // Clicking the inline file link opens the Changes panel
  const fileLink = host.querySelector<HTMLButtonElement>('[data-direct-chat-file-link="src/checkout/total.js"]')!;
  await act(async () => { fileLink.click(); });
  expect(panel.dataset["open"]).toBe("1");
  expect(panel.textContent).toContain("Review Ship");
  expect(panel.textContent).toContain("Keep branch");
  expect(panel.querySelector("pre[data-direct-chat-diff]")?.textContent).toContain("line.price * line.qty");
});

test("scroll container opens at bottom and shows 'Jump to latest' when reader scrolls up", async () => {
  const view = baseView({
    turns: [{
      id: "t1",
      status: "completed",
      statusLabel: "Finished",
      userPrompt: "Hi",
      assistantText: "Hello",
      errorText: null,
    }],
  });

  await act(async () => root.render(createElement(DirectChatDetailView, { view })));

  const scrollBody = host.querySelector<HTMLDivElement>("[data-direct-chat-scroll-body]")!;
  Object.defineProperty(scrollBody, "scrollHeight", { value: 2000, configurable: true });
  Object.defineProperty(scrollBody, "clientHeight", { value: 600, configurable: true });
  scrollBody.scrollTop = 1400;
  await act(async () => { scrollBody.dispatchEvent(new Event("scroll")); });
  expect(host.querySelector("[data-jump-latest]")).toBeNull();

  // Reader scrolls up -> "Jump to latest" appears
  scrollBody.scrollTop = 200;
  await act(async () => { scrollBody.dispatchEvent(new Event("scroll")); });
  const jump = host.querySelector<HTMLButtonElement>("[data-jump-latest]")!;
  expect(jump).not.toBeNull();
  expect(jump.textContent).toContain("Jump to latest");

  // Clicking returns to bottom and hides button
  await act(async () => { jump.click(); });
  expect(scrollBody.scrollTop).toBe(2000);
  expect(host.querySelector("[data-jump-latest]")).toBeNull();
});

test("live updates stream new steps and words without reloading via the running refresh path", async () => {
  vi.useFakeTimers();
  try {
    let tick = 0;
    const fetcher = vi.fn(async () => {
      tick += 1;
      if (tick === 1) {
        return {
          ok: true,
          json: async () => ({
            thread: { title: "Check tax calculation", provider: "claude", providerLabel: "Claude", modelId: "opus", running: true },
            turns: [{
              id: "t-stream",
              status: "running",
              userPrompt: "Check tax",
              assistantText: "Reading the tax module now…",
              errorText: null,
              createdAt: "2026-12-20T10:00:00.000Z",
              tools: [
                { id: "s1", ordinal: 1, name: "Read", detail: "src/checkout/tax.js", status: "done", updatedAt: "2026-12-20T10:00:02.000Z" },
                { id: "s2", ordinal: 2, name: "Run", detail: "npm test", status: "running", updatedAt: "2026-12-20T10:00:04.000Z" },
              ],
            }],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          thread: { title: "Check tax calculation", provider: "claude", providerLabel: "Claude", modelId: "opus", running: false },
          turns: [{
            id: "t-stream",
            status: "completed",
            userPrompt: "Check tax",
            assistantText: "The tax rate is **8.25%**.",
            errorText: null,
            createdAt: "2026-12-20T10:00:00.000Z",
            finishedAt: "2026-12-20T10:00:08.000Z",
            tools: [
              { id: "s1", ordinal: 1, name: "Read", detail: "src/checkout/tax.js", status: "done", updatedAt: "2026-12-20T10:00:02.000Z" },
              { id: "s2", ordinal: 2, name: "Run", detail: "npm test", status: "done", updatedAt: "2026-12-20T10:00:06.000Z" },
            ],
          }],
        }),
      };
    });
    vi.stubGlobal("fetch", fetcher);

    const view = baseView({
      running: true,
      turns: [{
        id: "t-stream",
        status: "running",
        statusLabel: "Working",
        userPrompt: "Check tax",
        assistantText: "",
        errorText: null,
        createdAt: "2026-12-20T10:00:00.000Z",
        tools: [],
      }],
    });

    await act(async () => root.render(createElement(DirectChatDetailView, { view })));
    expect(host.querySelector("[data-live-status]")?.textContent).toBe("Thinking");

    // First live update: new step and partial words appear in place
    await act(async () => { await vi.advanceTimersByTimeAsync(1300); });
    expect(host.textContent).toContain("Read src/checkout/tax.js");
    expect(host.textContent).toContain("Reading the tax module now");
    expect(host.querySelector("[data-live-status]")?.textContent).toBe("Running npm test");

    // Second live update: turn completes, work folds into "Worked for 8s, 2 steps", markdown renders
    await act(async () => { await vi.advanceTimersByTimeAsync(1300); });
    expect(host.querySelector("details.lc-fold summary")?.textContent).toContain("Worked for 8s, 2 steps");
    expect(host.querySelector("strong")?.textContent).toBe("8.25%");
    expect(host.querySelector("[data-live-status]")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("typing / opens the slash-command menu, arrows and Enter pick a command, Escape closes it, and the context meter shows real usage", async () => {
  const view = baseView({
    slashCommands: [
      { name: "compact", usage: "/compact [note]", description: "Compact this chat", kind: "builtin", argsHint: "[note]" },
      { name: "model", usage: "/model [id]", description: "Show or switch the model", kind: "builtin", argsHint: "[model-id]" },
      { name: "usage", usage: "/usage", description: "Inspect usage in the terminal", kind: "terminal", opensInTerminal: true },
    ],
    usage: { inputTokens: 3000, outputTokens: 400, cacheReadTokens: 0, cacheCreationTokens: 0, contextTokens: 50000, contextWindow: 200000, thinkingTokens: 0, costUsd: null },
  });
  await act(async () => root.render(createElement(DirectChatDetailView, { view })));

  const meter = host.querySelector("[data-direct-chat-context-meter]");
  expect(meter?.textContent).toBe("25% · 50k / 200k");

  const ta = host.querySelector<HTMLTextAreaElement>("#direct-chat-reply")!;
  const type = async (text: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, text);
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const key = async (k: string) => {
    const event = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true });
    await act(async () => { ta.dispatchEvent(event); });
    return event;
  };
  const options = () => [...host.querySelectorAll("[data-direct-chat-slash-menu] [role=option]")].map(o => o.getAttribute("data-slash-option"));

  expect(host.querySelector("[data-direct-chat-slash-menu]")).toBeNull();
  await type("/");
  expect(options()).toEqual(["compact", "model", "usage"]);
  await type("/mo");
  expect(options()).toEqual(["model"]);

  await type("/");
  await key("ArrowDown");
  expect(host.querySelector('[data-slash-option="model"]')?.getAttribute("aria-selected")).toBe("true");
  const enter = await key("Enter");
  expect(enter.defaultPrevented).toBe(true);
  expect(ta.value).toBe("/model ");
  expect(host.querySelector("[data-direct-chat-slash-menu]")).toBeNull();

  await type("/");
  expect(host.querySelector("[data-direct-chat-slash-menu]")).not.toBeNull();
  await key("Escape");
  expect(host.querySelector("[data-direct-chat-slash-menu]")).toBeNull();

  // A path is not a command menu query once it has more than the command name.
  await type("/src/app.ts");
  expect(host.querySelector("[data-direct-chat-slash-menu]")).toBeNull();
});
