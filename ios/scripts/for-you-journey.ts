import { fileTaskProposal } from "../../src/proposal.js";
import { approve, propose } from "../../src/scope.js";
import type { Store } from "../../src/store.js";

/** Two plans nobody approved yet, with approved work behind each: what "Up first" leads with, and what leads next. */
export function linkShopTasks(store: Store, person: string, password: string, repo: string): void {
  const now = new Date();
  const add = (id: string, title: string, after: string | null): void => {
    const filed = fileTaskProposal(store, { id, title, repo, filedVia: "cli", planning: "skip" }, now);
    if (!filed.ok) throw Error(filed.reason);
    propose(store, { taskId: id, goal: `${title} works in the shop.`, touches: ["src/"], acceptance: [{ id: "c1", statement: `${title} is covered by a test`, how: null, evidence: ["manual-review"] }], now });
    if (after === null) return;
    const linked = store.addEdge(id, after, {});
    const approved = approve(store, id, person, now, store.getScope(id)!.digest, password);
    if (!linked.ok || !approved.ok) throw Error(`${id} isn't waiting for ${after}`);
  };
  add("listing-page", "Listing page and booking", null);
  add("service-listings", "Service listings", "listing-page");
  add("booking-reminders", "Booking reminders", "listing-page");
  add("card-payments", "Card payments", null);
  add("shop-refunds", "Shop refunds", "card-payments");
}
