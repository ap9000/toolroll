/**
 * iPhone screens for `npm run screens`: one DEBUG build, a dedicated Simulator ("toolroll-screens", never one a person or
 * the UI journeys use), the demo, and AXe for taps and screenshots. Each screen is a fresh launch, so no state leaks.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const BUNDLE = "dev.toolroll.ios";
const DEVICE_NAME = "toolroll-screens";
const sleep = ms => new Promise(done => setTimeout(done, ms));
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20, ...opts });
const quiet = (cmd, args) => { try { return run(cmd, args); } catch { return ""; } };

/** The screens, each a launch (args) and optional taps by accessibility label after it settles. */
const IOS_SCREENS = [
  { id: "work-needs", label: "Work · Needs you", args: [] },
  { id: "work-all", label: "Work · All", args: ["--screen", "all"] },
  { id: "task-plan", label: "Task · plan approval", args: ["--screen", "task:t-auth-refresh"] },
  { id: "task-review", label: "Task · review", args: ["--screen", "task:t-frame-limits"] },
  { id: "flow-decision", label: "Workflow decision sheet", args: [], taps: ["Changes", "Decide later", "Changes", "Decide later", "Open"] },
  { id: "decision-changes", label: "Decision · changes", args: [], taps: ["Changes"] },
  { id: "lead", label: "Lead chat", args: [], taps: ["Lead"] },
  { id: "roadmap", label: "Roadmap", args: [], taps: ["Roadmap"] },
  { id: "settings", label: "Settings", args: ["--screen", "settings"] },
];

/** The dedicated Simulator: reused when it exists, else made on the newest iOS runtime as an iPhone 17 Pro. */
function screensDevice() {
  const listed = JSON.parse(run("xcrun", ["simctl", "list", "devices", "-j"]));
  for (const devices of Object.values(listed.devices)) {
    const found = devices.find(one => one.name === DEVICE_NAME && one.isAvailable);
    if (found) return found.udid;
  }
  const runtimes = JSON.parse(run("xcrun", ["simctl", "list", "runtimes", "-j"])).runtimes
    .filter(one => one.isAvailable && one.platform === "iOS").sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
  if (runtimes.length === 0) throw new Error("No iOS Simulator runtime is installed.");
  return run("xcrun", ["simctl", "create", DEVICE_NAME, "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro", runtimes[0].identifier]).trim();
}

export async function iosScreens({ root, out, keepBuild = false, log = () => {} }) {
  const dd = join(process.env.TMPDIR ?? "/tmp", "toolroll-screens-dd");
  const dir = join(out, "ios");
  mkdirSync(dir, { recursive: true });
  log("ios: building");
  run("xcodebuild", ["-quiet", "-project", "ios/ToolrollCompanion.xcodeproj", "-scheme", "ToolrollCompanion", "-configuration", "Debug",
    "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", dd, "build"], { cwd: root });
  const app = join(dd, "Build/Products/Debug-iphonesimulator/ToolrollCompanion.app");
  if (!existsSync(app)) throw new Error(`The build left no app at ${app}`);
  const udid = screensDevice();
  quiet("xcrun", ["simctl", "boot", udid]);
  run("xcrun", ["simctl", "bootstatus", udid, "-b"]);
  quiet("xcrun", ["simctl", "status_bar", udid, "override", "--time", "9:41", "--batteryState", "charged", "--batteryLevel", "100", "--wifiBars", "3"]);
  quiet("xcrun", ["simctl", "uninstall", udid, BUNDLE]);
  run("xcrun", ["simctl", "install", udid, app]);
  const shots = [];
  try {
    for (const mode of ["light", "dark"]) {
      run("xcrun", ["simctl", "ui", udid, "appearance", mode]);
      for (const screen of IOS_SCREENS) {
        quiet("xcrun", ["simctl", "terminate", udid, BUNDLE]);
        run("xcrun", ["simctl", "launch", udid, BUNDLE, "--demo", ...screen.args]);
        await sleep(shots.length === 0 ? 7000 : 4500);
        for (const label of screen.taps ?? []) {
          quiet("axe", ["tap", "--label", label, "--udid", udid]);
          await sleep(1800);
        }
        const file = join(dir, `${screen.id}-${mode}.png`);
        run("axe", ["screenshot", "--udid", udid, "--output", file]);
        shots.push({ platform: "ios", screen: screen.id, label: screen.label, mode, file });
        log(`ios: ${screen.id} ${mode}`);
      }
    }
  } finally {
    quiet("xcrun", ["simctl", "terminate", udid, BUNDLE]);
    quiet("xcrun", ["simctl", "ui", udid, "appearance", "light"]);
    quiet("xcrun", ["simctl", "status_bar", udid, "clear"]);
    quiet("xcrun", ["simctl", "shutdown", udid]);
    if (!keepBuild) rmSync(dd, { recursive: true, force: true });
  }
  return shots;
}
