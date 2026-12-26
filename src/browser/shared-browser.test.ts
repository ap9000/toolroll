// @vitest-environment happy-dom
/**
 * Unit & DOM tests for the Web UI Shared Browser panel (`src/browser/views/shared-browser-panel.tsx`).
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FormToken } from "./ui/post-form.js";
import { SharedBrowserPanel, type SharedBrowserState } from "./views/shared-browser-panel.js";

let root: Root | null = null;
let host: HTMLElement;

interface RecordedRequest {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}

const requests: RecordedRequest[] = [];

function makeState(takeover: boolean): SharedBrowserState {
  return {
    profiles: [
      { id: "default", label: "Default", allowedOrigins: [], activeSession: null },
      {
        id: "work",
        label: "Work",
        allowedOrigins: [],
        activeSession: {
          id: "br-work",
          profile: "work",
          url: "https://developer.apple.com/account",
          origin: "https://developer.apple.com",
          title: "Apple Developer",
          width: 1280,
          height: 820,
          takeover,
          takeoverReason: takeover ? "Human took over from Web" : null,
          updatedAt: "2026-12-01T12:00:00.000Z",
        },
      },
    ],
    activeSession: {
      id: "br-work",
      profile: "work",
      url: "https://developer.apple.com/account",
      origin: "https://developer.apple.com",
      title: "Apple Developer",
      width: 1280,
      height: 820,
      takeover,
      takeoverReason: takeover ? "Human took over from Web" : null,
      updatedAt: "2026-12-01T12:00:00.000Z",
    },
    takeoverOwner: takeover ? "human" : "agent",
    onePasswordAvailable: true,
    latestFrame: {
      url: "/api/browser/frame?session=br-work",
      mime: "image/jpeg",
      width: 1280,
      height: 820,
      updatedAt: "2026-12-01T12:00:00.000Z",
    },
  };
}

let currentTakeover = false;

beforeEach(() => {
  currentTakeover = false;
  requests.length = 0;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string" && init.body.trim().startsWith("{")
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : null;
      requests.push({ url, method, body });

      const json = (data: unknown, status = 200) => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => data,
      });

      if (url === "/api/browser/state") return json(makeState(currentTakeover));
      if (url.startsWith("/api/browser/credentials")) {
        return json({
          sessionId: "br-work",
          origin: "https://developer.apple.com",
          available: true,
          items: [
            {
              id: "itemapple12345",
              title: "Apple Developer",
              vault: "Work",
              domains: ["developer.apple.com"],
              hasOtp: true,
            },
          ],
        });
      }
      if (url === "/api/browser/takeover" && method === "POST") {
        if (typeof body?.["active"] === "boolean") currentTakeover = body["active"];
        return json({ session: makeState(currentTakeover).activeSession, takeoverOwner: currentTakeover ? "human" : "agent" });
      }
      if (url === "/api/browser/fill" && method === "POST") {
        return json({ ok: true, filled: body?.["field"] ?? "password", origin: "https://developer.apple.com" });
      }
      if (url === "/api/browser/close" && method === "POST") {
        return json({ closed: true, sessionId: "br-work" });
      }
      return json({ ok: true });
    }),
  );
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  host.remove();
  vi.unstubAllGlobals();
});

const flush = async () => {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

describe("SharedBrowserPanel Web UI", () => {
  test("renders live frame, toggles takeover with !border styling, forwards clicks, and runs zero-leak 1Password fill", async () => {
    await act(async () => {
      root = createRoot(host);
      root.render(createElement(FormToken.Provider, { value: "csrf-tok" }, createElement(SharedBrowserPanel)));
    });
    await flush();

    // Renders live viewport frame & URL bar
    const img = host.querySelector<HTMLImageElement>("[data-shared-browser-frame]");
    expect(img).not.toBeNull();
    expect(img!.src).toContain("/api/browser/frame?session=br-work");

    // Take over button uses !border Tailwind utility and no warning-colour or yellow classes (the design guard keeps
    // the other name for that colour out of every source)
    const takeoverBtn = host.querySelector<HTMLButtonElement>("[data-shared-browser-takeover]")!;
    expect(takeoverBtn.textContent).toBe("Take over");
    expect(takeoverBtn.className).toContain("!border");
    expect(host.innerHTML).not.toMatch(/\byellow\b|--so-warning|\b(?:text|bg|border|ring|outline|fill|stroke)-warning\b/i);

    // Toggle takeover ON
    await act(async () => {
      takeoverBtn.click();
    });
    await flush();

    expect(requests.some(r => r.url === "/api/browser/takeover" && r.body?.["active"] === true)).toBe(true);
    expect(host.querySelector<HTMLButtonElement>("[data-shared-browser-takeover]")!.textContent).toBe("Hand back to agent");

    // Click viewport forwards normalized x/y coordinates
    const viewport = host.querySelector<HTMLDivElement>("[data-shared-browser-viewport]")!;
    viewport.getBoundingClientRect = () =>
      ({ left: 100, top: 200, width: 400, height: 200, right: 500, bottom: 400, x: 100, y: 200, toJSON: () => ({}) }) as DOMRect;
    await act(async () => {
      viewport.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 300, clientY: 250 }));
    });
    await flush();

    const clickReq = requests.find(r => r.url === "/api/browser/takeover" && r.body?.["kind"] === "click");
    expect(clickReq?.body).toMatchObject({ session: "br-work", kind: "click", x: 0.5, y: 0.25 });
    // A picture half as tall as the panel sits in its middle: the same point is that picture's top edge.
    const picture = host.querySelector<HTMLImageElement>("[data-shared-browser-frame]")!;
    const panel = viewport.getBoundingClientRect();
    Object.defineProperties(picture, { naturalWidth: { value: panel.width * 2, configurable: true }, naturalHeight: { value: panel.height, configurable: true } });
    requests.length = 0;
    await act(async () => {
      viewport.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 300, clientY: 250 }));
    });
    expect(requests.find(r => r.body?.["kind"] === "click")?.body).toMatchObject({ x: 0.5, y: 0 });

    // Open 1Password fill popover (lists domain-matched titles only, zero secrets)
    const opTrigger = host.querySelector<HTMLButtonElement>("[data-shared-browser-1p-trigger]")!;
    await act(async () => {
      opTrigger.click();
    });
    await flush();

    const popover = host.querySelector("[data-shared-browser-1p-popover]")!;
    expect(popover.textContent).toContain("Apple Developer");
    expect(popover.textContent).toContain("Work");

    // 1-click zero-leak password fill
    const fillPw = host.querySelector<HTMLButtonElement>('[data-1p-fill="itemapple12345:password"]')!;
    await act(async () => {
      fillPw.click();
    });
    await flush();

    const fillReq = requests.find(r => r.url === "/api/browser/fill");
    expect(fillReq?.body).toMatchObject({
      session: "br-work",
      itemId: "itemapple12345",
      field: "password",
    });

    // Hand back to agent
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-shared-browser-takeover]")!.click();
    });
    await flush();
    expect(host.querySelector<HTMLButtonElement>("[data-shared-browser-takeover]")!.textContent).toBe("Take over");
  });
});
