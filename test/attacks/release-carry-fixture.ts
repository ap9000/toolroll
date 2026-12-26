import { afterAll } from "vitest";
import { keepFixture, releaseFixture } from "../release-fixture.js";

// The approved release is identical before each attack. Always restore it at
// its recorded path and never reuse a copy a previous attack has touched.
let initial: ReturnType<typeof keepFixture> | undefined;
afterAll(() => initial?.dispose());
export function approvedRelease(options?: Parameters<typeof releaseFixture>[0]) {
  if (options !== undefined) return releaseFixture(options);
  initial ??= keepFixture(releaseFixture());
  return initial.use();
}
