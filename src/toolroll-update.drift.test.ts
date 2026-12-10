/**
 * `toolroll update` when Toolroll's own launchd service runs another build than the `toolroll` command (the
 * 2026-11-28 incident: com.standing-orders.browser ran a staged 0.9.116 for eight days while the command moved to
 * 0.9.127). The update adopts the service by its label and the database it serves, whichever build it names, then
 * stops it, points it at the new verified runtime and restarts it; a foreground `toolroll up` that is not that service
 * still refuses. The drift is said in the update preview, `toolroll status` and the console. launchctl, ps and node are
 * scripted and every file lives in a temporary HOME: nothing reaches this Mac's launchd.
 */
import { listenLocal } from "../test/test-world.js";
import { expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { launchdPlist } from "./daemon.js";
import { unitFlag } from "./laptop-service.js";
import { runOperate } from "./operate.js";
import { setUpdateChecks } from "./releases.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { openStore } from "./store.js";
import { mixedRuntimeWords } from "./release.js";
import { commandRuntime, consoleDriftWords, ensureLaunchdInteractive, lastCompletedUpdate, machineSystem, pointUnitAt, pointUnitNode, prepareRuntimeRollback, prepareRuntimeUpdate, readRuntimeUpdate, replacedRuntime, requestRuntimeUpdateCancel, resumeRuntimeUpdate, serviceDrift, unitFormatForPath, unitNode, unitRuntimes, type MachineSeams } from "./toolroll-update.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FormToken } from "./browser/ui/index.js";
import { UpdatesPageView } from "./browser/views/settings-pages-view.js";
import { runUpdateCommand } from "./toolroll-update-cli.js";
import { PACKAGE_VERSION } from "./version.js";
import { fixture, provenance, scriptedLaunchctl, SERVICE_PID, RESTARTED_SERVICE_PID } from "../test/toolroll-update-kit.js";

const LABEL = "com.standing-orders.browser";

/** A Toolroll runtime folder holding `version` (its package.json beside dist), as deploy-browser stages one. */
function runtimeAt(root: string, name: string, version: string): string {
  const dist = join(root, "staged-upgrades", name, "runtime", "node_modules", "toolroll", "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "..", "package.json"), JSON.stringify({ name: "toolroll", version }));
  writeFileSync(join(dist, "bin.js"), `// ${version}`);
  return dist;
}

/** Toolroll's browser service as deploy-browser writes it: controller-service.js and cli.js from `dist`, `--db` naming `db`. */
function servicePlist(home: string, dist: string, db: string, label = LABEL): string {
  const unit = join(home, "Library", "LaunchAgents", `${label}.plist`);
  mkdirSync(dirname(unit), { recursive: true });
  writeFileSync(unit, launchdPlist({ label, command: [process.execPath, join(dist, "controller-service.js"), process.execPath, join(dist, "cli.js"), "up", "--db", db, "--runner", "studio", "--repo", "/work/app"],
    workingDirectory: dirname(dist), pathEnv: "/usr/bin:/bin", logPath: join(home, "service.log") }));
  return unit;
}

/** A live watch lease, as the service's `toolroll up` holds one; `released` drops it, as its shutdown does. */
function watchLease(databaseFile: string, now: Date) {
  const db = new DatabaseSync(databaseFile);
  try { db.prepare("INSERT INTO watch_lease(runner,repo,owner,generation,started_at,expires_at,heartbeat_at) VALUES('studio','/work/app','up-1',1,?,?,?)").run(now.toISOString(), new Date(now.getTime() + 3_600_000).toISOString(), now.toISOString()); } finally { db.close(); }
  return () => { const d = new DatabaseSync(databaseFile); try { d.exec("DELETE FROM watch_lease"); } finally { d.close(); } };
}

/** The darwin machine over a temporary HOME: scripted launchctl (its bootout ends the service's `up`, releasing its
 * lease), ps reporting the runtime the plist names, and `node bin.js --version` reading the staged bin. */
function darwinWorld(f: ReturnType<typeof fixture>, home: string, onBootout: () => void) {
  const launchctl = scriptedLaunchctl();
  let running = true;
  const run = (async (file: string, args: readonly string[]) => {
    const answered = await launchctl.run(file, args);
    if (args[0] === "bootout") { running = false; onBootout(); }
    if (args[0] === "bootstrap") running = true;
    return answered;
  }) as unknown as NonNullable<MachineSeams["run"]>;
  const unit = join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
  const seams: MachineSeams = {
    platform: "darwin", run, sleep: async () => {},
    alive: pid => running && (pid === SERVICE_PID || pid === RESTARTED_SERVICE_PID),
    exec: (command, args) => command === "/bin/ps" ? { status: 0, stdout: `${unitRuntimes(readFileSync(unit, "utf8"))[0] ?? ""}/controller-service.js\n`, stderr: "" }
      : { status: 0, stdout: `${readFileSync(String(args[0]), "utf8").replace("// ", "")}\n`, stderr: "" },
  };
  return { launchctl, machine: machineSystem(home, {}, seams) };
}

test("a service that drifted to an older build is adopted by its label and database: stopped, pointed at the new runtime, restarted", async () => {
  const f = fixture();
  try {
    const home = join(f.root, "home");
    const stale = runtimeAt(f.root, "browser-c623253-old", "0.5.0");
    const unit = servicePlist(home, stale, f.databaseFile);
    // The service's `up` holds a live watch lease; it lets go when launchd stops the service.
    const release = watchLease(f.databaseFile, f.system.now());
    const { launchctl, machine } = darwinWorld(f, home, release);
    expect(machine.serviceUnit(f.current, f.databaseFile)).toBe(unit);
    const outcome = await f.start({
      serviceUnit: machine.serviceUnit, watchUnits: machine.watchUnits, servicePids: machine.servicePids, serviceLoaded: machine.serviceLoaded,
      stopService: machine.stopService, restartService: machine.restartService, processAlive: machine.processAlive, healthy: machine.healthy,
    });
    expect(outcome.phase, outcome.message).toBe("complete");
    const to = outcome.journal!.to.dist, text = readFileSync(unit, "utf8");
    // Both entries now run the verified runtime; nothing names the stale one; the database and the rest are as they were.
    expect(unitRuntimes(text)).toEqual([to]);
    expect(text).toContain(`<string>${to}/controller-service.js</string>`);
    expect(text).toContain(`<string>${to}/cli.js</string>`);
    expect(text).not.toContain(stale);
    expect(unitFlag(text, "darwin", "--db")).toBe(f.databaseFile);
    expect(outcome.journal!.switched!.unit!.path).toBe(unit);
    expect(launchctl.state.log.filter(verb => verb !== "print")).toEqual(["disable", "bootout", "enable", "bootstrap", "kickstart"]);
    expect(f.links.map(link => readFileSync(link, "utf8"))).toEqual(["// 0.7.0", "// 0.7.0"]);
  } finally { f.close(); }
});

test("a foreground toolroll up that is not our labelled service for this database still refuses", async () => {
  const f = fixture();
  try {
    const home = join(f.root, "home");
    const stale = runtimeAt(f.root, "browser-old", "0.5.0");
    // Our label serving another database, and a label that isn't ours serving this one: neither is adopted.
    servicePlist(home, stale, join(f.root, "elsewhere", "orders.db"));
    servicePlist(home, stale, f.databaseFile, "com.example.browser");
    // The Toolroll app's service on this database runs the app's own runtime, which updates as a whole app.
    servicePlist(home, "/Applications/Toolroll.app/Contents/Resources/app/dist", f.databaseFile, "com.toolroll.browser");
    watchLease(f.databaseFile, f.system.now());
    const { launchctl, machine } = darwinWorld(f, home, () => {});
    expect(machine.serviceUnit(f.current, f.databaseFile)).toBeNull();
    const outcome = await f.start({ serviceUnit: machine.serviceUnit, servicePids: machine.servicePids, stopService: machine.stopService, restartService: machine.restartService });
    expect(outcome.phase).toBe("refused");
    expect(outcome.message).toContain("toolroll up is running for /work/app (studio). Stop it first; an update replaces the version it runs. Nothing was changed.");
    expect(launchctl.state.log).toEqual([]);
    expect(f.calls).not.toContain("stop");
  } finally { f.close(); }
});

test("the update preview says the service drifted, and with the command already current --yes brings the service to it", async () => {
  const f = fixture();
  try {
    const home = join(f.root, "home");
    const stale = runtimeAt(f.root, "browser-old", "0.5.0");
    const unit = servicePlist(home, stale, f.databaseFile);
    const machine = machineSystem(home, {}, { platform: "darwin" });
    // The command's own release, verified again as an update is.
    const system = { ...f.system, serviceUnit: machine.serviceUnit, attestations: async () => provenance({ version: "0.6.0" }) };
    const say = async (args: string[], latest: string, current = f.current) => {
      const lines: string[] = [];
      const code = await runUpdateCommand(args, line => lines.push(line), { system, current, method: { kind: "npm", updateCommand: "" }, latest: async () => ({ version: latest }), databaseFile: f.databaseFile });
      return { code, lines };
    };
    // A newer release: the preview says the service is behind, and that the update moves both.
    expect((await say([], "0.7.0")).lines).toEqual(expect.arrayContaining(["Update Toolroll 0.6.0 → 0.7.0.", "Your Toolroll service runs 0.5.0, but `toolroll` is 0.6.0. This update moves both to 0.7.0."]));
    // The command is current: not "current", but the drift and what --yes does.
    const preview = await say([], "0.6.0");
    expect(preview.code).toBe(0);
    expect(preview.lines[0]).toBe("Your Toolroll service runs 0.5.0, but `toolroll` is 0.6.0.");
    expect(preview.lines[1]).toContain("Add --yes to bring them together");
    expect(f.calls).toEqual([]);
    const done = await say(["--yes"], "0.6.0");
    expect(done.code, done.lines.join("\n")).toBe(0);
    const text = readFileSync(unit, "utf8");
    expect(text).not.toContain(stale);
    expect(unitRuntimes(text)[0]).toContain(join(f.stateDir, "staged-upgrades", "release-0.6.0-"));
    expect(f.calls).toEqual(expect.arrayContaining(["install", "rehearse", "stop", "restart", "health"]));
    // The command now runs that runtime too, so nothing drifts: the preview says current.
    expect(f.links.map(link => readFileSync(link, "utf8"))).toEqual(["// 0.7.0", "// 0.7.0"]);
    expect((await say([], "0.6.0", { version: "0.6.0", dist: unitRuntimes(text)[0]! })).lines).toEqual(["Toolroll 0.6.0 is current."]);
  } finally { f.close(); }
});

test("toolroll status says when the service runs another build than the command, with the command that fixes it", async () => {
  const f = fixture();
  try {
    const home = join(f.root, "home");
    const status = async () => {
      const lines: string[] = [];
      const supervisor = async () => ({ code: 1, stdout: "", stderr: "", timedOut: false });
      await runOperate("status", ["--json"], line => lines.push(line), { databaseFile: f.databaseFile, now: new Date("2026-11-28T10:00:00Z"), releaseIo: { fetch: async () => { throw Error("offline"); } },
        laptopSeams: { platform: "darwin", home, dist: f.oldDist, supervisor, agent: false, proveConsole: async () => ({ ok: false, state: "none", message: "" }) } } as never);
      return JSON.parse(lines.join("\n")) as { runtimeDrift?: { service: string; cli: string; words: string; fix: string } };
    };
    expect((await status()).runtimeDrift).toBeUndefined();
    servicePlist(home, runtimeAt(f.root, "browser-old", "0.9.116"), f.databaseFile);
    expect((await status()).runtimeDrift).toEqual(expect.objectContaining({ service: "0.9.116", cli: PACKAGE_VERSION, fix: "toolroll update --yes",
      words: `Your Toolroll service runs 0.9.116, but \`toolroll\` is ${PACKAGE_VERSION}. Run \`toolroll update --yes\` to bring them together.` }));
  } finally { f.close(); }
});

test("the console, which runs as the service, says when the toolroll command on PATH runs another build", () => {
  const f = fixture();
  try {
    const service = { version: "0.9.116", dist: runtimeAt(f.root, "browser-old", "0.9.116") };
    const newer = join(f.root, "global", "lib", "node_modules", "toolroll");
    writeFileSync(join(newer, "package.json"), JSON.stringify({ name: "toolroll", version: "0.9.127" }));
    const bin = join(f.root, "path-bin"); mkdirSync(bin);
    symlinkSync(join(f.oldDist, "bin.js"), join(bin, "toolroll"));
    const command = commandRuntime(`/nowhere:${bin}`);
    expect(command).toEqual({ dist: f.oldDist, version: "0.9.127" });
    const words = consoleDriftWords(service, command);
    expect(words).toBe("Your Toolroll service runs 0.9.116, but `toolroll` is 0.9.127. Run `toolroll update --yes` to bring them together.");
    expect(consoleDriftWords({ version: "0.9.127", dist: f.oldDist }, command)).toBeNull();
    const page = renderToStaticMarkup(createElement(FormToken.Provider, { value: "x" }, createElement(UpdatesPageView, { view: { current: "0.9.116", latest: { version: "0.9.116" }, method: "managed", journal: null, running: false, whatsNew: null, rollbackTo: null, drift: { installed: "0.9.116", running: "0.9.127", ...(words === null ? {} : { message: words }) }, active: false, updateCommand: "toolroll update --yes", check: { on: false, byEnv: false, canManage: false }, workers: [] }, said: null, problem: null })));
    expect(page).toContain("data-runtime-drift");
    expect(page).toContain(`<code class="k-mono">toolroll update --yes</code>`);
  } finally { f.close(); }
});

test("Settings → Updates says the service and the command on PATH run different builds, with the command", async () => {
  const f = fixture();
  const store = openStore(f.databaseFile);
  const alex = addApprover(store, "alex", new Date());
  if (!alex.ok) throw new Error("alex");
  const configDir = join(f.root, "config"); mkdirSync(configDir); setUpdateChecks(configDir, false);
  const stale = runtimeAt(f.root, "browser-old", "0.9.116");
  let command: { dist: string; version: string | null } = { dist: f.oldDist, version: "0.9.127" };
  const server = createDecisionServer({ store, evidenceRoot: join(f.root, "evidence"), configDir, updates: {
    latest: async () => ({ version: "0.9.127" }), method: { kind: "managed", updateCommand: "toolroll update" }, current: "0.9.116", dist: stale, launch: async () => {}, command: () => command,
  } });
  const base = await listenLocal(server);
  try {
    const cookie = (await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: alex.token }), redirect: "manual" }))
      .headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
    const page = await (await fetch(`${base}/settings/updates`, { headers: { cookie } })).text();
    expect(page).toContain("data-runtime-drift");
    expect(page).toContain("Your Toolroll service runs 0.9.116, but <code class=\"k-mono\">toolroll</code> is 0.9.127.");
    command = { dist: stale, version: "0.9.116" };
    expect(await (await fetch(`${base}/settings/updates`, { headers: { cookie } })).text()).not.toContain("data-runtime-drift");
  } finally {
    await new Promise<void>(done => server.close(() => done()));
    store.close(); f.close();
  }
}, 30_000);

