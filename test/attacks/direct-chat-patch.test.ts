import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { chatPatch, failedTurnPatches } from "../../src/agent-thread/turn-patch.js";
import { useScratch } from "./harness.js";

const scratch = useScratch("chat-patch");
const fence = "-".repeat(5);
const end = fence + "END OPENSSH PRIVATE KEY" + fence;
const safe = "diff --git a/note b/note\n@@ -1 +1 @@\n-old\n+Round once\n";

test.each([
  ["private JWK", "", '+  "kty": "EC",\n+  "d": "' + "ab_C".repeat(10) + '"'],
  ["private JWK edit outside the type's hunk", "", '-  "d": "' + "xy_1".repeat(10) + '",\n+  "d": "' + "zy_2".repeat(10) + '"'],
  ["OpenSSH tail", "", " " + end],
  ["PEM hunk context", fence + "BEGIN PRIVATE KEY" + fence, ""],
  ["PuTTY hunk context", "PuTTY-User-Key-File-2: ssh-rsa", ""],
  ["PGP opening", "", "+" + fence + "BEGIN PGP PRIVATE KEY BLOCK" + fence],
  ["PGP closing", "", "-" + fence + "END PGP PRIVATE KEY BLOCK" + fence],
  ["PuTTY body", "", "+Private-Lines: 2"],
  ["PuTTY footer", "", " Private-MAC: example"],
  ["marker after the display limit", "", "+" + "a".repeat(40000) + "\n " + end],
  ["marker with display controls", "", "+" + end.replace("KEY", "K\u200bEY")],
])("Direct Chat hides the whole file for a %s", (_, context, line) => {
  const raw = safe + "diff --git a/sensitive b/sensitive\n@@ -1 +1 @@\n-beforeMarker\n+shortTail==\n"
    + `@@ -20 +20 @@ ${context}\n${line}\n+ABCDEFGHIJKLMNOPQRSTUVWXYZ\n+afterMarker\n`;
  const id = "a".repeat(32);
  const path = join(scratch(), id + ".diff.json");
  writeFileSync(path, JSON.stringify({ dirty: true, diffText: raw }));
  // A fresh clone diff and a previously saved turn must both hide earlier and later hunks.
  for (const shown of [chatPatch(raw), failedTurnPatches([id], () => path).get(id)]) {
    expect(shown).toContain("+Round once");
    expect(shown).not.toMatch(/sensitive|beforeMarker|shortTail|ABCDEFGHIJKLMNOPQRSTUVWXYZ|afterMarker|PRIVATE KEY|PuTTY|Private-/);
  }
});
