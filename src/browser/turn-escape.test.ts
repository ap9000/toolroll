import { expect, test } from "vitest";
import { bareEscape } from "./turn-escape.js";

test("a dismissal, composition, held key or Stop all never stops a turn", () => {
  const esc = { key: "Escape", keyCode: 27, isComposing: false, defaultPrevented: false, repeat: false, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false };
  expect(bareEscape(esc)).toBe(true);
  for (const change of [{ defaultPrevented: true }, { isComposing: true }, { repeat: true }, { keyCode: 229 }, { metaKey: true }, { key: "Enter" }])
    expect(bareEscape({ ...esc, ...change })).toBe(false);
});