test("a unit is pointed at the new runtime in one pass: every runtime its command names, nothing else", () => {
  const text = `<key>ProgramArguments</key><array><string>/n</string><string>/s/a/dist/controller-service.js</string><string>/s/a/dist/cli.js</string><string>--db</string><string>/s/orders.db</string></array><key>StandardOutPath</key><string>/s/a/service.log</string>`;
  expect(unitRuntimes(text)).toEqual(["/s/a/dist"]);
  expect(pointUnitAt(text, "/g/dist", "/r/$&/dist")).toBe(text.split("/s/a/dist").join("/r/$&amp;/dist"));
  expect(serviceDrift(null, { version: "1.0.0", dist: "/r" })).toBeNull();

  const legacyPlist = `<?xml version="1.0"?>\n<plist version="1.0">\n<dict>\n\t<key>Label</key>\n\t<string>com.standing-orders.browser</string>\n</dict>\n</plist>\n`;
  const upgraded = ensureLaunchdInteractive(legacyPlist);
  expect(upgraded).toMatch(/\t<key>ProcessType<\/key>\n\t<string>Interactive<\/string>\n<\/dict>/);
  expect(ensureLaunchdInteractive(upgraded)).toBe(upgraded);
  const custom = legacyPlist.replace("</dict>", "\t<key>ProcessType</key>\n\t<string>Adaptive</string>\n</dict>");
  expect(ensureLaunchdInteractive(custom)).toBe(custom);
  const systemd = "[Unit]\nDescription=Toolroll\n[Service]\nExecStart=/usr/bin/node /dist/cli.js up\n";
  expect(ensureLaunchdInteractive(systemd)).toBe(systemd);
});

