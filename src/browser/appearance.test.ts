import { expect, test, vi } from "vitest";
import { defaults } from "../appearance.js";
import { saveAppearance } from "./appearance.js";

test("the browser reads the save acknowledgement before reporting success", async () => {
  const look = { ...defaults, scheme: "dark" } as const;
  const saved = Response.json({ ...look, saved: true });
  const post = vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ saved: false }))
    .mockResolvedValueOnce(saved);
  try {
    await expect(saveAppearance("csrf", look)).rejects.toThrow();
    await saveAppearance("csrf", look);
    expect(saved.bodyUsed).toBe(true);
  } finally { post.mockRestore(); }
});
