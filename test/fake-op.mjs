import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { open } from "node:fs/promises";
import { join } from "node:path";

export const VAULT = "v".repeat(26);
/** An item's id in the stand-in: `payments` is "paymentspppppppppppppppppp". */
export const idOf = name => name.padEnd(26, name[0]);

/**
 * A stand-in for 1Password's `op` in `dir`, never the real one. It answers only the exact commands Toolroll sends, keeps
 * what it was called with, and `mode` picks how it fails: one mode for each call to come, the last for all after it.
 * A "slow" call waits until `approve()`.
 */
export function fakeOp(dir, { items, fields, value }) {
  const at = name => join(dir, name);
  const mode = (...ones) => writeFileSync(at("mode"), ones.join("\n") + "\n");
  const give = one => writeFileSync(at("value"), one);
  execFileSync("mkfifo", [at("approval"), at("never")]);
  const stocks = items => writeFileSync(at("items"), JSON.stringify(items.map(one => ({ category: "API_CREDENTIAL", vault: { id: VAULT, name: "Shop" }, ...one }))));
  stocks(items);
  const holds = fields => writeFileSync(at("item"), JSON.stringify({ fields }));
  holds(fields);
  give(value);
  mode("ready");
  writeFileSync(at("op"), `#!/bin/sh
here="$(dirname "$0")"
printf '%s\\n' "$*" >> "$here/calls"
/usr/bin/env > "$here/env"
[ "$1" = "--cache=false" ] || exit 9
shift
mode="$(head -n 1 "$here/mode")"
if [ "$(wc -l < "$here/mode")" -gt 1 ]; then tail -n +2 "$here/mode" > "$here/next" && mv "$here/next" "$here/mode"; fi
case "$mode" in
  hang) echo $$ > "$here/pid"; exec cat "$here/never" ;;
  slow) cat "$here/approval" > /dev/null ;;
  huge) exec head -c 5000000 /dev/zero ;;
  locked) echo '[ERROR] authorization prompt dismissed, please try again (Payments provider)' >&2; exit 1 ;;
  signed-out) echo '[ERROR] account is not signed in' >&2; exit 1 ;;
  gone) echo '[ERROR] "Payments provider" isn'"'"'t an item in the "Shop" vault' >&2; exit 1 ;;
  denied) echo '[ERROR] (403) Forbidden: Payments provider' >&2; exit 1 ;;
  bad-token) echo '[ERROR] (401) Unauthorized: Payments provider' >&2; exit 1 ;;
  broken) echo 'not json'; exit 0 ;;
esac
case "$*" in
  "vault list --format json") echo '[{"id":"${VAULT}","name":"Shop"}]' ;;
  "item list --format json" | "item list --vault ${VAULT} --format json") cat "$here/items" ;;
  "item get "*" --vault ${VAULT} --format json") cat "$here/item" ;;
  "read --no-newline op://${VAULT}/"*) cat "$here/value" ;;
  *) echo "unexpected: $*" >&2; exit 8 ;;
esac
`);
  chmodSync(at("op"), 0o755);
  return {
    mode, give, holds, stocks,
    calls: () => existsSync(at("calls")) ? readFileSync(at("calls"), "utf8").trim().split("\n") : [],
    env: () => readFileSync(at("env"), "utf8"),
    pid: () => Number(readFileSync(at("pid"), "utf8")),
    // Opening waits for the prompt. Its reader cannot finish until the change is made and the writer closes.
    approve: async (whileOpen = () => {}) => {
      const writer = await open(at("approval"), "w");
      try { whileOpen(); } finally { await writer.close(); }
    },
  };
}
