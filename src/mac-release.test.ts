import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { assertIsolated, isolatedEnvironment } from "../scripts/isolated-env.mjs";
import { refuseTrial, verifyUpdateSettings } from "../mac/scripts/verify-update.mjs";
import { expectedBundledPaths, normalizeTargetArches, verifyBundledDaemon } from "../mac/scripts/bundle-daemon.mjs";
import { renderHomebrewCask } from "../mac/scripts/render-homebrew-cask.mjs";
import { changelogWith } from "./release-main.js";

describe("renderHomebrewCask", () => {
  it("renders a valid Homebrew Cask stanza pointing to the signed GitHub Release DMG", () => {
    const sha = "a".repeat(64);
    const cask = renderHomebrewCask({ version: "v0.9.116", sha256: sha });

    expect(cask).toContain('cask "toolroll" do');
    expect(cask).toContain('version "0.9.116"');
    expect(cask).toContain(`sha256 "${sha}"`);
    expect(cask).toContain('url "https://github.com/ap9000/toolroll/releases/download/v#{version}/Toolroll-#{version}-macos.dmg"');
    expect(cask).toContain('depends_on macos: ">= :sonoma"');
    expect(cask).toContain('conflicts_with formula: "ap9000/toolroll/toolroll"');
    expect(cask).toContain("brew uninstall --formula --ignore-dependencies ap9000/toolroll/toolroll");
    expect(cask).not.toContain('depends_on formula:');
    expect(cask).toContain('app "Toolroll.app"');
    expect(cask).toContain('binary "#{appdir}/Toolroll.app/Contents/Resources/bin/toolroll"');
    expect(cask).toContain('binary "#{appdir}/Toolroll.app/Contents/Resources/bin/standing-orders"');
    expect(cask).not.toContain(".config/nightorders");
  });

  it("refuses malformed versions or non-hex sha256 digests", () => {
    expect(() => renderHomebrewCask({ version: "not-a-version", sha256: "a".repeat(64) })).toThrow(/Invalid Toolroll version/);
    expect(() => renderHomebrewCask({ version: "0.9.116", sha256: "short" })).toThrow(/Invalid SHA-256/);
    expect(() => renderHomebrewCask({ version: "0.9.116", sha256: "a".repeat(64), asset: "../evil.dmg" })).toThrow(/Invalid DMG asset/);
  });
});

