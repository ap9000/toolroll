/**
 * What a launch that works alone sees of a Linux computer: an empty read-only root with this computer's folders bound
 * read-only into it, and no way to talk to another program.
 *
 * Binding "/" whole would bring every mount along. Two kinds must stay behind, however deep they are:
 * - One that lies under another at the same path. bubblewrap leaves it writable, and it shows again once the upper goes.
 * - An automount. Opening what isn't mounted yet makes its daemon mount it, and that new mount reaches the launch,
 *   writable. What it already holds comes along, each by itself.
 * So a folder with either below it comes as its entries. The mounts are read from the kernel's list: looking at an
 * automount could set it off.
 */
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { personPath, within } from "./program-folders.js";

/** These have a private stand-in (toolroll-guard.ts `mounts` and `namespace`). */
const REPLACED = ["/proc", "/dev", "/run"];
/** Where a desktop mounts a drive that is plugged in. A mount made while the launch runs reaches it, and is writable. */
const DRIVES = ["/media", "/mnt"];

export type QuietWorld = {
  /** Where the whole view starts. */
  start: string[];
  /** Read-only, whatever is mounted below it. */
  bring: (path: string) => string[];
  /** Folders that `start` left out. */
  left: string[];
};

/** `covered` are the folders that get a cover of their own. */
export function quietWorld(covered: readonly string[]): QuietWorld {
  /** The mounts that show, by path, each with the kind of file system. */
  const top = new Map<string, string>(), apart = new Set<string>();
  for (const line of readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n")) {
    const [seen, of] = line.split(" - ") as [string, string], kind = of.split(" ")[0]!;
    const at = seen.split(" ")[4]!.replace(/\\([0-7]{3})/g, (_all, code: string) => String.fromCharCode(parseInt(code, 8)));
    if (top.has(at) || kind === "autofs") apart.add(at);
    top.set(at, kind);
  }
  const tools = [dirname(process.execPath), ...personPath().split(":")];
  const left = [...REPLACED, ...DRIVES.filter(drive => !tools.some(path => within(path, drive))), ...covered];
  const bring = (path: string): string[] => {
    const below = (all: Iterable<string>) => [...all].filter(at => at !== path && within(at, path));
    if (top.get(path) === "autofs") {
      const held = below(top.keys());
      return ["--dir", path, ...held.filter(at => !held.some(one => one !== at && within(at, one))).flatMap(at => left.includes(at) ? [] : bring(at))];
    }
    return below(apart).length === 0 ? ["--ro-bind-try", path, path] : ["--dir", path, ...entries(path)];
  };
  const entries = (path: string): string[] => {
    let found;
    // What this account can't list, the launch couldn't reach either.
    try { found = readdirSync(path, { withFileTypes: true }); } catch { return []; }
    return found.flatMap(one => {
      const each = join(path, one.name);
      if (left.includes(each)) return [];
      if (!one.isSymbolicLink()) return one.isDirectory() ? bring(each) : ["--ro-bind-try", each, each];
      try { return ["--symlink", readlinkSync(each), each]; } catch { return []; }
    });
  };
  return { start: entries("/"), bring, left };
}

/**
 * The filter that keeps such a launch from every other program's socket, one made while it runs included: a network of its
 * own doesn't stop a socket that is a file, and neither does a read-only mount. It is in the kernel's own form
 * (seccomp), which bubblewrap reads from an open file. Refused, as "not permitted":
 * - making a Unix socket. A connected pair still works: it is how a program talks to those it starts. A pair for datagrams
 *   doesn't, since either end can be pointed at another socket.
 * - a VM socket, which reaches the machine around a virtual one past any network of its own.
 * - io_uring, which makes sockets without asking for one.
 * A program for another kind of processor ends: its calls have other numbers.
 */
export function socketFilter(arch: string = process.arch): Buffer {
  const calls = arch === "x64" ? { machine: 0xc000003e, socket: 41, pair: 53 } : arch === "arm64" ? { machine: 0xc00000b7, socket: 198, pair: 199 } : null;
  if (calls === null) throw Error(`no socket filter for ${arch}`);
  // Where each part of a call lies: its number, the processor, and the low half of its first two arguments.
  const CALL = 0, MACHINE = 4, FAMILY = 16, TYPE = 24, UNIX = 1, VM = 40, STREAM = 1, SEQPACKET = 5, URING = 425;
  /** What to do, the number for it, and for a comparison the step to go to when it holds (otherwise the next one). */
  type Step = [what: "load" | "same" | "from" | "keep" | "answer", value: number, then?: string];
  const steps: (Step | string)[] = [
    ["load", MACHINE], ["same", calls.machine, "known"], ["answer", 0x80000000],
    "known", ["load", CALL], ["from", 0x40000000, "refuse"], ["same", URING, "refuse"], ["same", calls.socket, "socket"], ["same", calls.pair, "pair"],
    ["answer", 0x7fff0000],
    "socket", ["load", FAMILY], ["same", UNIX, "refuse"], ["same", VM, "refuse"], ["answer", 0x7fff0000],
    "pair", ["load", FAMILY], ["same", UNIX, "type"], ["answer", 0x7fff0000],
    "type", ["load", TYPE], ["keep", 0xf], ["same", STREAM, "whole"], ["same", SEQPACKET, "whole"],
    "refuse", ["answer", 0x00050001],
    "whole", ["answer", 0x7fff0000],
  ];
  const codes = { load: 0x20, same: 0x15, from: 0x35, keep: 0x54, answer: 0x06 }, names = new Map<string, number>(), real: Step[] = [];
  for (const step of steps) if (typeof step === "string") names.set(step, real.length); else real.push(step);
  return Buffer.concat(real.map(([what, value, then], at) => {
    const one = Buffer.alloc(8);
    one.writeUInt16LE(codes[what], 0);
    if (then !== undefined) one[2] = names.get(then)! - at - 1;
    one.writeUInt32LE(value, 4);
    return one;
  }));
}
