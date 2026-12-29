/** Signalling 0 reaches every process in the caller's group, and -1 every process of the user: here that is vitest, npm
 * and the shell that reports the result, so CI sees a run that vanished and nobody learns which test did it. A number
 * read from an empty file or an empty answer is 0. Refused loudly instead, so the test that asked fails by name. */
export function refuseWideKills(target: Pick<NodeJS.Process, "kill"> = process): void {
  const kill = target.kill;
  target.kill = function (this: unknown, pid: number, signal?: string | number) {
    const at = Number(pid);
    if (signal !== 0 && (at === 0 || at === -1)) throw new Error(`a test asked to signal ${at === 0 ? "its whole process group" : "every process of this user"} (kill(${JSON.stringify(pid)}, ${JSON.stringify(signal)}))`);
    return kill.call(process, pid, signal);
  } as NodeJS.Process["kill"];
}
refuseWideKills();