describe("macOS release signing contract", () => {
  type Step = { id?: string; name?: string; if?: string; run?: string; env?: Record<string, string> };
  const workflow = parse(readFileSync(join(import.meta.dirname, "../.github/workflows/mac-release.yml"), "utf8")) as {
    on: { release: unknown; workflow_dispatch: { inputs: Record<string, { default?: boolean }> } };
    jobs: Record<string, { outputs?: Record<string, string>; steps: Step[] }>;
  };
  const build = workflow.jobs["build"]!;
  const secrets = build.steps.find(step => step.id === "secrets")!;
  const upload = workflow.jobs["publish-dmg"]!.steps.find(step => step.name === "Upload DMG and checksum to GitHub Release")!;
  const apple = ["APPLE_DEVELOPER_ID_P12", "APPLE_DEVELOPER_ID_PASSWORD", "APPLE_SIGN_IDENTITY", "APPLE_NOTARY_KEY_BASE64", "APPLE_NOTARY_KEY_ID", "APPLE_NOTARY_ISSUER_ID"];
  const root = mkdtempSync(join(tmpdir(), "mac-release-"));
  const world = isolatedEnvironment({ root });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  let counter = 0;

  function runStep(step: Step, vars: Record<string, string>, missing: readonly string[] = apple) {
    const output = join(root, `output-${counter++}`);
    const env = { ...world.env, ...vars, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: output + "-summary" };
    // Only stand-ins enter the shell; no Apple credentials are inherited or loaded.
    const fixtures = apple.map(name => `export ${name}=${missing.includes(name) ? "''" : "fixture"}`).join("\n");
    assertIsolated(env, { root });
    const result = spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", `${fixtures}\n${step.run}`], { cwd: root, env, encoding: "utf8" });
    return { result, output };
  }

  /** Programs, not exported functions: on Linux the isolated bash starts through sh, which drops those. */
  function standIns(programs: Record<string, string>) {
    const folder = join(root, `stand-ins-${counter++}`);
    mkdirSync(folder);
    for (const [name, body] of Object.entries(programs)) writeFileSync(join(folder, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return `export PATH="${folder}:$PATH"`;
  }

  it("keeps hand-published releases and unsigned dry-runs, and gates every downstream step on the secrets decision", () => {
    expect(workflow.on.release).toEqual({ types: ["published"] });
    expect(workflow.on.workflow_dispatch.inputs["publish_release"]?.default).toBe(false);
    expect(workflow.on.workflow_dispatch.inputs["allow_unsigned"]?.default).toBe(true);
    expect(secrets.env).toMatchObject({ EVENT_NAME: "${{ github.event_name }}", PUBLISH_RELEASE: "${{ inputs.publish_release }}", RELEASE_TAG: "${{ github.event.release.tag_name || inputs.tag }}" });
    expect(build.outputs?.["skipped"]).toBe("${{ steps.secrets.outputs.skip }}");
    for (const step of build.steps.filter(step => step !== secrets)) expect(step.if).toBe("steps.secrets.outputs.skip != 'true'");
    for (const step of workflow.jobs["publish-dmg"]!.steps) expect(step.if).toBe("needs.build.outputs.skipped != 'true'");
  });

  it.each(["release", "workflow_dispatch"].flatMap(event => [apple, ...apple.map(name => [name]), []].map(missing => ({ event, missing, label: missing.join(",") || "none" }))))(
    "$event with missing secrets: $label",
    ({ event, missing }) => {
      const { result, output } = runStep({ run: `export TOOLROLL_SPARKLE_PUBLIC_KEY='${Buffer.alloc(32, 1).toString("base64")}'\n${secrets.run}` }, { EVENT_NAME: event, PUBLISH_RELEASE: event === "workflow_dispatch" ? "true" : "", RELEASE_TAG: "v0.9.116", ALLOW_UNSIGNED: "false" }, missing);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(output, "utf8")).toBe(`skip=${missing.length > 0}\n`);
      if (missing.length > 0) {
        expect(result.stdout).toContain("::warning title=No Mac download published::v0.9.116 has no Mac download from this run");
        expect(readFileSync(output + "-summary", "utf8")).toContain("No Mac download was published for v0.9.116");
      } else {
        expect(result.stdout).not.toContain("::warning");
        expect(existsSync(output + "-summary")).toBe(false);
      }
    },
  );

  it.each(["release", "workflow_dispatch"])("requires an update key before signing for %s", event => {
    for (const key of ["", "invalid"]) {
      const { result } = runStep({ run: `export TOOLROLL_SPARKLE_PUBLIC_KEY='${key}'\n${secrets.run}` },
        { EVENT_NAME: event, PUBLISH_RELEASE: "true", RELEASE_TAG: "v1.2.3" }, []);
      expect(result.status).toBe(1);
    }
    for (const step of [secrets, build.steps.find(step => step.id === "pack")!]) {
      expect(step.env?.["TOOLROLL_SPARKLE_PUBLIC_KEY"]).toBe("${{ secrets.TOOLROLL_SPARKLE_PUBLIC_KEY }}");
    }
  });

  it("binds the publication decision to the signed app settings and release", () => {
    const key = Buffer.alloc(32, 1).toString("base64");
    const commit = "1".repeat(40);
    const settings = {
      SUFeedURL: "https://github.com/ap9000/toolroll/releases/latest/download/appcast.xml",
      SUAllowsAutomaticUpdates: false, SUAllowsKeyRotationBeforeExtraction: false,
      ToolrollReleaseCommit: commit, CFBundleVersion: "1.2.3", CFBundleShortVersionString: "1.2.3",
      SUPublicEDKey: key, ToolrollRelease: true, SURequireSignedFeed: true, SUVerifyUpdateBeforeExtraction: true,
    };
    verifyUpdateSettings(settings, "1.2.3", commit, key);
    for (const field of Object.keys(settings)) {
      expect(() => verifyUpdateSettings({ ...settings, [field]: undefined }, "1.2.3", commit, key)).toThrow();
    }
    expect(() => verifyUpdateSettings(settings, "1.2.3", commit, Buffer.alloc(32, 2).toString("base64"))).toThrow();
    expect(() => verifyUpdateSettings({ ...settings, SUPublicEDKey: "bad" }, "1.2.3", commit, "bad")).toThrow();
    const pack = build.steps.find(step => step.id === "pack")!;
    expect(pack.run).toMatch(/hdiutil attach .*"\$DMG_PATH"[\s\S]*node mac\/scripts\/verify-update.mjs "\$MOUNT\/Toolroll.app"[\s\S]*echo "update_ready=true"/);
    expect(build.outputs?.["update_ready"]).toBe("${{ steps.pack.outputs.update_ready }}");
    expect(upload.env?.["UPDATE_READY"]).toBe("${{ needs.build.outputs.update_ready }}");
  });

  it("refuses a signed upload without confirmed update settings", () => {
    const { result } = runStep(upload, { EVENT_NAME: "release", TAG: "v1.2.3", SIGNED: "true", DMG_NAME: "test", RUNNER_TEMP: root });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("update settings");
  });

  it("keeps failing keychain tools out of workflow logs", () => {
    const pack = build.steps.find(step => step.id === "pack")!;
    const { result } = runStep({ run: `
      export TOOLROLL_SPARKLE_PUBLIC_KEY='${Buffer.alloc(32, 1).toString("base64")}'
      base64() { cat; }
      security() { echo private-marker; echo private-marker >&2; return 1; }
      ${pack.run}
    ` }, { EVENT_NAME: "release", APP_VERSION: "1.2.3", RUNNER_TEMP: root }, []);
    expect(result.status).toBe(1);
    expect((result.stdout + result.stderr).includes("private-marker")).toBe(false);
    expect(result.stdout).toContain("::error::");
  });

  it.each(["success", "failure"])("keeps signing output private on %s", outcome => {
    const script = join(import.meta.dirname, "../mac/build-dmg.sh");
    const { result } = runStep({ run: `
      mkdir -p Toolroll.app
      export TOOLROLL_SIGN_IDENTITY=private-marker
      ${standIns({ hdiutil: 'for last; do :; done; touch "$last"', codesign: `echo private-marker >&2; exit ${outcome === "success" ? 0 : 1}` })}
      bash "${script}" --app "$PWD/Toolroll.app" --output "$PWD/test.dmg" --version 1.2.3 --require-signing
    ` }, {});
    expect(result.status).toBe(outcome === "success" ? 0 : 1);
    expect((result.stdout + result.stderr).includes("private-marker")).toBe(false);
  });

  it("keeps the updater's own entitlements when signing with a Developer ID", () => {
    const { result } = runStep({ run: `
      mkdir -p bin/Sparkle.framework bin/x_GhosttyTerminal.bundle/terminfo/67
      touch bin/x_GhosttyTerminal.bundle/Info.plist bin/x_GhosttyTerminal.bundle/terminfo/67/ghostty
      printf '#!/bin/sh\n' > bin/ToolrollApp; chmod +x bin/ToolrollApp
      export BIN="$PWD/bin" SIGNED="$PWD/signed" TOOLROLL_SIGN_IDENTITY="Developer ID Application: Example (EXAMPLE123)"
      ${standIns({
        swift: 'case "$*" in *--show-bin-path*) echo "$BIN";; esac', node: ":", ditto: 'cp -R "$1" "$2"', xattr: ":",
        codesign: 'case "$*" in *--sign*) echo "$*" >> "$SIGNED";; esac',
      })}
      bash "${join(import.meta.dirname, "../mac/build-app.sh")}" --version 1.2.3 --output "$PWD/Signed.app"
    ` }, {});
    expect(result.status, result.stderr).toBe(0);
    const signed = readFileSync(join(root, "signed"), "utf8").trim().split("\n");
    expect(signed.map(line => line.slice(line.lastIndexOf("/") + 1)))
      .toEqual(["Downloader.xpc", "Installer.xpc", "Autoupdate", "Updater.app", "Sparkle.framework", "Signed.app"]);
    expect(signed.filter(line => line.includes("--deep"))).toEqual([]);
    expect(signed.filter(line => line.includes(" --entitlements "))).toEqual([signed[5]]);
    expect(signed[0]).toContain("--preserve-metadata=entitlements");
  });

  it("signs bundled daemon Mach-O binaries before Sparkle and applies Node JIT entitlements to daemon/node", () => {
    const { result } = runStep({ run: `
      mkdir -p bin/Sparkle.framework bin/x_GhosttyTerminal.bundle/terminfo/67
      touch bin/x_GhosttyTerminal.bundle/Info.plist bin/x_GhosttyTerminal.bundle/terminfo/67/ghostty
      printf '#!/bin/sh\n' > bin/ToolrollApp; chmod +x bin/ToolrollApp
      export BIN="$PWD/bin" SIGNED="$PWD/signed-bundled" TOOLROLL_SIGN_IDENTITY="Developer ID Application: Example (EXAMPLE123)"
      ${standIns({
        swift: 'case "$*" in *--show-bin-path*) echo "$BIN";; esac',
        node: `case "$2" in
          --list-mach-o) exec "${process.execPath}" "$@" ;;
          --resources)
            res="$3"
            mkdir -p "$res/daemon/dist" "$res/daemon/modules"
            for name in node dist/toolroll-engine modules/pty.node modules/unexpected; do
              printf '\\376\\355\\372\\317' > "$res/daemon/$name"
            done
            touch "$res/daemon/fake.dylib"
            ln -s modules/pty.node "$res/daemon/alias.node"
            ln -s . "$res/daemon/cycle"
            ;;
        esac`,
        ditto: 'cp -R "$1" "$2"', xattr: ":",
        codesign: 'case "$*" in *--sign*) echo "$*" >> "$SIGNED";; esac',
      })}
      bash "${join(import.meta.dirname, "../mac/build-app.sh")}" --version 1.2.3 --output "$PWD/Bundled.app"
    ` }, {});
    expect(result.status, result.stderr).toBe(0);
    const signed = readFileSync(join(root, "signed-bundled"), "utf8").trim().split("\n");
    expect(signed.map(line => line.slice(line.lastIndexOf("/") + 1))).toEqual([
      "toolroll-engine",
      "pty.node",
      "unexpected",
      "node",
      "Downloader.xpc",
      "Installer.xpc",
      "Autoupdate",
      "Updater.app",
      "Sparkle.framework",
      "Bundled.app",
    ]);
    expect(signed.filter(line => line.includes("--deep"))).toEqual([]);
    expect(signed[3]).toContain("entitlements-node.plist");
    expect(signed[9]).toContain("entitlements.plist");
  });

  it("verifies required bundled daemon files and manifest architectures", () => {
    expect(normalizeTargetArches({ universal: true })).toEqual(["arm64", "x64"]);
    expect(normalizeTargetArches({ arch: "x86_64" })).toEqual(["x64"]);
    const res = mkdtempSync(join(root, "daemon-verify-"));
    for (const file of expectedBundledPaths(res, ["arm64", "x64"])) {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, file.endsWith("manifest.json") ? JSON.stringify({ version: "0.9.273", nodeVersion: "v24.24.0", arches: ["arm64", "x64"] }) : "ok");
    }
    const run = (file: string, args: string[], options: { env: { PATH: string } }) => {
      expect(options.env.PATH).toBe("/usr/bin:/bin");
      if (file.endsWith("/lipo") && args[0]?.endsWith("/node")) expect(args.slice(1)).toEqual(["-verify_arch", "arm64", "x86_64"]);
      if (file.endsWith("/toolroll-engine")) return "toolroll-engine 0.1.0 schema 243";
      return file.endsWith("/node") ? "v24.24.0" : "0.9.273";
    };
    expect(verifyBundledDaemon(res, ["arm64", "x64"], run).version).toBe("0.9.273");
    for (const broken of ["lipo", "toolroll-engine", "toolroll"]) {
      expect(() => verifyBundledDaemon(res, ["arm64", "x64"], (file: string, ...args: [string[], { env: { PATH: string } }]) => {
        if (file.endsWith("/" + broken)) throw Error("Cannot run " + broken);
        return run(file, ...args);
      })).toThrow("Cannot run " + broken);
    }
    rmSync(join(res, "daemon/node"));
    expect(() => verifyBundledDaemon(res, ["arm64", "x64"])).toThrow(/Bundled daemon is incomplete/);
  });

  it("never releases an update trial, however it was built", () => {
    const mac = join(import.meta.dirname, "../mac");
    const contents = join(root, "Trial.app/Contents");
    mkdirSync(join(contents, "MacOS"), { recursive: true });
    const write = (binary: string, plist: string) => {
      writeFileSync(join(contents, "MacOS/ToolrollApp"), binary);
      writeFileSync(join(contents, "Info.plist"), plist);
    };
    const refuse = (run: string) => {
      const { result } = runStep({ run: `export TOOLROLL_SIGN_IDENTITY=fixture\n${run}` }, {});
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/update trial/);
    };
    const pack = `bash "${mac}/build-dmg.sh" --app "$PWD/Trial.app" --output "$PWD/trial.dmg" --version 1.2.3 --require-signing`;
    for (const [binary, plist] of [["\0ToolrollUpdateTrial\0", "plain"], ["plain", "<key>ToolrollUpdateTrialFolder</key>"]] as const) {
      write(binary, plist);
      expect(() => refuseTrial(join(root, "Trial.app"))).toThrow(/update trial/);
      refuse(pack);
    }
    write("plain", "plain");
    refuseTrial(join(root, "Trial.app"));
    const trial = `bash "${mac}/build-app.sh" --update-trial /trial http://localhost:1/releases`;
    refuse(`${standIns({ node: ":" })}\n${trial} --require-signing`);
    refuse(`${standIns({ node: ":" })}\n${trial.replace("localhost:1", "example.org")}`);
    for (const file of [".github/workflows/mac-release.yml", ".github/workflows/publish.yml", "mac/build-dmg.sh", "mac/scripts/release.mjs"]) {
      expect(readFileSync(join(mac, "..", file), "utf8")).not.toContain("--update-trial");
    }
  });

  it("stops at a Swift test run that ends early, even when swift itself reports success", () => {
    const step = build.steps.find(one => one.name === "Run Swift unit tests")!;
    const run = step.run!.replace("mac/", `${join(import.meta.dirname, "../mac")}/`);
    const status = (...said: string[]) => runStep({ run: `${standIns({ swift: said.map(line => `echo '${line}'`).join("\n") })}\n${run}` }, {}).result.status;
    const began = "◇ Test run started.", passed = "✔ Test run with 12 tests in 3 suites passed after 1.5 seconds.";
    expect(status(began, passed)).toBe(0);
    expect(status(began)).toBe(1);
    expect(status(passed, began)).toBe(1);
  });

  it("refuses a release without an identity or update key before building, and names what is missing", () => {
    const mac = join(import.meta.dirname, "../mac");
    const refuse = (run: string) => {
      const { result } = runStep({ run }, {});
      expect(result.status).toBe(1);
      return result.stderr;
    };
    const build = (more: string) => refuse(`${standIns({ security: ":" })}\n${more}\nbash "${mac}/build-dmg.sh" --notarize --version 1.2.3`);
    expect(build("")).toContain("needs a Developer ID Application identity");
    expect(build("export TOOLROLL_SIGN_IDENTITY=private-marker")).toMatch(/^error: --notarize needs the update key/);
    const publish = (more: string) => refuse(`${more}\n"${process.execPath}" "${mac}/scripts/release.mjs" v1.2.3`);
    const names = ["TOOLROLL_SIGN_IDENTITY", "TOOLROLL_NOTARY_PROFILE", "TOOLROLL_SPARKLE_PUBLIC_KEY", "TOOLROLL_SPARKLE_BIN"];
    expect(publish("export TOOLROLL_SPARKLE_BIN=/missing")).toContain(`Missing or invalid: ${names.join(", ")}.`);
    const partial = publish(`mkdir -p tools\ntouch tools/sign_update\nexport TOOLROLL_SIGN_IDENTITY=private-marker TOOLROLL_NOTARY_PROFILE=test TOOLROLL_SPARKLE_BIN="$PWD/tools"`);
    expect(partial).toContain("Missing or invalid: TOOLROLL_SIGN_IDENTITY, TOOLROLL_SPARKLE_PUBLIC_KEY.");
    expect(partial).not.toContain("private-marker");
  });

  it("runs the signed computer use checks before it builds the image, and never without a Developer ID", () => {
    const read = (file: string) => readFileSync(join(import.meta.dirname, "..", file), "utf8");
    const release = read("mac/scripts/release.mjs"), checks = release.indexOf('["mac/scripts/verify-computer-use.sh", "release"]');
    expect(release).toContain('"-R", "=" + req, dmg');
    expect(release).toContain('"-R", "=" + req + \' and identifier "com.toolroll.mac"\', app');
    expect(read("mac/scripts/verify-update.mjs")).toContain("const requirement = '=anchor apple generic");
    expect(checks).toBeGreaterThan(0);
    expect(release.indexOf('["mac/build-dmg.sh"')).toBeGreaterThan(checks);
    // The checks run package code, so the image comes from a copy unpacked after they finish.
    expect(release.slice(checks)).toMatch(/^[^\n]*cwd: checks,/);
    const fresh = release.indexOf("unpack(root)");
    expect(fresh).toBeGreaterThan(checks);
    expect(release.indexOf('["mac/build-dmg.sh"')).toBeGreaterThan(fresh);
    const script = join(import.meta.dirname, "../mac/scripts/verify-computer-use.sh");
    for (const identity of [undefined, "-", "Apple Development: Someone (AAAAAAAAAA)"]) {
      const ran = spawnSync("/bin/bash", [script, "release"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", ...(identity && { TOOLROLL_SIGN_IDENTITY: identity }) } });
      expect([ran.status, ran.stdout]).toEqual([1, ""]);
      expect(ran.stderr).toContain("Developer ID Application");
    }
    // Every signed check there is has to pass by name, so a skipped one fails the run.
    const wanted = [...read("mac/scripts/verify-computer-use.sh").matchAll(/"(\w+)\(\)"/g)].map(found => found[1]).sort();
    const tests = ["Bridge", "Session"].flatMap(name => [...read(`mac/Tests/ToolrollCoreTests/ComputerUse${name}Tests.swift`)
      .matchAll(/\.enabled\(if: SignedComputerUse\.enabled[^\n]*\n(?:\s*@\w+[^\n]*\n)*\s*func (\w+)\(/g)].map(found => found[1]!)).sort();
    expect(tests).toHaveLength(8);
    expect(wanted).toEqual(tests);
  });

  it("allows unsigned dry-run packaging without Apple secrets", () => {
    const { result, output } = runStep(secrets, { EVENT_NAME: "workflow_dispatch", PUBLISH_RELEASE: "false", RELEASE_TAG: "", ALLOW_UNSIGNED: "true" });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(output, "utf8")).toBe("skip=false\n");
  });

  it.each(["release", "workflow_dispatch"])("refuses unsigned GitHub Release uploads for %s even if the build gate were bypassed", event => {
    const { result } = runStep(upload, { EVENT_NAME: event, PUBLISH_RELEASE: "true", TAG: "v0.9.116", SIGNED: "false" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Refusing to upload an unsigned DMG");
  });
});

describe("Mac release from a public tag", () => {
  const sha = "1".repeat(40);
  const tag = "v1.2.3";
  function fakeTools() {
    const uploads: string[] = [];
    const release = { id: 1, tag_name: tag, draft: false, prerelease: false, published_at: "today", assets: [] as { name: string; digest: string }[] };
    const run = { head_sha: sha, head_branch: tag, event: "push", conclusion: "success" };
    const tools = {
      release: () => release, commit: () => sha, runs: () => [run],
      build: () => "DMG", verify: () => {},
      feed: () => "signed feed",
      upload: (name: string, data: string) => {
        uploads.push(name);
        release.assets.push({ name, digest: "sha256:" + createHash("sha256").update(data).digest("hex") });
      },
      download: () => "DMG",
    };
    return { run, tools, release, uploads };
  }

  it("publishes once, resumes after a partial upload and never replaces the signed archive", async () => {
    const { publish } = await import("../mac/scripts/release.mjs");
    const { tools, uploads } = fakeTools();
    await expect(publish(tag, { ...tools, upload(name: string, data: string) {
      if (name === "appcast.xml") throw Error("offline");
      tools.upload(name, data);
    } })).rejects.toThrow("offline");
    tools.build = () => { throw Error("duplicate build"); };
    await publish(tag, tools);
    await publish(tag, tools);
    expect(uploads).toEqual(["Toolroll-1.2.3-macos.dmg", "Toolroll-1.2.3-macos.dmg.sha256", "appcast.xml", "toolroll.rb"]);
  });

  it("refuses a draft, moved tag, failed publication or failed Gatekeeper check before upload", async () => {
    const { publish } = await import("../mac/scripts/release.mjs");
    const { tools, release, run, uploads } = fakeTools();
    release.draft = true;
    await expect(publish(tag, tools)).rejects.toThrow(/public/);
    release.draft = false;
    run.conclusion = "failure";
    await expect(publish(tag, tools)).rejects.toThrow(/Publish/);
    run.conclusion = "success";
    await expect(publish(tag, { ...tools, commit: () => "2".repeat(40) })).rejects.toThrow(/Publish/);
    await expect(publish(tag, { ...tools, build() { release.id++; return "DMG"; } })).rejects.toThrow(/changed/);
    tools.verify = () => { throw Error("Gatekeeper"); };
    await expect(publish(tag, tools)).rejects.toThrow("Gatekeeper");
    expect(uploads).toEqual([]);
  });

  it("binds the release notes and signed bytes to the exact DMG and public key", async () => {
    const { appcast, signFeed } = await import("../mac/scripts/appcast.mjs");
    // RFC 8032 section 7.1, test 2: a published example, so no signing key is created here.
    const example = (hex: string) => Buffer.from(hex, "hex").toString("base64");
    const key = example("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c");
    const data = Buffer.from("72", "hex");
    const signature = example("92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da"
      + "085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00");
    const notes = changelogWith(
      "## Unreleased\n### Action needed\n- **Homebrew users: run `brew upgrade` once.** Keep your settings.\n## 1.2.2\n- Old",
      "1.2.3", "Faster updates.\n\n### New\n- **A & B <C>.** Available.", "2026-10-15",
    );
    const xml = appcast("1.2.3", data, signature, key, notes);
    expect(xml).toContain("https://github.com/ap9000/toolroll/releases/download/v1.2.3/Toolroll-1.2.3-macos.dmg");
    expect(xml).toContain('<description sparkle:format="plain-text">Homebrew users: run brew upgrade once\nA &amp; B &lt;C&gt;</description>');
    expect(xml).not.toContain("Old");
    expect(xml).toContain(`sparkle:edSignature="${signature}" length="1"`);
    expect(() => appcast("1.2.3", Buffer.from("tampered"), signature, key, notes)).toThrow(/signature/);
    const directory = mkdtempSync(join(tmpdir(), "mac-feed-"));
    try {
      const dmg = join(directory, "Toolroll-1.2.3-macos.dmg");
      const feed = join(directory, "appcast.xml");
      writeFileSync(dmg, data);
      let verified = false;
      function run(signer: string, args: string[]) {
        expect(signer).toBe("sign_update");
        if (args[0] === "-p") {
          expect(args).toEqual(["-p", dmg]);
          return signature;
        }
        if (args[0] === "--verify") {
          expect(args).toEqual(["--verify", feed]);
          verified = true;
        } else {
          expect(args).toEqual(["--disable-signing-warning", feed]);
          expect(readFileSync(feed, "utf8")).toBe(xml);
          appendFileSync(feed, "<!-- signed -->");
        }
        return "";
      }
      expect(signFeed({ directory, signer: "sign_update", changelog: notes, key, version: "1.2.3", run })).toBe(xml + "<!-- signed -->");
      expect(verified).toBe(true);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