test("ensureLaunchdInteractive parses the root plist dict: ignores nested ProcessType keys and comments, inserts into the root dict", () => {
  // 1. Nested <key>ProcessType</key> inside EnvironmentVariables must NOT suppress top-level ProcessType.
  const nestedKeyPlist = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  <string>com.standing-orders.browser</string>`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    `    <key>ProcessType</key>`,
    `    <string>NestedValue</string>`,
    `  </dict>`,
    `</dict>`,
    `</plist>`,
    ``,
  ].join("\n");
  const fromNested = ensureLaunchdInteractive(nestedKeyPlist);
  expect(fromNested).toContain(`  </dict>\n  <key>ProcessType</key>\n  <string>Interactive</string>\n</dict>\n</plist>`);
  expect(fromNested).toContain(`<string>NestedValue</string>`);
  // Idempotent once root ProcessType is present.
  expect(ensureLaunchdInteractive(fromNested)).toBe(fromNested);

  // 2. Commented-out <key>ProcessType</key> and trailing comment with fake </dict></plist> must be ignored;
  //    insertion lands inside the real ROOT dict before its closing </dict>.
  const commentedPlist = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <!-- <key>ProcessType</key><string>Background</string> -->`,
    `  <key>Label</key>`,
    `  <string>com.standing-orders.browser</string>`,
    `</dict>`,
    `<!-- trailing comment </dict></plist> -->`,
    `</plist>`,
    ``,
  ].join("\n");
  const fromComment = ensureLaunchdInteractive(commentedPlist);
  expect(fromComment).toContain(`  <string>com.standing-orders.browser</string>\n  <key>ProcessType</key>\n  <string>Interactive</string>\n</dict>\n<!-- trailing comment </dict></plist> -->\n</plist>`);
  expect(ensureLaunchdInteractive(fromComment)).toBe(fromComment);

  // 3. Missing ProcessType in an empty self-closing root <dict/> expands and inserts into root dict.
  const emptyDictPlist = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict/>\n</plist>\n`;
  const fromEmpty = ensureLaunchdInteractive(emptyDictPlist);
  expect(fromEmpty).toContain(`<dict>\n  <key>ProcessType</key>\n  <string>Interactive</string>\n</dict>\n</plist>`);
  expect(ensureLaunchdInteractive(fromEmpty)).toBe(fromEmpty);

  // 4. Real top-level ProcessType after a nested dict is preserved untouched.
  const explicitTopLevel = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    `    <key>FOO</key>`,
    `    <string>bar</string>`,
    `  </dict>`,
    `  <key>ProcessType</key>`,
    `  <string>Background</string>`,
    `</dict>`,
    `</plist>`,
    ``,
  ].join("\n");
  expect(ensureLaunchdInteractive(explicitTopLevel)).toBe(explicitTopLevel);

  if (process.platform === "darwin") {
    for (const plist of [fromNested, fromComment, fromEmpty]) {
      const lint = spawnSync("/usr/bin/plutil", ["-lint", "-"], { input: plist, encoding: "utf8" });
      expect(lint.status, `${lint.stdout}\n${lint.stderr}\n${plist}`).toBe(0);
    }
  }
});

test("the release preflight's mixed-runtime stop names the command that fixes it, and says when the command is newer", () => {
  const OLD = "/state/staged-upgrades/browser-old/runtime/node_modules/toolroll/dist", NEW = "/opt/homebrew/lib/node_modules/toolroll/dist";
  const words = mixedRuntimeWords({ services: [OLD], clis: [{ name: "toolroll", runtime: NEW }, { name: "standing-orders", runtime: NEW }], versions: { [OLD]: "0.9.116", [NEW]: "0.9.127" } });
  expect(words).toContain(`service ${OLD} (0.9.116); toolroll ${NEW} (0.9.127)`);
  expect(words).toContain("`toolroll` is 0.9.127, newer than the 0.9.116 your service runs.");
  expect(words).toContain("Run `toolroll update --yes` to bring them to one verified build, then release again.");
  // An adapter too old to say versions still gets the command.
  expect(mixedRuntimeWords({ services: [OLD], clis: [{ name: "toolroll", runtime: NEW }] })).toContain("toolroll update --yes");
});

test("a command already on release N updating a service still on N-1 records N-1 as what it replaced, and --rollback returns there", async () => {
  // The 0.9.152 incident: `npm i -g toolroll@0.9.152`, then `toolroll update --node … --yes` from that new command while
  // the service still ran a staged 0.9.151. The journal said 0.9.152 → 0.9.152, so --rollback aimed at 0.9.152.
  const f = fixture();
  try {
    const home = join(f.root, "home");
    const previous = runtimeAt(f.root, "release-0.5.0-aaaaaaaa", "0.5.0");
    const unit = servicePlist(home, previous, f.databaseFile);
    const machine = machineSystem(home, {}, { platform: "darwin" });
    const node = { path: "/nodes/v24/bin/node", version: "24.21.0", sqlite: "3.53.4", arch: process.arch };
    const system = { ...f.system, serviceUnit: machine.serviceUnit, attestations: async () => provenance({ version: "0.6.0" }),
      nodeRuntime: (path: string) => ({ ...node, path }), nodeCandidates: () => [] };
    let current = f.current;
    const run = async (...args: string[]) => {
      const lines: string[] = [];
      const code = await runUpdateCommand(args, line => lines.push(line), { system, current, method: { kind: "npm", updateCommand: "" }, latest: async () => ({ version: "0.6.0" }), databaseFile: f.databaseFile, sqlite: "3.50.4" });
      return { code, text: lines.join("\n") };
    };
    const updated = await run("--yes");
    expect(updated.code, updated.text).toBe(0);
    const update = readRuntimeUpdate(f.stateDir)!;
    expect(update.from).toEqual({ version: "0.5.0", dist: previous });
    expect(update.command).toEqual(f.current);
    expect(updated.text).toContain("Your previous version (0.5.0) and its backup are kept");
    expect(lastCompletedUpdate(f.stateDir)?.id).toBe(update.id);
    // The command's links were switched from the command's own runtime, the service from its own.
    for (const link of f.links) expect(realpathSync(link)).toBe(realpathSync(join(update.to.dist, "bin.js")));
    expect(unitRuntimes(readFileSync(unit, "utf8"))).toEqual([update.to.dist]);

    // The same release again with --node only (from the command, which now runs the new runtime): it changes no
    // release, so --rollback still returns to 0.5.0.
    current = update.to;
    const moved = await run("--version", "0.6.0", "--node", node.path, "--yes");
    expect(moved.code, moved.text).toBe(0);
    expect(moved.text).toContain("toolroll update --rollback still returns to 0.5.0.");
    const realigned = readRuntimeUpdate(f.stateDir)!;
    expect(realigned.id).not.toBe(update.id);
    expect(lastCompletedUpdate(f.stateDir)?.id).toBe(update.id);
    // A second one: the prune keeps the update's own stage (its database backup and saved service definition), which
    // --rollback still needs, however many newer runtimes there are.
    current = realigned.to;
    const again = await run("--version", "0.6.0", "--node", "/nodes/v24b/bin/node", "--yes");
    expect(again.code, again.text).toBe(0);
    const latest = readRuntimeUpdate(f.stateDir)!;
    expect(existsSync(update.backupPath!)).toBe(true);
    expect(existsSync(update.switched!.unit!.saved)).toBe(true);
    current = latest.to;
    expect((await run("--rollback")).text).toContain("Roll back 0.6.0 → 0.5.0,");

    const back = await run("--rollback", "--yes");
    expect(back.code, back.text).toBe(0);
    const rollback = readRuntimeUpdate(f.stateDir)!;
    expect(rollback).toMatchObject({ kind: "rollback", phase: "complete", from: latest.to, to: { version: "0.5.0", dist: previous } });
    expect(unitRuntimes(readFileSync(unit, "utf8"))).toEqual([previous]);
    for (const link of f.links) expect(realpathSync(link)).toBe(realpathSync(join(previous, "bin.js")));
  } finally { f.close(); }
});

for (const attempt of ["cancelled", "failed", "misread"] as const) test(`an update ${attempt} after a --node update leaves --rollback switching from what runs now`, async () => {
  // Review round 2: the newest journal was the cancelled (or restored) attempt, so a rollback started from the release
  // update's own runtime instead of the --node update's, and refused the command links that point at what runs.
  const f = fixture();
  try {
    const home = join(f.root, "home");
    const previous = runtimeAt(f.root, "release-0.5.0-aaaaaaaa", "0.5.0");
    const unit = servicePlist(home, previous, f.databaseFile);
    const machine = machineSystem(home, {}, { platform: "darwin" });
    const node = { path: "/nodes/v24/bin/node", version: "24.21.0", sqlite: "3.53.4", arch: process.arch };
    const system = { ...f.system, serviceUnit: machine.serviceUnit, attestations: async (url: string) => provenance({ version: url.endsWith("@0.7.0") ? "0.7.0" : "0.6.0" }),
      nodeRuntime: (path: string) => ({ ...node, path }), nodeCandidates: () => [], healthy: async (j: { to: { version: string } }) => j.to.version !== "0.7.0",
      // An installed runtime says its version beside dist, as a real one does.
      install: async (runtime: string, release: { version: string; tarball: string; integrity: string; attestations: string | null }) => {
        const dist = await f.system.install(runtime, release);
        writeFileSync(join(dist, "..", "package.json"), JSON.stringify({ name: "toolroll", version: release.version }));
        return dist;
      } };
    let current = f.current;
    const run = async (...args: string[]) => {
      const lines: string[] = [];
      const code = await runUpdateCommand(args, line => lines.push(line), { system, current, method: { kind: "npm", updateCommand: "" }, latest: async () => ({ version: "0.6.0" }), databaseFile: f.databaseFile, sqlite: "3.50.4" });
      return { code, text: lines.join("\n") };
    };
    expect((await run("--yes")).code).toBe(0);
    const update = readRuntimeUpdate(f.stateDir)!;
    current = update.to;
    expect((await run("--version", "0.6.0", "--node", node.path, "--yes")).code).toBe(0);
    const running = readRuntimeUpdate(f.stateDir)!.to;
    current = running;
    if (attempt === "cancelled") {
      const scheduled = prepareRuntimeUpdate({ stateDir: f.stateDir, databaseFile: f.databaseFile, current, actor: "ada", version: "0.7.0", when: "at", at: "03:00" }, system.now());
      expect("refused" in scheduled).toBe(false);
      requestRuntimeUpdateCancel(f.stateDir, system.now());
    } else if (attempt === "failed") {
      const failed = await run("--version", "0.7.0", "--yes");
      expect(failed.code, failed.text).toBe(1);
    } else {
      // Whatever the saved journal says, the service definition says what runs.
      const file = join(f.stateDir, "toolroll-update.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")) as object, to: update.to }));
    }
    expect(readRuntimeUpdate(f.stateDir)!.phase).toBe({ cancelled: "cancelled", failed: "restored", misread: "complete" }[attempt]);
    expect(unitRuntimes(readFileSync(unit, "utf8"))).toEqual([running.dist]);
    // The console's road (no command named) for the cancelled one, the CLI's for the failed one.
    const back = attempt === "cancelled"
      ? await (async () => {
        const prepared = prepareRuntimeRollback({ stateDir: f.stateDir, databaseFile: f.databaseFile, actor: "ada", when: "now" }, system.now());
        if ("refused" in prepared) throw new Error(prepared.refused);
        const outcome = await resumeRuntimeUpdate(f.stateDir, system, prepared.id);
        return { code: outcome.ok ? 0 : 1, text: outcome.message };
      })()
      : await run("--rollback", "--yes");
    expect(back.code, back.text).toBe(0);
    expect(readRuntimeUpdate(f.stateDir)).toMatchObject({ kind: "rollback", phase: "complete", from: running, to: { version: "0.5.0", dist: previous } });
    expect(unitRuntimes(readFileSync(unit, "utf8"))).toEqual([previous]);
    for (const link of f.links) expect(realpathSync(link)).toBe(realpathSync(join(previous, "bin.js")));
  } finally { f.close(); }
});

test("a journal 0.9.152 wrote with the command's version as `from` still rolls back to what the service ran", async () => {
  const f = fixture();
  try {
    const home = join(f.root, "home");
    const previous = runtimeAt(f.root, "release-0.5.0-aaaaaaaa", "0.5.0");
    servicePlist(home, previous, f.databaseFile);
    const machine = machineSystem(home, {}, { platform: "darwin" });
    const system = { ...f.system, serviceUnit: machine.serviceUnit, attestations: async () => provenance({ version: "0.6.0" }) };
    const code = await runUpdateCommand(["--yes"], () => {}, { system, current: f.current, method: { kind: "npm", updateCommand: "" }, latest: async () => ({ version: "0.6.0" }), databaseFile: f.databaseFile });
    expect(code).toBe(0);
    // Rewrite it as 0.9.152 recorded it: `from` the command's own runtime, the same release as `to`.
    const file = join(f.stateDir, "toolroll-update.last.json");
    const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    delete saved["command"];
    writeFileSync(file, JSON.stringify({ ...saved, from: { version: "0.6.0", dist: f.oldDist } }));
    const last = lastCompletedUpdate(f.stateDir)!;
    expect(last.from.version).toBe("0.6.0");
    expect(replacedRuntime(last)).toEqual({ version: "0.5.0", dist: previous });
  } finally { f.close(); }
});

test("runtime switch XML-escapes special characters in plist paths and validates before replacing the installed file", async () => {
  const f = fixture();
  try {
    const home = join(f.root, "home");
    const initialDist = runtimeAt(f.root, "release-0.6.0-init", "0.6.0");
    const unit = servicePlist(home, initialDist, f.databaseFile);
    const initialText = readFileSync(unit, "utf8");

    for (const tricky of ["/R&D/toolroll/dist", "/a<b/toolroll/dist"]) {
      const switched = ensureLaunchdInteractive(pointUnitAt(initialText, initialDist, tricky));
      expect(switched).not.toContain(`<string>${tricky}/`);
      expect(unitRuntimes(switched)).toEqual([tricky]);
      if (process.platform === "darwin") {
        const lint = spawnSync("/usr/bin/plutil", ["-lint", "-"], { input: switched, encoding: "utf8" });
        expect(lint.status, `${lint.stdout}\n${lint.stderr}\n${switched}`).toBe(0);
      }
      // Switching back from an XML-escaped path also round-trips cleanly.
      const back = pointUnitAt(switched, tricky, initialDist);
      expect(unitRuntimes(back)).toEqual([initialDist]);
    }

    // End-to-end switch onto a runtime path containing '&' writes a valid XML-escaped plist.
    let ampersandDist = "";
    const release = watchLease(f.databaseFile, f.system.now());
    const { machine } = darwinWorld(f, home, release);
    const outcome = await f.start({
      serviceUnit: machine.serviceUnit, watchUnits: machine.watchUnits, servicePids: machine.servicePids, serviceLoaded: machine.serviceLoaded,
      stopService: machine.stopService, restartService: machine.restartService, processAlive: machine.processAlive, healthy: machine.healthy,
      install: async runtime => {
        ampersandDist = join(runtime, "R&D", "node_modules", "toolroll", "dist");
        mkdirSync(ampersandDist, { recursive: true });
        writeFileSync(join(ampersandDist, "..", "package.json"), JSON.stringify({ name: "toolroll", version: "0.7.0" }));
        writeFileSync(join(ampersandDist, "bin.js"), "// 0.7.0");
        writeFileSync(join(ampersandDist, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true, runHostProtocol: [1] }));
        return ampersandDist;
      },
    });
    expect(outcome.phase, outcome.message).toBe("complete");
    const written = readFileSync(unit, "utf8");
    expect(written).toContain("/R&amp;D/node_modules/toolroll/dist/controller-service.js");
    expect(unitRuntimes(written)).toEqual([ampersandDist]);
    if (process.platform === "darwin") {
      const lint = spawnSync("/usr/bin/plutil", ["-lint", unit], { encoding: "utf8" });
      expect(lint.status, `${lint.stdout}\n${lint.stderr}`).toBe(0);
    }
  } finally { f.close(); }
});

test("runtime switch refuses to overwrite an invalid plist on macOS before replacing the installed file", async () => {
  const f = fixture();
  try {
    const brokenUnit = join(f.root, "com.toolroll.broken.plist");
    const brokenText = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>ProgramArguments</key><array><string>${f.oldDist}/cli.js</string><string>unclosed</array></dict></plist>`;
    writeFileSync(brokenUnit, brokenText);
    if (process.platform === "darwin") {
      const outcome = await f.start({
        serviceUnit: () => brokenUnit,
      });
      expect(outcome.ok).toBe(false);
      expect(readFileSync(brokenUnit, "utf8")).toBe(brokenText);
    } else {
      // Non-macOS has no native plutil and no hand-written XML validator: path-based plist format still applies.
      expect(unitFormatForPath(brokenUnit)).toBe("plist");
    }
  } finally { f.close(); }
});

