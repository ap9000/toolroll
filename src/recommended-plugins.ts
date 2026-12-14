/**
 * Plug-ins Toolroll suggests with a one-click install. Each installs from its public GitHub folder pinned to an exact
 * commit (a 40-hex tree ref), so the bytes are the ones reviewed here; a newer upstream needs a new entry.
 * Pure data, safe for the browser bundle.
 */
export type RecommendedPlugin = {
  /** The name people type: `toolroll plugin install pstack`. */
  name: string;
  /** One plain line saying what it is and who made it. */
  line: string;
  license: string;
  /** Where to read it. */
  sourceUrl: string;
  /** What is installed: the upstream folder at a pinned commit. */
  installUrl: string;
  /** The installed bundle's id (parseGithubBundleUrl(installUrl).id), to show it as installed. */
  bundleId: string;
};

export const RECOMMENDED_PLUGINS: readonly RecommendedPlugin[] = Object.freeze([
  {
    name: "pstack",
    line: "Engineering workflows: plan, build, review and verify with parallel agents. By Lauren Tan.",
    license: "MIT",
    sourceUrl: "https://github.com/cursor/plugins/tree/main/pstack",
    installUrl: "https://github.com/cursor/plugins/tree/0a7e681e52d45436846fd182ca728e7d5b5f7435/pstack",
    bundleId: "cursor/plugins/pstack",
  },
]);

export function recommendedPlugin(name: string): RecommendedPlugin | undefined {
  return RECOMMENDED_PLUGINS.find(plugin => plugin.name === name);
}
