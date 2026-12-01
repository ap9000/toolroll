/**
 * Page sensitivity classifier (`authoredSensitive`, `SENSITIVE_INPUT`, `ONE_TIME_SECRET`)
 * extracted from `src/server/chrome.ts`.
 */
import { htmlString } from "../html.js";
import type { Screen } from "./screen.js";

export const SENSITIVE_INPUT = /<input\b[^>]*[\s"']type\s*=\s*["']?password/i;
export const ONE_TIME_SECRET = /\sdata-one-time-secret(?=[\s>=])/;

export function authoredSensitive(s: Pick<Screen, "body" | "sensitive" | "forceSensitive" | "chrome">): boolean {
  const bodyHtml = s.body === undefined ? "" : htmlString(s.body);
  if (ONE_TIME_SECRET.test(bodyHtml)) return true;
  return (
    s.sensitive ??
    (s.forceSensitive === true ||
      SENSITIVE_INPUT.test(bodyHtml))
  );
}
