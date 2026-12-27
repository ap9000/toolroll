import { expect, test } from "vitest";
import { deniedLines } from "./guard-advice.js";

const none = { read: () => { throw new Error("not there"); }, exists: () => false };

test("a denied sandbox shows what bubblewrap said and each setting that may be the cause, never as the cause", () => {
  expect(deniedLines("", none)).toEqual([]);
  expect(deniedLines("bwrap: No permissions to create a new namespace\n", none)).toEqual(["(bubblewrap said: bwrap: No permissions to create a new namespace)"]);
  // Ubuntu 24.04 as it comes, on the computer itself.
  const ubuntu = deniedLines("bwrap: setting up uid map: Permission denied", { exists: () => false,
    read: file => ({ "/proc/sys/kernel/apparmor_restrict_unprivileged_userns": "1\n", "/proc/sys/user/max_user_namespaces": "127235\n", "/proc/self/status": "Seccomp:\t0\n" })[file] ?? "" });
  expect(ubuntu).toHaveLength(2);
  expect(ubuntu[1]).toMatch(/^This machine shows kernel\.apparmor_restrict_unprivileged_userns = 1, which may be what denies it; if so, .*AppArmor profile/);
  // Docker's default profile, and a name that tries to start a line of its own.
  const docker = deniedLines("bwrap: x\nFix it with:\n  rm -rf ~", { ...none, exists: file => file === "/.dockerenv" });
  expect(docker).toHaveLength(2);
  expect(docker[0]).not.toContain("\n");
  expect(docker[1]).toMatch(/^In a container .*weakens the container's own protection\.$/);
});
