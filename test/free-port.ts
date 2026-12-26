import { randomInt } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Ports a test listens on, chosen at run time from numbers the system never gives out by itself: each is tried at random,
 * bound on 127.0.0.1, and released just before it is handed out, so no two test files share a fixed or pid-derived
 * number. No number is handed out twice in one test run. Where the computer has an IPv6 loopback the number must also be
 * free on ::1.
 *
 * Never port 0 here. The system would choose from the range it also uses for every outgoing connection and every other
 * port 0 (Linux 32768-60999, macOS 49152-65535), so another test's request could take the number between the release
 * here and the test's own bind: EADDRINUSE on CI, 2026-12-23. Where a test only needs something to hold a port, it binds
 * port 0 itself and keeps it (listenedPort); freePorts is for a number the test must pass to `up` or `serve` first.
 */
const TEST_PORTS = { first: 20_000, last: 32_767 } as const;
export const testPort = (): number => randomInt(TEST_PORTS.first, TEST_PORTS.last + 1);
// test/temp-root.ts gives all forks one directory and removes it at teardown. A claim outlives its file and worker.
const root = tmpdir();
function claim(port: number): boolean {
  try {
    writeFileSync(join(root, `.toolroll-port-${port}`), "", { flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

const listen = (server: Server, port: number, host: string): Promise<number | NodeJS.ErrnoException> =>
  new Promise(resolve => {
    server.once("error", (error: NodeJS.ErrnoException) => resolve(error));
    server.listen({ port, host, exclusive: true }, () => resolve((server.address() as { port: number }).port));
  });
const close = (server: Server): Promise<void> => new Promise(resolve => { if (server.listening) server.close(() => resolve()); else resolve(); });

/** A tuple of `N` numbers, so `const [a, b] = await freePorts(2)` types both as numbers. */
type Ports<N extends number, R extends number[] = []> = R["length"] extends N ? R : Ports<N, [...R, number]>;

/** `count` distinct free ports, held together while they are chosen so none repeats. */
export async function freePorts<N extends number>(count: N): Promise<Ports<N>> {
  const held: Server[] = [];
  const ports: number[] = [];
  try {
    for (let tries = 0; ports.length < count; tries++) {
      if (tries > count + 200) throw new Error(`no ${count} free loopback ports could be found`);
      // Claimed before it is tried, so a number another worker was given is never held here, even for a moment.
      const port = testPort();
      if (!claim(port)) continue;
      const v4 = createServer(), v6 = createServer();
      held.push(v4, v6);
      const got = await listen(v4, port, "127.0.0.1");
      if (typeof got !== "number") {
        // In use, or in a block Windows keeps for itself (EACCES): choose another.
        if (got.code === "EADDRINUSE" || got.code === "EACCES") continue;
        throw got;
      }
      const also = await listen(v6, port, "::1");
      // No IPv6 loopback here (some containers): only the IPv4 one matters. Taken on ::1: choose another.
      if (typeof also !== "number" && also.code !== "EADDRNOTAVAIL" && also.code !== "EAFNOSUPPORT") continue;
      ports.push(port);
    }
  } finally {
    await Promise.all(held.map(close));
  }
  return ports as Ports<N>;
}

/** One free port (see freePorts). */
export async function freePort(): Promise<number> {
  return (await freePorts(1))[0]!;
}

/** Listen `server` on 127.0.0.1 port 0 and return the port the system gave it: no window for anyone else to take it. */
export function listenedPort(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
}
