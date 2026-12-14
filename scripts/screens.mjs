#!/usr/bin/env node
/**
 * `npm run screens [-- --only ios,mac,web] [--out DIR] [--keep-build]`: the standard screenshot set for every platform,
 * light and dark, with one contact sheet (index.html) to review a design change in a few minutes. Nothing here signs in
 * anywhere real: iPhone runs the app's demo, Mac renders windows offscreen with demo data, web runs `toolroll demo`.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { iosScreens } from "./screens/ios.mjs";
import { macScreens } from "./screens/mac.mjs";
import { webScreens } from "./screens/web.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: { only: { type: "string" }, out: { type: "string" }, "keep-build": { type: "boolean", default: false } } });
const platforms = (values.only ?? "ios,mac,web").split(",").map(one => one.trim()).filter(Boolean);
for (const one of platforms) if (!["ios", "mac", "web"].includes(one)) { console.error(`Unknown platform “${one}”: use ios, mac or web.`); process.exit(2); }
const out = values.out ? resolve(values.out) : mkdtempSync(join(tmpdir(), "toolroll-screens-"));
mkdirSync(out, { recursive: true });

const log = line => console.error(`[${((Date.now() - started) / 1000).toFixed(0).padStart(3)}s] ${line}`);
const started = Date.now();
const jobs = { ios: () => iosScreens({ root, out, keepBuild: values["keep-build"], log }), mac: () => macScreens({ root, out, log }), web: () => webScreens({ root, out, log }) };
const results = await Promise.all(platforms.map(async platform => {
  const t0 = Date.now();
  try {
    const shots = await jobs[platform]();
    return { platform, shots, seconds: (Date.now() - t0) / 1000, error: null };
  } catch (error) {
    return { platform, shots: [], seconds: (Date.now() - t0) / 1000, error: error instanceof Error ? error.message : String(error) };
  }
}));

const escape = text => String(text).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const names = { ios: "iPhone", mac: "Mac", web: "Web" };
const sections = results.map(({ platform, shots, seconds, error }) => {
  const screens = [...new Map(shots.map(one => [one.screen, one])).values()];
  const rows = screens.map(screen => {
    const pair = ["light", "dark"].map(mode => shots.find(one => one.screen === screen.screen && one.mode === mode)).filter(Boolean);
    return `<article><h3>${escape(screen.label)}</h3><div class="pair">${pair.map(one =>
      `<figure><a href="${escape(relative(out, one.file))}"><img loading="lazy" src="${escape(relative(out, one.file))}" alt="${escape(`${names[platform]} ${screen.label}, ${one.mode}`)}"></a><figcaption>${one.mode}</figcaption></figure>`).join("")}</div></article>`;
  }).join("\n");
  return `<section class="${platform}"><h2>${names[platform]} <span>${shots.length} shots · ${seconds.toFixed(0)} s</span></h2>${error ? `<p class="err">${escape(error)}</p>` : ""}${rows}</section>`;
}).join("\n");
const total = results.reduce((sum, one) => sum + one.shots.length, 0);
writeFileSync(join(out, "index.html"), `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Toolroll screens</title>
<style>
:root { color-scheme: light dark; --bg: #f5f5f7; --fg: #1d1d1f; --muted: #6e6e73; --card: #fff; }
@media (prefers-color-scheme: dark) { :root { --bg: #111113; --fg: #ededf0; --muted: #a1a1a6; --card: #1c1c1e; } }
body { margin: 0; background: var(--bg); color: var(--fg); font: 14px/1.45 -apple-system, system-ui, sans-serif; padding: 24px max(16px, env(safe-area-inset-left)); }
h1 { font-size: 24px; margin: 0 0 4px; } h2 { font-size: 19px; margin: 32px 0 12px; } h2 span, header p { color: var(--muted); font-weight: 400; font-size: 13px; }
h3 { font-size: 14px; margin: 0 0 8px; } article { background: var(--card); border-radius: 14px; padding: 14px; margin-bottom: 14px; }
.pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr)); gap: 12px; }
.ios .pair { grid-template-columns: repeat(auto-fit, minmax(min(100%, 160px), 280px)); }
figure { margin: 0; } img { width: 100%; height: auto; border-radius: 10px; display: block; } figcaption { color: var(--muted); font-size: 12px; margin-top: 4px; }
.err { color: #d70015; white-space: pre-wrap; }
</style>
<header><h1>Toolroll screens</h1><p>${total} shots · ${new Date().toISOString().replace("T", " ").slice(0, 16)} UTC · ${results.map(one => `${names[one.platform]} ${one.seconds.toFixed(0)} s`).join(" · ")}</p></header>
${sections}
`);

for (const one of results) console.log(`${names[one.platform].padEnd(6)} ${String(one.shots.length).padStart(3)} shots  ${one.seconds.toFixed(0).padStart(4)} s${one.error ? `  FAILED: ${one.error.split("\n")[0]}` : ""}`);
console.log(`total  ${String(total).padStart(3)} shots  ${((Date.now() - started) / 1000).toFixed(0).padStart(4)} s`);
console.log(join(out, "index.html"));
process.exit(results.some(one => one.error) ? 1 : 0);
