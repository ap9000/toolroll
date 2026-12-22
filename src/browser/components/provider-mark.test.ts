import { readFileSync, readdirSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ProviderMark } from "./provider-mark.js";

const assets = "ios/ToolrollCompanion/Assets.xcassets";
const agents = readdirSync(assets).flatMap(name => /^Agent-(.+)\.imageset$/.exec(name)?.slice(1) ?? []);

function artwork(svg: string) {
  return {
    viewBox: /viewBox="([^"]+)"/.exec(svg)?.[1],
    paths: Array.from(svg.matchAll(/<path\b[^>]*>/g), ([path]) => ({
      d: /\bd="([^"]+)"/.exec(path)?.[1],
      fillRule: /fill-rule="([^"]+)"/.exec(path)?.[1],
    })),
  };
}

test.each([...agents, "openai"])("%s uses the iOS agent artwork", provider => {
  const name = provider === "openai" ? "codex" : provider;
  const asset = readFileSync(`${assets}/Agent-${name}.imageset/${name}.svg`, "utf8");
  expect(artwork(renderToStaticMarkup(createElement(ProviderMark, { provider })))).toEqual(artwork(asset));
});
