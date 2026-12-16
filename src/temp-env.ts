import { join } from "node:path";

/** A launch's own temp folder under every name a program looks for it by. zsh keeps here-documents under TMPPREFIX
 * (/tmp/zsh unless set) whatever TMPDIR says, and a fenced run may not write to /tmp. */
export function tempEnv(dir: string): Record<string, string> {
  return { TMPDIR: dir, TMP: dir, TEMP: dir, TMPPREFIX: join(dir, "zsh") };
}
