// Proves the Mac app's update from start to finish on this Mac: an older copy finds, downloads, checks and installs a
// newer one from a feed on localhost, and keeps working when the update is bad. The copies differ from the shipped app
// only through the UPDATE_TRIAL build flag, which every release script refuses. They run in demo mode in a temporary
// folder with their own home, name and id, and are signed with this Mac's Apple Development identity.
//
//   node mac/scripts/update-trial.mjs [--out <folder for the pictures and the summary>] [--only <case,case>]
//
// Not covered: Developer ID, notarization, Gatekeeper, and a folder this account can't write to, where Sparkle asks
// for an administrator's password.
import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { signFeed } from "./appcast.mjs";

const { values } = parseArgs({ options: { out: { type: "string" }, only: { type: "string" } } });
const mac = resolve(import.meta.dirname, "..");
const world = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-update-trial-")));
const folder = join(world, "run");
const out = values.out ? resolve(values.out) : join(world, "pictures");
const app = join(folder, "app/Toolroll.app");
const only = values.only?.split(",");
const id = "com.toolroll.mac.trial";
const run = (tool, args, options = {}) => execFileSync(tool, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
const plist = (path, key) => run("/usr/bin/plutil", ["-extract", key, "raw", join(path, "Contents/Info.plist")]).trim();
const version = path => plist(path, "CFBundleVersion");

function check(ok, words) { if (!ok) throw Error(words); }

async function until(words, test, seconds = 40) {
  const deadline = performance.now() + seconds * 1000;
  for (;;) {
    const found = await test();
    if (found) return found;
    if (performance.now() > deadline) throw Error("Timed out waiting for " + words + "\n" + tail());
    await new Promise(done => setTimeout(done, 50));
  }
}

const log = () => existsSync(join(folder, "log"))
  ? readFileSync(join(folder, "log"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const tail = () => log().slice(-6).map(entry => JSON.stringify(entry)).join("\n");
// macOS keeps preferences by app id, whatever the home folder. This id belongs to the trial alone.
const forget = () => { try { run("/usr/bin/defaults", ["delete", id]); } catch { /* there were none */ } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

// One request handler per case. Every address the app may ask for is under /releases, as on GitHub.
let answer = () => null;
let asked = [];
const server = createServer((request, response) => {
  asked.push(request.url);
  const reply = answer(request.url, response);
  if (reply === null) { response.writeHead(404).end(); return; }
  if (reply) response.writeHead(200, { "content-length": reply.length }).end(reply);
});

function build(number, releases, key) {
  const path = join(world, number, "Toolroll.app");
  run("/bin/bash", [join(mac, "build-app.sh"), "--update-trial", folder, releases, "--version", number, "--output", path],
    { env: { ...process.env, TOOLROLL_SPARKLE_PUBLIC_KEY: key, TOOLROLL_SIGN_IDENTITY: "", TOOLROLL_BUILD_NUMBER: "" }, maxBuffer: 1 << 28 });
  const image = join(world, number, `Toolroll-${number}-macos.dmg`);
  run("/bin/bash", [join(mac, "build-dmg.sh"), "--app", path, "--version", number, "--output", image]);
  return { path, image };
}

/** The release's own feed code, pointed at this Mac just before the feed is signed. */
function makeFeed({ offered, image, signer, keyFile, key, releases, change = xml => xml }) {
  const directory = mkdtempSync(join(world, "feed-"));
  writeFileSync(join(directory, `Toolroll-${offered}-macos.dmg`), readFileSync(image));
  const sign = (tool, args) => {
    const file = args.at(-1);
    if (args[0] === "--disable-signing-warning") {
      writeFileSync(file, change(readFileSync(file, "utf8").replaceAll("https://github.com/ap9000/toolroll/releases", releases)
        .replace("com.toolroll.mac<", id + "<")));
    }
    return run(tool, ["--ed-key-file", keyFile, ...args]);
  };
  const changelog = `## ${offered} — 2026-12-26\n\n### New\n- **A newer copy.** It came from this Mac.\n- **Its notes.** They travel inside the signed feed.\n`;
  try { return Buffer.from(signFeed({ run: sign, directory, version: offered, key, changelog, signer })); }
  finally { rmSync(directory, { recursive: true }); }
}

function start(binary = join(app, "Contents/MacOS/ToolrollApp")) {
  const child = spawn(binary, [], { env: { PATH: "/usr/bin:/bin", TMPDIR: tmpdir() }, stdio: "ignore" });
  return { pid: child.pid, gone: new Promise(done => child.once("exit", done)) };
}

async function tell(command, value = "") {
  const before = log().length;
  writeFileSync(join(folder, "command.new"), `${command}\n${value}`);
  renameSync(join(folder, "command.new"), join(folder, "command"));
  const entry = await until(command + " " + value, () => log().slice(before).find(line => line.event === "command"));
  return entry.done === "yes";
}
/** Presses the card's own button until the app moves on. */
const press = (label, moved) => {
  const from = log().length;
  return until(`the ${label} button to work`, async () => await tell("press", label) && until("", () =>
    log().slice(from).find(entry => entry.event === "phase" && moved.test(entry.phase)), 2).catch(() => null));
};
const phase = (words, test, from = 0) => until(words, () => log().slice(from).findLast(entry => entry.event === "phase" && test(entry.phase)));

async function picture(name) {
  mkdirSync(out, { recursive: true });
  check(await tell("picture", join(out, name + ".png")), "Could not draw the window for " + name);
}

async function quit(process_) {
  await tell("quit");
  await until("the app to quit", () => !alive(process_.pid));
}

function stopStrays() {
  for (const pid of new Set(log().map(entry => Number(entry.pid)))) {
    if (!alive(pid)) continue;
    let command = "";
    try { command = run("/bin/ps", ["-o", "command=", "-p", String(pid)]); } catch { continue; }
    if (command.startsWith(world)) process.kill(pid);
  }
}

async function main() {
  await new Promise(done => server.listen(0, "localhost", done));
  const releases = `http://localhost:${server.address().port}/releases`;
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64");
  const keyFile = join(world, "throwaway-key");
  writeFileSync(keyFile, Buffer.from(privateKey.export({ format: "jwk" }).d, "base64url").toString("base64"), { mode: 0o600 });
  const signer = join(mac, ".build/trial/artifacts/mac/Sparkle/bin/sign_update");

  console.log("Building three copies (the first takes several minutes).");
  const [oldest, older, newer] = ["0.9.0", "1.0.0", "1.1.0"].map(number => build(number, releases, key));
  const good = readFileSync(newer.image);
  const signing = { signer, keyFile, key, releases };
  const feeds = {
    newer: makeFeed({ ...signing, offered: "1.1.0", image: newer.image }),
    older: makeFeed({ ...signing, offered: "0.9.0", image: oldest.image }),
    disguised: makeFeed({ ...signing, offered: "1.2.0", image: oldest.image }),
    wrongImageSignature: makeFeed({ ...signing, offered: "1.1.0", image: newer.image,
      change: xml => xml.replace(/edSignature="[^"]+"/, `edSignature="${Buffer.alloc(64, 7).toString("base64")}"`) }),
  };
  feeds.tampered = Buffer.from(feeds.newer.toString().replace("It came from", "This came from").replace("A newer copy", "A nicer copy"));
  check(!feeds.tampered.equals(feeds.newer), "The tampered feed did not change");
  const serve = (feed, image = () => good) => (url, response) =>
    url === "/releases/latest/download/appcast.xml" ? feed : url.endsWith("-macos.dmg") ? image(response) : null;

  /** In small steps, as from a real connection: macOS groups progress, and one burst can end without a last report. */
  function sendHalf(response) {
    response.writeHead(200, { "content-length": good.length });
    const step = Math.ceil(good.length / 80);
    let sent = 0;
    return new Promise(done => { const timer = setInterval(() => {
      if (sent >= good.length >> 1 || response.destroyed) { clearInterval(timer); done(); return; }
      const end = Math.min(good.length >> 1, sent + step);
      response.write(good.subarray(sent, end));
      sent = end;
    }, 50); });
  }

  async function fresh(from = older.path) {
    stopStrays();
    forget();
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(join(folder, "home"), { recursive: true });
    mkdirSync(join(folder, "app"));
    run("/usr/bin/ditto", [from, app]);
    asked = [];
  }
  function stillOld() {
    check(version(app) === "1.0.0", "The old copy was replaced");
    run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  }
  async function opensAgain() {
    const count = log().length;
    answer = () => null;
    const again = start();
    await until("the old copy to open again", () => log().slice(count).find(entry => entry.event === "launched" && entry.version === "1.0.0"));
    await quit(again);
  }
  /** The app checks by itself as it opens. A person then opens the card from the app menu. */
  async function openCard() {
    const copy = start();
    await until("the automatic check", () => asked.some(url => url.endsWith("appcast.xml")));
    const titles = ["Update to 1.1.0…", "Update to 1.2.0…", "Check for Updates…"];
    await until("the app menu", async () => { for (const title of titles) if (await tell("menu", title)) return true; return false; });
    return copy;
  }
  async function offered() {
    const copy = await openCard();
    await phase("the offer", name => name === "available");
    return copy;
  }
  async function refused(copy, words, name) {
    const entry = await phase("the refusal", text => text.startsWith("failed"));
    check(entry.status === words, `Expected “${words}”, got “${entry.status}”`);
    await picture(name);
    answer = () => null;
    asked = [];
    await until("Try Again to check again", async () => await tell("press", "Try Again") && until("", () => asked.length > 0, 5).catch(() => null));
    stillOld();
    await until("that check to end", () => log().findLast(line => line.event === "phase").phase.startsWith("failed"));
    await quit(copy);
    await opensAgain();
    stillOld();
  }
  /** The button only asks; the app restarts after the question is answered. */
  async function confirmRestart(copy) {
    await until("the question", async () => await tell("press", "Restart") || (await tell("press", "Restart to Update"), false));
    await until("the restart", async () => !alive(copy.pid) || log().some(line => line.phase === "restarting") || (await tell("press", "Restart"), false));
  }
  const unverified = "Couldn’t verify the update. Nothing was installed.";
  const unchecked = "Couldn’t check for updates.";

  const cases = {
    async neverReleased() {
      check(readFileSync(join(older.path, "Contents/MacOS/ToolrollApp")).includes("ToolrollUpdateTrial"), "The program doesn't carry the trial mark");
      let refusal = "";
      try {
        run("/bin/bash", [join(mac, "build-dmg.sh"), "--app", older.path, "--version", "1.0.0", "--output", join(world, "refused.dmg"), "--require-signing"],
          { env: { ...process.env, TOOLROLL_SIGN_IDENTITY: "none" } });
      } catch (error) { refusal = error.stderr; }
      check(refusal.includes("update trial"), "The release script took an update trial");
    },
    async update() {
      await fresh();
      let release;
      answer = serve(feeds.newer, response => {
        const sent = sendHalf(response);
        release = () => sent.then(() => response.end(good.subarray(good.length >> 1)));
      });
      const copy = await offered();
      const entry = log().findLast(line => line.phase === "available");
      check(entry.status === "1.1.0 is available" && entry.notes.includes("newer copy"), "The offer has no version or notes");
      await picture("1-available");
      await press("Download", /^(downloading|preparing|ready|failed)/);
      await phase("half the download", name => /^downloading\(Optional\(0\.[3-9]/.test(name));
      await picture("2-downloading");
      release();
      await phase("the ready update", name => name === "ready");
      await picture("3-ready");
      stillOld();
      await confirmRestart(copy);
      const relaunched = await until("the newer copy to open", () => log().find(line => line.event === "launched" && line.version === "1.1.0"), 90);
      check(!alive(copy.pid), "The old copy is still running");
      const command = run("/bin/ps", ["-o", "command=", "-p", relaunched.pid]);
      check(command.startsWith(app), "The newer copy runs from somewhere else");
      check(version(app) === "1.1.0", "The app on disk is not the newer one");
      run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
      const count = log().findIndex(line => line.event === "launched" && line.version === "1.1.0");
      check(await until("the app menu", () => tell("menu", "Check for Updates…")), "The newer copy can't check");
      await phase("up to date", name => name === "current", count);
      await picture("5-newer-copy");
      await quit({ pid: Number(relaunched.pid) });
    },
    async quitWhenReady() {
      await fresh();
      answer = serve(feeds.newer);
      const copy = await offered();
      await press("Download", /^(downloading|preparing|ready|failed)/);
      await phase("the ready update", name => name === "ready");
      await quit(copy);
      await until("the update to install after quitting", () => existsSync(join(app, "Contents/Info.plist")) && version(app) === "1.1.0", 90);
      run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
      check(!log().some(line => line.event === "launched" && line.version === "1.1.0"), "Quitting reopened the app");
    },
    async changedImage() {
      await fresh();
      const changed = Buffer.from(good);
      changed[changed.length >> 1] ^= 1;
      answer = serve(feeds.newer, () => changed);
      const copy = await offered();
      await press("Download", /^(downloading|preparing|ready|failed)/);
      await refused(copy, unverified, "bad-changed-image");
    },
    async wrongSignature() {
      await fresh();
      answer = serve(feeds.wrongImageSignature);
      const copy = await offered();
      await press("Download", /^(downloading|preparing|ready|failed)/);
      await refused(copy, unverified, "bad-wrong-signature");
    },
    async changedFeed() {
      await fresh();
      answer = serve(feeds.tampered);
      const copy = await openCard();
      await refused(copy, unchecked, "bad-changed-feed");
      check(!log().some(line => line.phase === "available"), "A changed feed was offered");
    },
    async olderVersion() {
      await fresh();
      answer = serve(feeds.older);
      const copy = await openCard();
      await phase("up to date", name => name === "current");
      await picture("older-version");
      check(!log().some(line => line.phase === "available"), "An older version was offered");
      await quit(copy);
      stillOld();
    },
    async olderInsideNewer() {
      await fresh();
      answer = serve(feeds.disguised);
      const copy = await offered();
      await press("Download", /^(downloading|preparing|ready|failed)/);
      const entry = await phase("a refusal or a ready update", name => name.startsWith("failed") || name === "ready");
      if (entry.phase === "ready") {
        await confirmRestart(copy);
        await until("the end of the attempt", () => log().findLast(line => line.phase?.startsWith("failed")) || !alive(copy.pid), 60);
      }
      if (alive(copy.pid)) { await picture("bad-older-inside-newer"); await quit(copy); }
      stillOld();
    },
    async missingFeed() {
      await fresh();
      answer = () => null;
      const copy = await openCard();
      const entries = log();
      check(!entries.slice(0, entries.findIndex(entry => entry.event === "command" && entry.done === "yes")).some(entry => entry.phase?.startsWith("failed")),
        "A failed automatic check was shown");
      await refused(copy, unchecked, "bad-missing-feed");
    },
    async cutOff() {
      await fresh();
      answer = serve(feeds.newer, response => {
        response.writeHead(200, { "content-length": good.length });
        response.write(good.subarray(0, good.length >> 1), () => response.destroy());
      });
      const copy = await offered();
      await press("Download", /^(downloading|preparing|ready|failed)/);
      await refused(copy, "Couldn’t download the update.", "bad-cut-off");
    },
    async quitDuringDownload() {
      await fresh();
      answer = serve(feeds.newer, response => {
        sendHalf(response);
      });
      const copy = await offered();
      await press("Download", /^(downloading|preparing|ready|failed)/);
      await phase("half the download", name => /^downloading\(Optional\(0\.[3-9]/.test(name));
      await quit(copy);
      stillOld();
      await opensAgain();
      stillOld();
    },
    async readOnlyImage() {
      await fresh();
      answer = serve(feeds.newer);
      const mount = join(world, "mounted");
      mkdirSync(mount, { recursive: true });
      run("/usr/bin/hdiutil", ["attach", "-readonly", "-nobrowse", "-mountpoint", mount, older.image]);
      try {
        const copy = start(join(mount, "Toolroll.app/Contents/MacOS/ToolrollApp"));
        await until("the app menu", () => tell("menu", "Check for Updates…"));
        const entry = await phase("the refusal", name => name.startsWith("failed"));
        check(entry.status === "Move Toolroll to Applications and open it there to update.", "Got " + entry.status);
        await picture("bad-read-only");
        await quit(copy);
      } finally { run("/usr/bin/hdiutil", ["detach", "-force", mount]); }
    },
  };

  const results = {};
  for (const [name, test] of Object.entries(cases)) {
    if (only && !only.includes(name)) continue;
    try { await test(); results[name] = "passed"; }
    catch (error) { results[name] = "FAILED " + error.message; process.exitCode = 1; }
    console.log(`${name}: ${results[name]}`);
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "summary.json"), JSON.stringify(results, null, 2) + "\n");
}

function cleanUp() {
  stopStrays();
  forget();
  server.closeAllConnections();
  server.close();
  rmSync(world, { recursive: true, force: true });
  rmSync(join(homedir(), "Library/Caches", id), { recursive: true, force: true });
  rmSync(join(homedir(), "Library/Preferences", id + ".plist"), { force: true });
}
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { cleanUp(); process.exit(1); });
try { await main(); }
finally { cleanUp(); }
