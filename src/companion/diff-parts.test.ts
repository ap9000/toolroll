/**
 * A large file reaches the iPhone in parts (companion/diff-parts.ts): every part, its RPC envelope included, fits the
 * framing's unary limit; the parts joined are the file's lines in order (a long line shortened, and said); and an app that
 * asks for no part gets the first, marked cut.
 */
import { describe, expect, test } from "vitest";
import type { ResultDiffFile } from "../contracts/engine-api.js";
import { DIFF_LINE_CHARS, diffParts, phoneDiffPart } from "./diff-parts.js";
import { MAX_LOGICAL_UNARY_RESPONSE_BYTES } from "./framing.js";

function fileOf(hunks: number, linesEach: number, width: number): ResultDiffFile {
  return {
    version: 1, task: "t", run: 1, linesTruncated: false,
    file: { file: 0, path: "src/big.ts", oldPath: "src/big.ts", meta: ["diff --git a/src/big.ts b/src/big.ts"], lineCount: null,
      hunks: Array.from({ length: hunks }, (_, h) => ({ header: `@@ -${h * 1000 + 1},${linesEach} +${h * 1000 + 1},${linesEach} @@`,
        lines: Array.from({ length: linesEach }, (_, i) => ({ kind: i % 3 === 0 ? "addition" as const : "context" as const, text: `${h}:${i}:${"x".repeat(width)}`, oldLine: i % 3 === 0 ? null : i + 1, newLine: i + 1 })) })) },
  } as unknown as ResultDiffFile;
}

describe("diff parts", () => {
  test("each part fits the frame limit with its envelope, and the parts joined are the file in order", () => {
    const read = fileOf(3, 1_400, 900);
    const first = phoneDiffPart(read, 0);
    expect(first.parts).toBeGreaterThan(3);
    const joined: string[] = [];
    let lastHeader = "";
    for (let part = 0; part < first.parts; part++) {
      const one = phoneDiffPart(read, part);
      expect(Buffer.byteLength(JSON.stringify({ ok: true, result: one }), "utf8")).toBeLessThan(MAX_LOGICAL_UNARY_RESPONSE_BYTES / 2);
      // A part that goes on with the last part's hunk says so, under that hunk's own header.
      if (one.continues) expect(one.file.hunks[0]!.header).toBe(lastHeader);
      for (const hunk of one.file.hunks) for (const line of hunk.lines) joined.push(line.text);
      lastHeader = one.file.hunks.at(-1)!.header;
    }
    expect(joined).toEqual(read.file.hunks.flatMap(hunk => hunk.lines.map(line => line.text)));
    expect(() => phoneDiffPart(read, first.parts)).toThrow(expect.objectContaining({ code: "not_found" }));
  });

  test("an app that asks for no part gets the first, marked cut; a long line is shortened and said", () => {
    const read = fileOf(1, 2_000, 900);
    const legacy = phoneDiffPart(read, null);
    expect(legacy.part).toBe(0);
    expect(legacy.linesTruncated).toBe(true);
    const small = fileOf(1, 3, 10);
    expect(phoneDiffPart(small, null)).toMatchObject({ part: 0, parts: 1, linesTruncated: false, continues: false });
    const wide = fileOf(1, 2, DIFF_LINE_CHARS * 3);
    const cut = diffParts(wide);
    expect(cut.clipped).toBe(true);
    expect(cut.parts[0]!.hunks[0]!.lines[0]!.text.length).toBe(DIFF_LINE_CHARS + 1);
    expect(phoneDiffPart(wide, 0).linesTruncated).toBe(true);
  });
});
