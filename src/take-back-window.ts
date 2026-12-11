/** Shared 60-second take-back window rule for both browser composer UI and server chat retraction. */
export const TAKE_BACK_WINDOW_MS = 60_000;

/** Remaining milliseconds in the 60-second take-back window (0 when expired or unparseable). */
export function takeBackRemainingMs(createdAt: string, nowMs: number = Date.now()): number {
  const sentMs = Date.parse(createdAt);
  if (!Number.isFinite(sentMs)) return 0;
  const elapsed = nowMs - sentMs;
  if (elapsed > TAKE_BACK_WINDOW_MS) return 0;
  if (elapsed < 0) return TAKE_BACK_WINDOW_MS;
  return TAKE_BACK_WINDOW_MS - elapsed;
}
