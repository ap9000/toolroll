import type { Runner } from "./backend.js";
import { coalescedProgressWriter } from "./check-progress.js";
import { redactLiveLines, safeProgress, type KeyState } from "./live-records.js";
import { briefly, runLiveCommands, type Store } from "./store.js";
import { runCheckLevel } from "./check-levels.js";
import type { RoadChecks } from "./first-run.js";

type Display = { start: string; end?: string; name?: string; line?: string };

// Never include shell options, paths, arguments or a second command in a label.
function nameOf(command: string) {
  const match = /^(?:(?:npm|pnpm|yarn|bun) (?:run )?([\w:-]+)|((?:cargo|go) test|pytest|make|swift test))(?:\s|$)/.exec(command);
  if (!match) return "";
  if (match[1] === "check:quick") return "Quick check";
  if (match[1] === "check:full") return "Full check";
  return safeProgress(match[0].trim(), true, 60);
}

// The suite parser and notifications deliberately ignore this sibling of the machine counts.
export function watchCheck(store: Store, run: number, clock: () => Date, execute: Runner): Runner {
  return async (file, args, options) => {
    let finish = () => {};
    let observe: (chunk: string, stream: "stdout" | "stderr") => void = () => {};
    try {
      const commands = runLiveCommands(store, run);
      const name = commands ? nameOf(args.at(-1) ?? "") : "";
      const start = clock().toISOString();
      const writer = coalescedProgressWriter<{ final: boolean; display: Display }>(({ display }) => {
        briefly(store, () => store.handle.prepare(`INSERT INTO run_check(run, snapshot, updated_at) VALUES (?, json_object('display',json(?)), ?)
          ON CONFLICT(run) DO UPDATE SET updated_at=excluded.updated_at, snapshot = json_set(CASE WHEN json_valid(run_check.snapshot) THEN run_check.snapshot ELSE '{}' END,'$.display',json_extract(excluded.snapshot,'$.display'))`)
          .run(run, JSON.stringify(display), clock().toISOString()), 0);
      }, { now: () => clock().getTime() });
      const base = { start, ...(name ? { name } : {}) };
      writer.push({ final: false, display: base });
      finish = () => writer.push({ final: true, display: { ...base, end: clock().toISOString() } });
      if (commands) {
        const keys: KeyState = { inKey: false };
        const partial = { stdout: "", stderr: "" };
        observe = (chunk, stream) => {
          try {
            const lines = (partial[stream] + chunk).split(/\r?\n/);
            const rest = lines.pop()!;
            if (rest.length > 8192) { observe = () => {}; return; }
            partial[stream] = rest;
            const line = redactLiveLines(lines, keys).reverse().find(one => one.trim());
            if (line) writer.push({ final: false, display: { ...base, line: safeProgress(line, true) || "Output hidden" } });
          } catch { observe = () => {}; }
        };
      }
    } catch { /* Display writes have no bearing on execution or its receipt. */ }
    try {
      return await execute(file, args, {
        ...options,
        onStdout: chunk => { options?.onStdout?.(chunk); observe(chunk, "stdout"); },
        onStderr: chunk => { options?.onStderr?.(chunk); observe(chunk, "stderr"); },
      });
    } finally {
      try { finish(); } catch { /* A missing duration is harmless. */ }
    }
  };
}

export function checkDisplay(store: Store, run: number, state: RoadChecks, level: string | null | undefined, now: Date, local: boolean) {
  try {
    if (state !== "running" && state !== "passed" && state !== "failed") return null;
    const row = store.handle.prepare("SELECT snapshot FROM run_check WHERE run=?").get(run);
    const saved: Display | undefined = row?.["snapshot"] && JSON.parse(String(row["snapshot"]))?.display;
    const running = state === "running";
    if (running && saved?.end) return null;
    const show = local && runLiveCommands(store, run);
    level ??= runCheckLevel(store, run);
    const name = show && safeProgress(saved?.name, true, 60) || (level === "quick" ? "Quick check" : level === "full" ? "Full check" : "Project check");
    const line = running && show && !saved?.end && safeProgress(saved?.line, true) || "";
    const start = saved?.start && (running ? !saved.end : !!saved.end) && Number.isFinite(Date.parse(saved.start)) ? saved.start : null;
    const seconds = start ? Math.max(0, Math.floor(((running ? now.getTime() : Date.parse(saved!.end!)) - Date.parse(start)) / 1000)) : NaN;
    const duration = !Number.isFinite(seconds) ? "" : seconds < 60 ? ` · ${seconds} s` : ` · ${Math.floor(seconds / 60)} min ${seconds % 60} s`;
    return { name, line, start, sentence: `${name} ${state}${duration}${line ? " · " + line : ""}` };
  } catch { return null; }
}
