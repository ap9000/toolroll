import { expect, test } from "vitest";
import { HUB_ANCHORS } from "../../settings-anchors.js";
import { hubAnchorTarget } from "./settings.js";

test("an old overview anchor leads where the shared table sends it", () => {
  for (const [anchor, page] of Object.entries(HUB_ANCHORS)) expect(hubAnchorTarget(`#${anchor}`)).toBe(page);
  for (const hash of ["", "#", "#models", "#constructor", "#__proto__", "#%E0%A4%A"]) expect(hubAnchorTarget(hash), hash).toBeNull();
});