test("a LaunchAgent with '<string>a > b</string>' in EnvironmentVariables updates cleanly and rollback restore is never blocked by validation", async () => {
  const f = fixture();
  try {
    const home = join(f.root, "home");
    const initialDist = runtimeAt(f.root, "release-0.6.0-gt", "0.6.0");
    const unit = servicePlist(home, initialDist, f.databaseFile);
    const withGt = readFileSync(unit, "utf8").replace(
      "<key>EnvironmentVariables</key>\n  <dict>\n",
      "<key>EnvironmentVariables</key>\n  <dict>\n    <key>EXPR</key>\n    <string>a > b</string>\n",
    );
    writeFileSync(unit, withGt);
    const release = watchLease(f.databaseFile, f.system.now());
    const { machine } = darwinWorld(f, home, release);
    const outcome = await f.start({
      serviceUnit: machine.serviceUnit, watchUnits: machine.watchUnits, servicePids: machine.servicePids, serviceLoaded: machine.serviceLoaded,
      stopService: machine.stopService, restartService: machine.restartService, processAlive: machine.processAlive, healthy: machine.healthy,
    });
    expect(outcome.phase, outcome.message).toBe("complete");
    expect(readFileSync(unit, "utf8")).toContain("<string>a > b</string>");
  } finally { f.close(); }

  // Rollback restore: even if the saved original plist would not pass plutil -lint, restore still restarts it cleanly.
  const f2 = fixture();
  try {
    const home = join(f2.root, "home");
    const unit = servicePlist(home, f2.oldDist, f2.databaseFile);
    const invalidOriginal = readFileSync(unit, "utf8").replace(
      "<key>EnvironmentVariables</key>\n  <dict>\n",
      "<key>EnvironmentVariables</key>\n  <dict>\n    <key>RAW</key>\n    <string>a & b</string>\n",
    );
    writeFileSync(unit, invalidOriginal);
    const release = watchLease(f2.databaseFile, f2.system.now());
    const { machine } = darwinWorld(f2, home, release);
    const restored = await f2.start({
      serviceUnit: () => unit,
      watchUnits: () => [],
      servicePids: machine.servicePids,
      serviceLoaded: machine.serviceLoaded,
      stopService: machine.stopService,
      restartService: machine.restartService,
      processAlive: machine.processAlive,
      healthy: async j => j.phase === "rolling-back",
    });
    expect(restored.phase, restored.message).toBe("restored");
    expect(readFileSync(unit, "utf8")).toBe(invalidOriginal);
  } finally { f2.close(); }
});

