import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function refuseTrial(app) {
  if (["MacOS/ToolrollApp", "Info.plist"].some(file => readFileSync(join(app, "Contents", file)).includes("ToolrollUpdateTrial"))) {
    throw Error("This app was built for an update trial");
  }
}

export function verifyUpdateSettings(plist, version, sha, key) {
  if (!/^[a-f0-9]{40}$/.test(sha) || !/^\d+\.\d+\.\d+$/.test(version)
      || !key || Buffer.from(key, "base64").length !== 32 || Buffer.from(key, "base64").toString("base64") !== key
      || plist.SUFeedURL !== "https://github.com/ap9000/toolroll/releases/latest/download/appcast.xml"
      || plist.SUAllowsAutomaticUpdates !== false || plist.SUAllowsKeyRotationBeforeExtraction !== false
      || plist.ToolrollReleaseCommit !== sha || plist.CFBundleVersion !== version || plist.CFBundleShortVersionString !== version
      || plist.SUPublicEDKey !== key || plist.ToolrollRelease !== true || plist.SURequireSignedFeed !== true
      || plist.SUVerifyUpdateBeforeExtraction !== true) {
    throw Error("This image does not contain the expected signed release");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , app, version] = process.argv;
  try {
    refuseTrial(app);
    const requirement = '=anchor apple generic and identifier "com.toolroll.mac" and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists';
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R", requirement, app], { stdio: "ignore" });
    const plist = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", app + "/Contents/Info.plist"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    verifyUpdateSettings(JSON.parse(plist), version, process.env.TOOLROLL_RELEASE_COMMIT, process.env.TOOLROLL_SPARKLE_PUBLIC_KEY);
  } catch {
    console.error("The signed app cannot be verified for updates.");
    process.exitCode = 1;
  }
}
