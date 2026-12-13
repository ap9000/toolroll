// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, test } from "vitest";
import { KWorkConversation } from "./ui/kit/index.js";
import { samples } from "./views/kit-gallery.js";

test.each([
  ["gallery", samples.KWorkConversation, "conversation"],
  ["thread", createElement(KWorkConversation, { url: null, live: false }), "terminal"],
] as const)("selecting Terminal in a %s respects the saved view policy", (_, example, expected) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  const root = createRoot(host);
  const key = "toolroll.agent.view";
  window.localStorage.setItem(key, "conversation");
  try {
    act(() => root.render(example));
    act(() => host.querySelectorAll("button")[1]!.click());
    expect(window.localStorage.getItem(key)).toBe(expected);
  } finally {
    act(() => root.unmount());
    window.localStorage.removeItem(key);
  }
});
