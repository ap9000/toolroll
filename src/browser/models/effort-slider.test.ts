import { expect, test } from "vitest";
import { levelAtPosition, positionForLevel } from "./effort-slider.js";

test.each([1, 2, 3, 4, 5, 6])("all %i effort levels round-trip through the track", count => {
  for (let level = 0; level < count; level++) {
    expect(levelAtPosition(positionForLevel(level, count), count)).toBe(level);
  }
  expect(positionForLevel(0, count)).toBe(0);
  expect(positionForLevel(count - 1, count)).toBe(count === 1 ? 0 : 1);
});

test.each([[-0.2, 0], [0.09, 0], [0.1, 1], [0.49, 2], [0.51, 3], [0.91, 5], [1.2, 5]])(
  "a six-stop drag ending at %f snaps to level %i", (position, expected) => {
    expect(levelAtPosition(position, 6)).toBe(expected);
  });
