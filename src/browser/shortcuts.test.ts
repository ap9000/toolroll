// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest";
import { bindingKey, readBindings, saveBinding, storageKey } from "./bindings.js";
import { installShortcuts } from "./shortcuts.js";

let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  localStorage.clear();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

test("remaps update immediately and on restart, with account isolation and no ambiguous chord", () => {
  const drawer = vi.fn();
  window.addEventListener("so:terminals", drawer);
  try {
    stop = installShortcuts("alex");
    const press = (key: string) => document.dispatchEvent(new KeyboardEvent("keydown", { key }));
    press("g"); press("j");
    expect(drawer).toHaveBeenCalledTimes(1);
    drawer.mockClear();
    expect(saveBinding("alex", "g j", "a")).toBeTruthy();
    expect(saveBinding("alex", "g j", "g")).toBeTruthy();
    expect(saveBinding("alex", "g j", "1")).toBeTruthy();
    expect(saveBinding("alex", "g j", "Cmd+T")).toBeTruthy();
    expect(saveBinding("alex", "g j", "v")).toBeNull();
    expect(readBindings("alex")).toEqual({ "g j": "v" });
    expect(readBindings("lee")).toEqual({});
    press("g"); press("j");
    expect(drawer).not.toHaveBeenCalled();
    press("v");
    stop();
    stop = installShortcuts("alex");
    press("v");
    expect(drawer).toHaveBeenCalledTimes(2);
    localStorage.setItem(storageKey("lee"), '{"n":"a"}');
    expect(readBindings("lee")).toEqual({});
  } finally { window.removeEventListener("so:terminals", drawer); }
});

test("browser commands, editors and composition keep their keys", () => {
  stop = installShortcuts();
  for (const key of "n12345bijt[]") {
    const event = new KeyboardEvent("keydown", { key, metaKey: true, cancelable: true });
    document.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(bindingKey(event, false)).toBeNull();
    expect(bindingKey(event, true)).toBe("⌘" + key.toUpperCase());
  }
  const editor = document.createElement("textarea");
  document.body.append(editor);
  for (const [target, isComposing] of [[editor, false], [document, true], [document, false]] as const) {
    const event = new KeyboardEvent("keydown", { key: "/", metaKey: true, cancelable: true, bubbles: true, isComposing });
    target.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(target === document && !isComposing);
  }
});
