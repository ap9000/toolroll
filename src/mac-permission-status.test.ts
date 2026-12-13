import { createHmac } from "node:crypto";
import { expect, test } from "vitest";
import { permissionAnswer, diskAccessStatus } from "./mac-permission-status.js";

test("only a request proved by this installation runs the disk check, and its result binds the console PID", async () => {
  const key = "a".repeat(64), challenge = "1".repeat(64);
  const mac = (text: string) => createHmac("sha256", key).update(text).digest("hex");
  let probes = 0;
  const request = (proof: string) => permissionAnswer(key, challenge, 123, true, proof, async () => { probes++; return "granted"; });
  for (const proof of [mac("socket:" + challenge), mac("permissions:" + "2".repeat(64)), "bad"]) {
    expect(await request(proof)).toEqual({ error: "refused" });
  }
  expect(probes).toBe(0);
  expect(await request(mac("permissions:" + challenge))).toEqual({
    status: "granted", phone: true, proof: "24ccd784ed4122a29e11946e1033a0f01b224c81d50a1ce01756a62c3922a979",
  });
  expect(probes).toBe(1);
});

test("only a successful open counts, with no probe on other systems", async () => {
  let count = 0;
  const check = async () => { count++; };
  expect(await diskAccessStatus("linux", check)).toBe("unknown");
  expect(count).toBe(0);
  expect(await diskAccessStatus("darwin", check)).toBe("granted");
  expect(count).toBe(1);
  for (const code of ["EPERM", "EACCES", "ENOENT"]) {
    expect(await diskAccessStatus("darwin", async () => { throw Object.assign(Error(), { code }); }))
      .toBe(code === "ENOENT" ? "unknown" : "denied");
  }
});
