/**
 * Git objects for fixtures, written straight into a repository as one pack and its index, without the bytes ever
 * touching disk as a file or going through `hash-object` (src/bounded-spawn.slow.test.ts: a 2 GB zero blob and a
 * 256 MB base with a small delta). Pack format v2, index v2 (gitformat-pack). `git verify-pack -v` reads what this
 * writes.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, copyFileSync, mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createDeflate, crc32, deflateSync } from "node:zlib";

/** One pack entry: its object id and its bytes in the pack (type/size header, then the deflated body). */
export type PackEntry = { oid: Buffer; bytes: Buffer };

const BLOB = 3, REF_DELTA = 7;

function entryHeader(type: number, size: number): Buffer {
  const bytes: number[] = [];
  let byte = (type << 4) | (size & 0x0f);
  let rest = Math.floor(size / 16);
  while (rest > 0) { bytes.push(byte | 0x80); byte = rest & 0x7f; rest = Math.floor(rest / 128); }
  bytes.push(byte);
  return Buffer.from(bytes);
}

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  do { let byte = rest & 0x7f; rest = Math.floor(rest / 128); if (rest > 0) byte |= 0x80; bytes.push(byte); } while (rest > 0);
  return Buffer.from(bytes);
}

/** A blob of `size` bytes made of `chunk` repeated (the last copy cut short), deflated at `level` as it streams. */
export async function repeatedBlob(chunk: Buffer, size: number, level: number): Promise<PackEntry> {
  const hash = createHash("sha1").update(`blob ${size}\0`);
  const deflate = createDeflate({ level });
  const out: Buffer[] = [];
  deflate.on("data", (piece: Buffer) => out.push(piece));
  const ended = new Promise<void>((resolve, reject) => { deflate.on("end", resolve); deflate.on("error", reject); });
  for (let left = size; left > 0; left -= chunk.length) {
    const piece = left >= chunk.length ? chunk : chunk.subarray(0, left);
    hash.update(piece);
    if (!deflate.write(piece)) await new Promise(resolve => deflate.once("drain", resolve));
  }
  deflate.end();
  await ended;
  return { oid: hash.digest(), bytes: Buffer.concat([entryHeader(BLOB, size), ...out]) };
}

/** A blob of exactly these bytes, deflated at `level` (0: stored). */
export function blob(content: Buffer, level: number): PackEntry {
  const oid = createHash("sha1").update(`blob ${content.length}\0`).update(content).digest();
  return { oid, bytes: Buffer.concat([entryHeader(BLOB, content.length), deflateSync(content, { level })]) };
}

/** `base` followed by `tail`, stored as a delta against `base`: copy all of it, then insert `tail` (at most 127 bytes). */
export function appendDelta(base: { entry: PackEntry; content: Buffer }, tail: Buffer): PackEntry {
  if (tail.length < 1 || tail.length > 127) throw new Error("appendDelta: the tail is 1 to 127 bytes");
  const size = base.content.length;
  const ops: Buffer[] = [varint(size), varint(size + tail.length)];
  const step = 0x800000;
  for (let offset = 0; offset < size; offset += step) {
    const length = Math.min(step, size - offset);
    const op = Buffer.alloc(8);
    op[0] = 0xff; // copy, with all four offset bytes and all three size bytes present
    op.writeUInt32LE(offset, 1);
    op.writeUIntLE(length, 5, 3);
    ops.push(op);
  }
  ops.push(Buffer.from([tail.length]), tail);
  const delta = Buffer.concat(ops);
  const oid = createHash("sha1").update(`blob ${size + tail.length}\0`).update(base.content).update(tail).digest();
  return { oid, bytes: Buffer.concat([entryHeader(REF_DELTA, delta.length), base.entry.oid, deflateSync(delta)]) };
}

/** Write these entries, bases first, as one pack and its index into each repository's object folder (`objects`). */
export function writePack(objectFolders: readonly string[], entries: readonly PackEntry[]): void {
  const head = Buffer.alloc(12);
  head.write("PACK", 0, "latin1");
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(entries.length, 8);
  const offsets: number[] = [];
  let at = head.length;
  for (const entry of entries) { offsets.push(at); at += entry.bytes.length; }
  const packHash = createHash("sha1").update(head);
  for (const entry of entries) packHash.update(entry.bytes);
  const packSum = packHash.digest();

  const order = entries.map((entry, index) => ({ entry, offset: offsets[index]! })).sort((a, b) => Buffer.compare(a.entry.oid, b.entry.oid));
  const fanout = Buffer.alloc(256 * 4);
  for (let byte = 0; byte < 256; byte++) fanout.writeUInt32BE(order.filter(one => one.entry.oid[0]! <= byte).length, byte * 4);
  const crcs = Buffer.alloc(order.length * 4), offs = Buffer.alloc(order.length * 4);
  order.forEach((one, index) => {
    if (one.offset >= 0x80000000) throw new Error("writePack: a large-offset index isn't written here");
    crcs.writeUInt32BE(crc32(one.entry.bytes), index * 4);
    offs.writeUInt32BE(one.offset, index * 4);
  });
  const idxBody = Buffer.concat([Buffer.from([0xff, 0x74, 0x4f, 0x63, 0, 0, 0, 2]), fanout, ...order.map(one => one.entry.oid), crcs, offs, packSum]);
  const idx = Buffer.concat([idxBody, createHash("sha1").update(idxBody).digest()]);

  const name = `pack-${packSum.toString("hex")}`;
  let written: string | null = null;
  for (const objects of objectFolders) {
    const folder = join(objects, "pack");
    mkdirSync(folder, { recursive: true });
    const pack = join(folder, `${name}.pack`);
    if (written === null) {
      const fd = openSync(pack, "w");
      try { for (const part of [head, ...entries.map(entry => entry.bytes), packSum]) writeSync(fd, part); } finally { closeSync(fd); }
      written = pack;
    } else copyFileSync(written, pack, constants.COPYFILE_FICLONE);
    writeFileSync(join(folder, `${name}.idx`), idx);
  }
}
