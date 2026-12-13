import { Terminal } from "@xterm/headless";
import { expect, test } from "vitest";
import { terminalHits } from "./terminal-search.js";

test("literal terminal matches span wraps, count repeats and preserve wide cell offsets", async () => {
  const term = new Terminal({ cols: 8, rows: 4, allowProposedApi: true });
  try {
    await new Promise<void>(done => term.write("界a.b A.B\r\nother", done));
    expect(terminalHits(term.buffer.active, 8, "a.b")).toEqual([
      { col: 2, row: 0, length: 3 }, { col: 6, row: 0, length: 3 },
    ]);
    expect(terminalHits(term.buffer.active, 8, "bother")).toEqual([]);
  } finally { term.dispose(); }
});
