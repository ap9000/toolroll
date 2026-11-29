/** "38 s", "4 min", "1 h 12 min". Its own module: the Live grid (a lazy chunk) reads it without importing the Agents view,
 * which imports the lazy views (browser-build.mjs refuses a chunk import cycle). */
export function elapsedWords(fromIso: string, to: number): string {
  const seconds = Math.max(0, Math.floor((to - Date.parse(fromIso)) / 1000));
  if (!Number.isFinite(seconds)) return "";
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
}
