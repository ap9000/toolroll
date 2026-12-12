/**
 * A Canvas on disk for tests (canvas-reads.ts): a project with `.youi/screens/app.json` and `screens.json`, and a fake
 * home whose capture cache holds web tiles and an App · iPhone capture set, as the Mac app and
 * scripts/canvas-capture-ios.sh write them. Images are real PNGs made here (no fixtures checked in).
 */
import { crc32, deflateSync } from "node:zlib";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PhoneSession } from "./companion-phone.js";
import { outsideTempDir } from "./short-temp.js";
import { canvasCacheRoot, repoHash } from "../src/canvas-reads.js";

/** A real PNG of `width`×`height` in one colour. */
export function png(width: number, height: number, rgb: [number, number, number] = [40, 90, 200], noise = false): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "latin1");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "latin1"), data])) >>> 0, 0);
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  let seed = 7;
  for (let y = 0; y < height; y++) {
    const at = y * (width * 3 + 1);
    rows[at] = 0;
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < 3; c++) {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        rows[at + 1 + x * 3 + c] = noise ? (seed >>> 16) & 0xff : rgb[c]!;
      }
    }
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

export interface CanvasWorld {
  /** The folder both live in: under this run's outer home, so every folder above them is trusted (canvas-fs.ts) — a
   * world-writable sticky /tmp above a project or cache is refused. */
  base: string;
  home: string;
  repo: string;
  /** `<home>/.cache/toolroll/canvas/<repo hash>` */
  cache: string;
  /** The App · iPhone capture folder (`app/ios/<state>`). */
  appDir: string;
  /** The web tiles' state folder. */
  webDir: string;
}

export const APP_STATE = "s-aaaaaaaaaaaa";
export const WEB_STATE = "s-bbbbbbbbbbbb";

export function canvasWorld(): CanvasWorld {
  const parent = outsideTempDir("so-canvas-");
  const home = realpathSync(mkdtempSync(join(parent, "so-canvas-home-")));
  const repo = realpathSync(mkdtempSync(join(parent, "so-canvas-repo-")));
  mkdirSync(join(repo, ".youi", "screens"), { recursive: true });
  mkdirSync(join(repo, ".youi", "requests"), { recursive: true });
  mkdirSync(join(repo, "ios", "App.xcodeproj"), { recursive: true });
  writeFileSync(join(repo, "ios", "App.swift"), "// app\n");
  writeFileSync(join(repo, ".youi", "screens", "app.json"), JSON.stringify({
    schema: "toolroll.app-screens/v1", project: "demo",
    surfaces: [{ id: "ios", kind: "ios", label: "iPhone companion", build: { project: "ios/App.xcodeproj", scheme: "App", bundleId: "dev.example.app" },
      device: "iPhone 17 Pro", paths: ["ios"], appearances: ["light", "dark"],
      screens: [
        { id: "inbox", title: "Work · needs you", launch: ["--demo"], view: "ios/App.swift" },
        { id: "settings", title: "Settings", launch: ["--demo", "--screen", "settings"], view: "ios/App.swift", appearances: ["light"] },
        { id: "never", title: "Not captured yet", launch: [], view: "ios/App.swift" },
      ] }],
  }));
  writeFileSync(join(repo, ".youi", "screens", "screens.json"), JSON.stringify({
    schema: "youiyoux.screens/v1", project: "demo", screens: [{ route: "/work", path: "/work" }, { route: "/t/[id] running", path: "/t/abc" }, { route: "/settings", path: "/settings" }],
  }));
  const cache = join(canvasCacheRoot(home), repoHash(repo));
  const appDir = join(cache, "app", "ios", APP_STATE);
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, "inbox-light.png"), png(12, 26, [250, 250, 250]));
  writeFileSync(join(appDir, "inbox-dark.png"), png(12, 26, [10, 10, 10]));
  writeFileSync(join(appDir, "settings-light.png"), png(12, 26, [200, 200, 200]));
  writeAppIndex(appDir, APP_STATE, [["inbox", "light"], ["inbox", "dark"], ["settings", "light"]], "2026-11-28T09:00:00Z");
  const webDir = join(cache, `${WEB_STATE}-o0`);
  mkdirSync(webDir, { recursive: true });
  writeFileSync(join(webDir, "work-desktop.png"), png(36, 22));
  writeFileSync(join(webDir, "t-id-running-desktop.png"), png(36, 22, [0, 120, 0]));
  return { base: parent, home, repo, cache, appDir, webDir };
}

export function writeAppIndex(dir: string, stateKey: string, entries: [string, string, string?][], at: string, commit = "0123456789", surface: "ios" | "mac" = "ios"): void {
  writeFileSync(join(dir, "index.json"), JSON.stringify({
    schema: "toolroll.app-captures/v1", surface, device: surface === "mac" ? "Mac" : "iPhone 17 Pro",
    os: surface === "mac" ? "26.0" : "iOS 26.0", state_key: stateKey, commit, captured_at: at,
    captures: entries.map(([screen, appearance, file]) => ({ screen, appearance, file: file ?? `${screen}-${appearance}.png`, commit, captured_at: at })),
  }));
}

/** Backdates a file (its listing order and the web tile's time). */
export function age(path: string, at: Date): void {
  utimesSync(path, at, at);
}

/** A request file as the Mac Canvas writes one (CanvasModels.swift youiRequestPayload). */
export function writePin(repo: string, id: string, fields: { body: string; isDraft?: boolean; surface?: string; route: string; state?: string; status?: string; linkedTaskId?: string; x?: number; y?: number; kind?: string }): void {
  writeFileSync(join(repo, ".youi", "requests", `${id}.json`), JSON.stringify({
    schema: "youi.request/v1", id, project: "demo", kind: fields.kind ?? "change", status: fields.status ?? "open", body: fields.body,
    author: { kind: "person", name: "alex" }, createdAt: "2026-11-28T09:30:00Z", updatedAt: "2026-11-28T09:30:00Z",
    target: { route: fields.route, scope: "here", name: fields.route },
    canvas: { xFrac: fields.x ?? 0.4, yFrac: fields.y ?? 0.6, route: fields.route, isDraft: fields.isDraft ?? fields.linkedTaskId === undefined, linkedTaskId: fields.linkedTaskId ?? null,
      ...(fields.surface === undefined ? {} : { surface: fields.surface }), ...(fields.state === undefined ? {} : { state: fields.state }) },
    thread: [],
  }));
}

/** Removes a world. */
export function dropCanvasWorld(world: CanvasWorld): void {
  rmSync(world.base, { recursive: true, force: true });
}

/** Pin the same capture the test phone opened. */
export async function inboxCaptureKey(phone: PhoneSession, project: string, variant: "light" | "dark"): Promise<string> {
  const reply = await phone.call("canvas.screen.image", { project, screen: "app:ios/inbox", variant, offset: 0, length: 16 });
  if (!reply.ok) throw new Error(reply.code);
  return (reply.result as { key: string }).key;
}
