import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { assertIsolated, isolatedEnvironment } from "../scripts/isolated-env.mjs";
import { renderHomebrewCask } from "../mac/scripts/render-homebrew-cask.mjs";

describe("renderHomebrewCask", () => {
  it("renders a valid Homebrew Cask stanza pointing to the signed GitHub Release DMG", () => {
    const sha = "a".repeat(64);
    const cask = renderHomebrewCask({ version: "v0.9.116", sha256: sha });

    expect(cask).toContain('cask "toolroll" do');
    expect(cask).toContain('version "0.9.116"');
    expect(cask).toContain(`sha256 "${sha}"`);
    expect(cask).toContain('url "https://github.com/ap9000/toolroll/releases/download/v#{version}/Toolroll-#{version}-macos.dmg"');
    expect(cask).toContain('depends_on macos: ">= :sonoma"');
    expect(cask).toContain('depends_on formula: "ap9000/toolroll/toolroll"');
    expect(cask).toContain('app "Toolroll.app"');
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
    const env = { ...world.env, ...vars, GITHUB_OUTPUT: output };
    // Only stand-ins enter the shell; no Apple credentials are inherited or loaded.
    const fixtures = apple.map(name => `export ${name}=${missing.includes(name) ? "''" : "fixture"}`).join("\n");
    assertIsolated(env, { root });
    const result = spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", `${fixtures}\n${step.run}`], { cwd: root, env, encoding: "utf8" });
    return { result, output };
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
      const { result, output } = runStep(secrets, { EVENT_NAME: event, PUBLISH_RELEASE: event === "workflow_dispatch" ? "true" : "", RELEASE_TAG: "v0.9.116", ALLOW_UNSIGNED: "false" }, missing);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(output, "utf8")).toBe(`skip=${missing.length > 0}\n`);
      if (missing.length > 0) expect(result.stdout).toContain("::notice::Apple signing/notarization secrets are not configured yet; skipping macOS DMG build and release upload for v0.9.116.");
      else expect(result.stdout).not.toContain("::notice::");
    },
  );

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
