/**
 * Mac screens for `npm run screens`: the offscreen render harness (mac/Tests/ToolrollMacUITests/WindowRenderHarness.swift)
 * draws each window with demo data in light and dark. AppKit tables (Settings forms, the sidebar list) draw blank there.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

export async function macScreens({ root, out, log = () => {} }) {
  const dir = join(out, "mac");
  mkdirSync(dir, { recursive: true });
  log("mac: rendering");
  execFileSync("swift", ["test", "--filter", "renderWindowsForReview"], {
    cwd: join(root, "mac"), stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20,
    env: { ...process.env, TOOLROLL_WINDOW_OUT: dir },
  });
  return readdirSync(dir).filter(name => /-(light|dark)\.png$/.test(name)).sort().map(name => {
    const [, screen, mode] = name.match(/^(.*)-(light|dark)\.png$/);
    return { platform: "mac", screen, label: screen.replace(/-/g, " "), mode, file: join(dir, name) };
  });
}
