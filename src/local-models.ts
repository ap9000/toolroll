/** Display hints from the CLIs' own catalogues. Never read login files or use a hint to authorize a run. */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { MODEL_ID } from "./contracts/provider.js";
import { claudeConfigDir } from "./provider-home.js";

type Entry = { value: string; label: string };
type Cache<T> = { key: string; rows: T[] };
let claude: Cache<Entry> | undefined;
let openCode: Cache<string> | undefined;

function read(file: string, limit: number): unknown {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > limit) return null;
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes, 0, stat.size, 0) !== stat.size) return null;
    return JSON.parse(bytes.toString("utf8"));
  } finally { closeSync(fd); }
}

function metadata(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() ? { file, at: stat.mtimeMs, size: stat.size, ino: stat.ino } : null;
}

/** The newest full Code catalogue only. Older account snapshots and badge sidecars are not offers. */
export function localClaudeModels(home: string): Entry[] {
  try {
    const folder = join(claudeConfigDir(home === homedir() ? process.env : {}, home), "cache", "model-catalog");
    if (!isAbsolute(folder)) return [];
    const latest = readdirSync(folder).filter(name => name.endsWith("-cc.json"))
      .map(name => metadata(join(folder, name))).filter(one => one !== null).sort((a, b) => b.at - a.at)[0];
    if (!latest) return [];
    const key = JSON.stringify(latest);
    if (claude?.key === key) return claude.rows;
    const doc = read(latest.file, 512 * 1024) as { catalog?: { config?: { models?: unknown } } } | null;
    const models = doc?.catalog?.config?.models;
    if (!Array.isArray(models)) return [];
    const entries = new Map<string, Entry>();
    for (const model of models) {
      const id: unknown = model?.id;
      if (typeof id !== "string" || !/^claude-[a-z]+-\d+(?:-\d+)*$/.test(id) || !MODEL_ID.test(id)) continue;
      if (model.disabled || model.hidden || model.section === "deprecated") continue;
      const name = typeof model.name === "string" && /^[A-Za-z0-9. -]{1,60}$/.test(model.name) ? model.name : id;
      entries.set(id, { value: id, label: name === id || name.startsWith("Claude ") ? name : `Claude ${name}` });
    }
    claude = { key, rows: [...entries.values()] };
    return claude.rows;
  } catch { return []; }
}

/** OpenCode remembers provider/model pairs separately. An OpenRouter model itself contains a slash.
 * Only suggest public catalogue families the person already used or starred, never the entire global list. */
export function localOpenCodeModels(home: string): string[] {
  const folder = (name: string, fallback: string) => {
    const dir = home === homedir() ? process.env[name] : undefined;
    return dir && isAbsolute(dir) ? dir : join(home, fallback);
  };
  try {
    const state = metadata(join(folder("XDG_STATE_HOME", ".local/state"), "opencode", "model.json"));
    if (!state) return [];
    const catalog = metadata(join(folder("XDG_CACHE_HOME", ".cache"), "opencode", "models.json"));
    const key = JSON.stringify([state, catalog]);
    if (openCode?.key === key) return openCode.rows;
    const saved = read(state.file, 512 * 1024) as { recent?: unknown; favorite?: unknown } | null;
    const ids = new Set<string>(), families = new Map<string, Set<string>>();
    for (const list of [saved?.favorite, saved?.recent]) {
      if (!Array.isArray(list)) continue;
      for (const row of list) {
        const provider: unknown = row?.providerID, model: unknown = row?.modelID;
        if (typeof provider !== "string" || typeof model !== "string" || !/^[\w.-]+$/.test(provider) || !MODEL_ID.test(model)) continue;
        const id = `${provider}/${model}`;
        if (!MODEL_ID.test(id)) continue;
        ids.add(id);
        const family = model.split("/")[0]!;
        if (!model.includes("/")) continue;
        if (!families.has(provider)) families.set(provider, new Set());
        families.get(provider)!.add(family);
      }
    }
    if (catalog && families.size) {
      try {
        const index = read(catalog.file, 12 * 1024 * 1024) as Record<string, { models?: object }> | null;
        for (const [provider, names] of families) {
          for (const model of Object.keys(index?.[provider]?.models ?? {})) {
            const id = `${provider}/${model}`;
            if (names.has(model.split("/")[0]!) && MODEL_ID.test(id)) ids.add(id);
          }
        }
      } catch { /* A partial refresh still leaves the saved choices. */ }
    }
    openCode = { key, rows: [...ids].slice(0, 100) };
    return openCode.rows;
  } catch { return []; }
}