test("a systemd .service unit containing 'ProgramArguments' text is treated as systemd, never as a plist", async () => {
  const f = fixture();
  try {
    const unit = join(f.root, "toolroll-up.service");
    const oldNode = "/nodes/v22/bin/node";
    const newNode = "/nodes/v24/bin/node";
    const unitText = `[Unit]\nDescription=Toolroll\n[Service]\nEnvironment=PATH=/nodes/v22/bin:/usr/bin\nExecStart=${oldNode} ${f.oldDist}/controller-service.js ${oldNode} ${f.oldDist}/cli.js up --db /srv/ProgramArguments/orders.db\nRestart=always\n`;
    writeFileSync(unit, unitText);

    expect(unitFormatForPath(unit)).toBe("systemd");
    expect(unitNode(unitText, unitFormatForPath(unit))).toBe(oldNode);
    const pointedDist = pointUnitAt(unitText, f.oldDist, "/opt/R&D/dist", unitFormatForPath(unit));
    expect(pointedDist).toContain("/opt/R&D/dist/cli.js");
    expect(pointedDist).not.toContain("&amp;");
    expect(pointedDist).toContain("--db /srv/ProgramArguments/orders.db");

    const pointedNode = pointUnitNode(unitText, newNode, unitFormatForPath(unit));
    expect(pointedNode).toContain(`ExecStart=${newNode} ${f.oldDist}/controller-service.js ${newNode} ${f.oldDist}/cli.js up --db /srv/ProgramArguments/orders.db`);
    expect(pointedNode).toContain("Environment=PATH=/nodes/v24/bin:/nodes/v22/bin:/usr/bin");

    const outcome = await f.start({
      serviceUnit: () => unit,
    });
    expect(outcome.phase, outcome.message).toBe("complete");
    const written = readFileSync(unit, "utf8");
    expect(written).toContain(`${outcome.journal!.to.dist}/controller-service.js`);
    expect(written).toContain("--db /srv/ProgramArguments/orders.db");
    expect(written).not.toContain("<key>ProcessType</key>");
  } finally { f.close(); }
});
