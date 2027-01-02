import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyTag } from "../../scripts/release-verify.mjs";
import { refuseTrial, verifyUpdateSettings } from "./verify-update.mjs";
import { signFeed } from "./appcast.mjs";
import { BUNDLED_NODE_VERSION, verifyBundledDaemon } from "./bundle-daemon.mjs";
import { renderHomebrewCask } from "./render-homebrew-cask.mjs";

const repo = "ap9000/toolroll";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

export async function publish(tag, tools) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw Error("Specify a release tag such as v1.2.3");
  const version = tag.slice(1);
  const name = `Toolroll-${version}-macos.dmg`;
  async function published() {
    const release = tools.release(tag);
    if (release.tag_name !== tag || release.draft !== false || release.prerelease !== false || !release.published_at || !release.id) {
      throw Error("Expected a public stable GitHub release");
    }
    const sha = await tools.commit(tag);
    if (/^[0-9a-f]{40}$/.test(release.target_commitish) && release.target_commitish !== sha) throw Error("Release commit differs from the tag");
    if (!/^[a-f0-9]{40}$/.test(sha) || !tools.runs(sha).some(run =>
      run.head_sha === sha && run.head_branch === tag && run.event === "push" && run.conclusion === "success")) {
      throw Error("No successful Publish run for this exact tag and commit");
    }
    return { release, sha };
  }
  const { release, sha } = await published();
  const releaseID = release.id;
  async function current() {
    const live = await published();
    if (live.sha !== sha || live.release.id !== releaseID) throw Error("Release changed during packaging");
    return live.release.assets;
  }
  async function upload(file, data) {
    const assets = await current();
    if (file !== name && assets.find(asset => asset.name === name)?.digest !== "sha256:" + sha256) {
      throw Error("Published image changed before uploading " + file);
    }
    const existing = assets.find(asset => asset.name === file);
    if (!existing) tools.upload(file, data);
    else if (existing.digest !== "sha256:" + hash(data)) throw Error("Refusing to replace " + file);
  }

  const prior = release.assets.find(asset => asset.name === name);
  const dmg = prior ? tools.download(name) : tools.build(sha, version);
  if (prior && prior.digest !== "sha256:" + hash(dmg)) throw Error("Existing DMG digest mismatch");
  tools.verify(dmg, version, sha);
  await current();
  const sha256 = hash(dmg);
  const feed = tools.feed(sha, version);
  await upload(name, dmg);
  await upload(name + ".sha256", `${sha256}  ${name}\n`);
  await upload("appcast.xml", feed);
  await upload("toolroll.rb", renderHomebrewCask({ version, sha256 }));
}

