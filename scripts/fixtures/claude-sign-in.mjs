/**
 * Loaded before Toolroll in a scripted journey (`node --import`): the sign-in its stand-in `claude` has. On a Mac,
 * Toolroll reads Claude's sign-in from the Keychain for an agent that can't, such as a planner. A throwaway world has
 * none there, and must never see the person's. Toolroll takes this one only from its own process, and only where it
 * keeps out of the Keychain already (src/invoke.ts): no setting or environment variable can give it to a real install.
 */
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

// Not a real token: nothing but the stand-in `claude` ever gets it.
globalThis[Symbol.for("toolroll.test.claude-sign-in")] = JSON.stringify({ claudeAiOauth: { accessToken: "journey-stand-in", expiresAt: 4_102_444_800_000 } });

// `toolroll up` runs its console and worker as two more programs, which need it too.
const spawn = childProcess.spawn;
childProcess.spawn = (file, args, ...rest) => spawn(file,
  file === process.execPath && Array.isArray(args) && String(args[0]).endsWith("/up-role-child.js") ? ["--import", import.meta.url, ...args] : args, ...rest);
syncBuiltinESMExports();
