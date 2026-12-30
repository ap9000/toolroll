import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";

// A large diff must not fill a pipe or hide the outcome of the other checks.
export async function runLogged(log, command, args, cwd = process.cwd(), env = process.env) {
  const fd = openSync(log, "w");
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(command, args, { cwd, env, stdio: ["ignore", fd, fd] });
      child.once("error", reject);
      child.once("close", (code, signal) => resolve(code === 0 ? "" : signal ?? `exit ${code}`));
    });
  } finally { closeSync(fd); }
}
