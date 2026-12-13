import type { Store } from "../store.js";
import { transition } from "./lifecycle.js";
import { connections } from "./native.js";

// The HTTP caller proves a current full session in this same transaction.
// The local decision is final even when the app cannot acknowledge it.
export function stopView(store: Store, launchId: string, person: string, prove: () => boolean) {
  const allowed = store.transact(() => {
    const row = store.handle.prepare("SELECT repo,peer_id FROM computer_use_launch WHERE launch_id=? AND person=? AND state='active'")
      .get(launchId, person);
    const account = store.accountOf(person);
    if (!row || account?.role !== "approver" || account.revokedAt !== null ||
        !store.accountCanAccess(person, String(row["repo"])) || !prove()) return false;
    transition(store, launchId, "stopped", new Date());
    return String(row["peer_id"]);
  });
  if (!allowed) return null;
  const connection = connections.get(store);
  const app = connection?.current()?.peerId === allowed && connection.app;
  const unconfirmed = "Stop requested; the Mac has not confirmed";
  if (!app) return Promise.resolve(unconfirmed);
  return new Promise<string>(resolve => {
    const timer = setTimeout(() => { cancel(); resolve(unconfirmed); }, 3000);
    const cancel = app.ask({ type: "stop", launchId }, reply => {
      clearTimeout(timer);
      resolve(reply.type === "stopped" ? "Computer control stopped" : unconfirmed);
    });
  });
}
