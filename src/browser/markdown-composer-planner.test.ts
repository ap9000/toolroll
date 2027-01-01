import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { planMarkdownEdit, planMarkdownPaste, type MarkdownKey } from "./markdown-composer-planner.js";

type Selection = { text: string; start: number; end: number };
type Vector = Selection & { name: string; key?: MarkdownKey; pasted?: string; copies?: number; snippet?: boolean; isComposing: boolean; expected: Selection | null };
const vectors: Vector[] = JSON.parse(readFileSync(new URL("../../test/fixtures/composer-markdown.json", import.meta.url), "utf8"));

test.each(vectors)("Markdown edit preserves draft and UTF-16 selection — $name", ({ text, start, end, key, pasted, copies, snippet, isComposing, expected }) => {
  const edit = key ? planMarkdownEdit(text, start, end, key, isComposing)
    : planMarkdownPaste(text, start, end, pasted!.repeat(copies ?? 1), isComposing);
  expect(edit === "snippet").toBe(!!snippet);
  if (edit === "snippet") return;
  expect(edit && {
    text: text.slice(0, edit.from) + edit.insert + text.slice(edit.to),
    start: edit.start, end: edit.end,
  }).toEqual(expected);
});
