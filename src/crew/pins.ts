import { z } from "zod";
import { leadNameOf } from "../lead-identity.js";
import type { Store } from "../store.js";
import type { VerifiedApprover } from "../principal.js";
import { crewPage } from "./conversation.js";

const id = z.string().min(1).max(128);
const order = z.array(id).max(20).refine(ids => new Set(ids).size === ids.length);
const key = z.string().trim().min(1).max(128);
export const pinRequests = {
  pins: z.strictObject({}),
  pin: z.strictObject({ leadId:id, pinned:z.boolean(), requestId:key }),
  "reorder-pins": z.strictObject({ expected:order, leadIds:order, requestId:key }),
  "crew": crewPage.extend({ leadId:id }),
};
export type PinRequest = keyof typeof pinRequests;
export type Pin = { leadId:string; name:string; thread?:number };
export function personalPin(store:Store, who:VerifiedApprover, leadId:string) {
  if (!/^lead:[1-9]\d*$/.test(leadId)) return null;
  const id = Number(leadId.slice(5));
  const thread = Number.isSafeInteger(id) && store.getLeadThread(id);
  if (!thread || thread.closedAt || thread.approver !== who.name || !who.acceptsHistory(thread.ceilingDigest)
    || store.liveLeadThreadFor(who.name, thread.scope)?.id !== id) return null;
  const scope = thread.scope;
  if (scope.kind !== "lead") {
    const repo = scope.kind === "project" ? scope.key : store.lookupRef(scope.key)?.repo;
    if (!repo || !who.repos.includes(repo) || !store.accountCanAccess(who.name, repo)) return null;
  }
  return { leadId, name:leadNameOf(store,who.name), thread:id };
}

/** `open` is what this request may see. `own` is what the person can open however they sign in, so a limited token
 * never treats a pin outside its projects as gone. */
export function orderedPins(store:Store, account:string, open:(id:string)=>Pin|null, own=open) {
  const db=store.handle;
  const rows=db.prepare("SELECT lead,thread FROM crew_pin WHERE account=? ORDER BY position LIMIT 20").all(account);
  const ids=rows.map(r=>String(r.lead ?? `lead:${r.thread}`));
  const pins=ids.map(open).filter((p):p is Pin=>!!p);
  return { pins, change(args:z.infer<typeof pinRequests.pin>|z.infer<typeof pinRequests["reorder-pins"]>) {
    let next=ids;
    if ("leadId" in args) {
      if (args.pinned && !open(args.leadId)) return "That Lead is unavailable.";
      if (args.pinned === ids.includes(args.leadId)) return null;
      // Only 20 rows fit, so when they're full a pin the person can no longer open gives up its place.
      const drop=!args.pinned ? args.leadId : ids.length === 20 ? ids.find(id=>!own(id)) : null;
      if (drop === undefined) return "Unpin a Lead first. You can pin up to 20.";
      next=ids.filter(id=>id!==drop);
      if (args.pinned) next.push(args.leadId);
    } else {
      if (args.expected.length!==pins.length || args.leadIds.length!==pins.length ||
        pins.some((pin,i)=>pin.leadId!==args.expected[i] || !args.leadIds.includes(pin.leadId))) return "The pinned Leads changed. Refresh and try again.";
      let i=0;
      next=ids.map(id=>args.expected.includes(id) ? args.leadIds[i++]! : id);
    }
    db.prepare("DELETE FROM crew_pin WHERE account=?").run(account);
    const save=db.prepare("INSERT INTO crew_pin(account,position,lead,thread) VALUES(?,?,?,?)");
    next.forEach((id,i)=>save.run(account,i,id.startsWith("lead:")?null:id,id.startsWith("lead:")?Number(id.slice(5)):null));
    return null;
  }};
}
