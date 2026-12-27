/** The socket filter, worked through as the kernel does, for both processors: a test computer runs only its own. */
import { expect, test } from "vitest";
import { socketFilter } from "./quiet-world.js";

/** What the filter answers to one call: the kernel's rules for the few instructions it uses. */
function answer(filter: Buffer, call: { nr: number; machine: number; args?: number[] }): string {
  const data = Buffer.alloc(64);
  data.writeUInt32LE(call.nr, 0); data.writeUInt32LE(call.machine, 4);
  // The upper half of an argument is the caller's to choose, and the kernel ignores it.
  (call.args ?? []).forEach((value, at) => { data.writeUInt32LE(value, 16 + at * 8); data.writeUInt32LE(0xdead, 20 + at * 8); });
  let kept = 0;
  for (let at = 0; at < filter.length / 8; at += 1) {
    const code = filter.readUInt16LE(at * 8), yes = filter[at * 8 + 2]!, no = filter[at * 8 + 3]!, value = filter.readUInt32LE(at * 8 + 4);
    if (code === 0x20) kept = data.readUInt32LE(value);
    else if (code === 0x54) kept = (kept & value) >>> 0;
    else if (code === 0x15) at += kept === value ? yes : no;
    else if (code === 0x35) at += kept >= value ? yes : no;
    else if (code === 0x06) return { 0x7fff0000: "allowed", 0x00050001: "refused", 0x80000000: "ended" }[value]!;
    else throw Error(`instruction ${code}`);
  }
  throw Error("no answer");
}

test.each([["x64", 0xc000003e, 41, 53], ["arm64", 0xc00000b7, 198, 199]])("on %s: no Unix or VM socket, no datagram pair, no io_uring; everything else goes ahead", (arch, machine, socket, pair) => {
  const filter = socketFilter(arch), say = (nr: number, ...args: number[]) => answer(filter, { nr, machine, args });
  const CLOSE_ON_EXEC = 0o2000000;
  expect([say(socket, 1, 1), say(socket, 1, 2), say(socket, 40, 1), say(425), say(pair, 1, 2), say(pair, 1, 3), say(pair, 1, 2 | CLOSE_ON_EXEC)]).toEqual(Array(7).fill("refused"));
  // The other names x64 has for its calls.
  expect(say(0x40000000 + socket, 1, 1)).toBe("refused");
  expect([say(socket, 2, 1), say(socket, 10, 2), say(socket, 16, 3), say(pair, 1, 1), say(pair, 1, 5), say(pair, 1, 1 | CLOSE_ON_EXEC), say(0), say(63), say(221), say(426)]).toEqual(Array(10).fill("allowed"));
  expect(answer(filter, { nr: socket, machine: 0x40000003, args: [1, 1] })).toBe("ended");
});

test("a processor it doesn't know gets no filter, so nothing starts there", () => {
  expect(() => socketFilter("riscv64")).toThrow("no socket filter");
});
