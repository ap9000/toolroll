/** A deterministic private-remote transport for review policy tests; no network or checkout refs are consulted. */
import { vi } from "vitest";
import { RemoteMains } from "../src/remote-main.js";

export function stubReviewRemote(patch: () => string, commands: string[][] = []) {
  return vi.spyOn(RemoteMains.prototype, "read").mockImplementation(async () => ({ ok: true, remote: {
    url: "https://example.com/repo", gitDir: "/unused", main: "b".repeat(40), bring: async () => true,
    git: async args => {
      commands.push([...args]);
      return { code: 0, stdout: args.includes("merge-base") ? "b".repeat(40) : patch(), stderr: "", timedOut: false, notFound: false };
    },
  } }));
}
