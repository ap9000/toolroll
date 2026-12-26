import { pageFence } from "../../contracts/canvas-page.js";

// One slide per H2. Keep introductory text with the first slide and
// accept the separators in the original deck template.
export function slides(title: string, body: string) {
  const result: string[] = [];
  let lines: string[] = [], fence = "", heading = false;
  for (const line of body.split(/\r\n?|\n/)) {
    const marker = pageFence(line, fence);
    if (marker) fence = fence ? "" : marker;
    else if (!fence) {
      if (!heading && !lines.length && (!line.trim() || line === "# " + title)) continue;
      if (/^ {0,3}##(?:[ \t]|$)/.test(line)) {
        if (heading) {
          result.push(lines.join("\n").trimEnd());
          lines = [];
        }
        heading = true;
      }
      if (/^ {0,3}---[ \t]*$/.test(line)) continue;
    }
    lines.push(line);
  }
  result.push(lines.join("\n").trimEnd());
  return result;
}
