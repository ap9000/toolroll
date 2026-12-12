import { createHmac, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";

// In-memory, for the lifetime of this console only. A LAN connection is evidence of reachability,
// never authority to connect, or a reason to change the listener or any network rule.
let lastLocalPhoneDatabase: string | null = null;

export function recordPhoneConnection(database: string | null, localNetwork: boolean): void {
  lastLocalPhoneDatabase = localNetwork ? database : null;
}

export function lastPhoneReachedLocally(database: string): boolean {
  return lastLocalPhoneDatabase === database;
}

type DiskStatus = "granted" | "denied" | "unknown";

// Only the service can check its own access when launchd started Node separately from the Mac app.
// Test whether the system database opens, without reading records or entering any personal folder.
async function checkOpen(): Promise<void> {
  const handle = await open("/Library/Application Support/com.apple.TCC/TCC.db", constants.O_RDONLY | constants.O_NOFOLLOW);
  await handle.close();
}

export async function diskAccessStatus(platform = process.platform, check = checkOpen): Promise<DiskStatus> {
  if (platform !== "darwin") return "unknown";
  try {
    await check();
    return "granted";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === "EPERM" || code === "EACCES" ? "denied" : "unknown";
  }
}

export async function permissionAnswer(secret: string, challenge: string, pid: number, phone: boolean, proof: unknown,
  probe: () => Promise<DiskStatus> = diskAccessStatus): Promise<{ status: DiskStatus; phone: boolean; proof: string } | { error: "refused" }> {
  const mac = (text: string) => createHmac("sha256", secret).update(text).digest();
  if (typeof proof !== "string" || !/^[a-f0-9]{64}$/.test(proof)
    || !timingSafeEqual(Buffer.from(proof, "hex"), mac("permissions:" + challenge))) return { error: "refused" };
  const status = await probe();
  return { status, phone, proof: mac(`permissions-result:${challenge}:${pid}:${status}:${Number(phone)}`).toString("hex") };
}
