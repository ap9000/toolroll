import { existsSync } from "node:fs";

/** macOS's own lsof, by absolute path: a PATH without /usr/sbin, or an lsof earlier on PATH, can't change the answer. */
export const LSOF = process.platform === "darwin" && existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "lsof";