function macTools(tag, directory) {
  const key = process.env.TOOLROLL_SPARKLE_PUBLIC_KEY;
  // SwiftPM unpacks the signing tools next to the pinned framework.
  const bin = process.env.TOOLROLL_SPARKLE_BIN ?? join(import.meta.dirname, "../.build/artifacts/mac/Sparkle/bin");
  const identity = process.env.TOOLROLL_SIGN_IDENTITY;
  const team = /^Developer ID Application: .+ \(([A-Z0-9]{10})\)$/.exec(identity ?? "")?.[1];
  const missing = Object.entries({
    TOOLROLL_SIGN_IDENTITY: team, TOOLROLL_NOTARY_PROFILE: process.env.TOOLROLL_NOTARY_PROFILE,
    TOOLROLL_SPARKLE_PUBLIC_KEY: /^[A-Za-z0-9+/]{43}=$/.test(key ?? ""), TOOLROLL_SPARKLE_BIN: isAbsolute(bin) && existsSync(join(bin, "sign_update")),
  }).filter(([, valid]) => !valid).map(([name]) => name);
  if (missing.length) throw Error("Missing or invalid: " + missing.join(", ") + ". See docs/guide/mac-release.md.");
  const run = (tool, args) => {
    try {
      return execFileSync(tool, args, { cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      // Node includes arguments and captured output in subprocess errors.
      throw Error(`${basename(tool)} failed. Check signing and release access.`);
    }
  };
  if (!run("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"]).includes(`"${identity}"`)) {
    throw Error("The identity in TOOLROLL_SIGN_IDENTITY isn't in this Mac's keychain.");
  }
  const githubApi = path => JSON.parse(run("gh", ["api", "--hostname", "github.com", path]));
  const api = path => githubApi("repos/" + repo + "/" + path);
  const github = ["--repo", "github.com/" + repo];
  const curl = ["--proto", "=https", "--proto-redir", "=https", "-fsSL"];
  const root = join(directory, "source");
  const dmg = join(directory, `Toolroll-${tag.slice(1)}-macos.dmg`);
  const mount = join(directory, "image");
  return {
    release: () => api("releases/tags/" + tag),
    async commit() {
      const sha = api("commits/" + tag).sha;
      await verifyTag(repo, sha, tag, githubApi);
      return sha;
    },
    runs: sha => api("actions/workflows/publish.yml/runs?event=push&head_sha=" + sha).workflow_runs,
    build(sha, version) {
      const archive = join(directory, "source.tgz");
      run("/usr/bin/curl", [...curl, `https://codeload.github.com/${repo}/tar.gz/${sha}`, "-o", archive]);
      const source = hash(readFileSync(archive));
      const unpack = folder => {
        if (hash(readFileSync(archive)) !== source) throw Error("The downloaded source changed during the release.");
        mkdirSync(folder);
        run("/usr/bin/tar", ["-xzf", archive, "--strip-components=1", "-C", folder]);
        if (JSON.parse(readFileSync(join(folder, "package.json"), "utf8")).version !== version) throw Error("Tag and package version differ");
      };
      const base = { HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: directory, TOOLROLL_SIGN_IDENTITY: identity };
      // The checks build and run package code, so they get their own copy. The image is built from a fresh one.
      const checks = join(directory, "checks");
      unpack(checks);
      try {
        execFileSync("/bin/bash", ["mac/scripts/verify-computer-use.sh", "release"], { cwd: checks, env: base, stdio: "ignore" });
      } catch { throw Error("The signed computer use checks failed. Nothing was uploaded. See docs/guide/mac-computer-use.md."); }
      rmSync(checks, { force: true, recursive: true });
      unpack(root);
      const env = { ...base, TOOLROLL_BUILD_NUMBER: version, TOOLROLL_NOTARY_PROFILE: process.env.TOOLROLL_NOTARY_PROFILE,
        TOOLROLL_SPARKLE_PUBLIC_KEY: key, TOOLROLL_RELEASE_COMMIT: sha };
      try {
        execFileSync("/bin/bash", ["mac/build-dmg.sh", "--version", version, "--universal", "--notarize", "--output", dmg],
          { cwd: root, env, stdio: "ignore" });
      } catch { throw Error("The signed build or its notarization failed. Nothing was uploaded."); }
      return readFileSync(dmg);
    },
    download(name) {
      run("gh", ["release", "download", tag, ...github, "-p", name, "--dir", directory]);
      return readFileSync(dmg);
    },
    verify(bytes, version, sha) {
      if (!bytes.equals(readFileSync(dmg))) throw Error("DMG changed");
      const req = `anchor apple generic and certificate leaf[subject.OU] = "${team}" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists`;
      run("/usr/bin/codesign", ["--verify", "--strict", "-R", "=" + req, dmg]);
      run("/usr/bin/xcrun", ["stapler", "validate", dmg]);
      run("/usr/sbin/spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", dmg]);
      mkdirSync(mount);
      run("/usr/bin/hdiutil", ["attach", "-readonly", "-nobrowse", "-mountpoint", mount, dmg]);
      try {
        const app = join(mount, "Toolroll.app");
        refuseTrial(app);
        run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R", "=" + req + ' and identifier "com.toolroll.mac"', app]);
        run("/usr/sbin/spctl", ["--assess", "--type", "execute", app]);
        const plist = JSON.parse(run("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(app, "Contents/Info.plist")]));
        verifyUpdateSettings(plist, version, sha, key);
        const daemon = verifyBundledDaemon(join(app, "Contents/Resources"), ["arm64", "x64"]);
        if (daemon.version !== version || daemon.commit !== sha || daemon.nodeVersion !== BUNDLED_NODE_VERSION) {
          throw Error("Bundled daemon does not match this release.");
        }
      } finally {
        run("/usr/bin/hdiutil", ["detach", mount]);
      }
    },
    feed(sha, version) {
      const changelog = run("/usr/bin/curl", [...curl, `https://raw.githubusercontent.com/${repo}/${sha}/CHANGELOG.md`]);
      return signFeed({ run, directory, version, key, changelog, signer: join(bin, "sign_update") });
    },
    upload(name, data) {
      const path = join(directory, name);
      writeFileSync(path, data);
      run("gh", ["release", "upload", tag, ...github, path]);
      console.log("Uploaded " + name);
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = mkdtempSync(join(tmpdir(), "toolroll-release-"));
  const tag = process.argv[2] ?? "";
  try { await publish(tag, macTools(tag, dir)); }
  catch (error) {
    console.error("Mac release stopped. " + error.message);
    process.exitCode = 1;
  } finally { rmSync(dir, { force: true, recursive: true }); }
}
