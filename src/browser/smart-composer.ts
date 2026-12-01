/**
 * Smart Composer Intake & 60-second Take Back pure browser helpers:
 * - Long-paste auto-chip conversion (>20 lines OR >2,000 characters -> `pasted-snippet.txt`).
 * - 60-second Take Back window calculation for the newest operator message.
 */
import { formatAttachmentBytes } from "./chat-attachments.js";

export const LONG_PASTE_MAX_LINES = 20;
export const LONG_PASTE_MAX_CHARS = 2_000;
export const TAKE_BACK_WINDOW_MS = 60_000;

/** Count logical lines in pasted text across CRLF, CR, and LF line endings. */
export function countPasteLines(text: string): number {
  if (text === "") return 0;
  return text.split(/\r\n|\r|\n/).length;
}

/** True when pasted text exceeds 20 lines OR 2,000 characters and should become an attachment chip. */
export function shouldConvertPasteToChip(text: string): boolean {
  if (text === "") return false;
  return text.length > LONG_PASTE_MAX_CHARS || countPasteLines(text) > LONG_PASTE_MAX_LINES;
}

/** Format chip metadata for a pasted snippet ("24 lines · 3 KB"). */
export function formatPastedSnippetMeta(lines: number, bytes: number): string {
  return `${lines} ${lines === 1 ? "line" : "lines"} · ${formatAttachmentBytes(bytes)}`;
}

/** Convert a long pasted string into a UTF-8 `pasted-snippet.txt` File ready for `/chat/attachments`. */
export function makePastedSnippetFile(text: string, index = 1): { file: File; lines: number; bytes: number } {
  const filename = index <= 1 ? "pasted-snippet.txt" : `pasted-snippet-${index}.txt`;
  const encoded = new TextEncoder().encode(text);
  const file = new File([encoded], filename, { type: "text/plain" });
  return { file, lines: countPasteLines(text), bytes: encoded.byteLength };
}

/** Return the newest operator message id in a thread, or null when there are none. */
export function newestOperatorMessageId(messages: readonly { id: number; role: string }[]): number | null {
  let newest: number | null = null;
  for (const one of messages) {
    if (one.role !== "operator") continue;
    if (newest === null || one.id > newest) newest = one.id;
  }
  return newest;
}

/** Remaining milliseconds in the 60-second take-back window (0 when expired or unparseable). */
export function takeBackRemainingMs(createdAt: string, nowMs: number = Date.now()): number {
  const sentMs = Date.parse(createdAt);
  if (!Number.isFinite(sentMs)) return 0;
  const elapsed = nowMs - sentMs;
  if (elapsed > TAKE_BACK_WINDOW_MS) return 0;
  if (elapsed < 0) return TAKE_BACK_WINDOW_MS;
  return TAKE_BACK_WINDOW_MS - elapsed;
}
