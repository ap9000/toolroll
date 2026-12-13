/** Each waiting message owns a slot, initially its id. Reordering exchanges only the slots
 * within one thread. Other conversations keep their relative place in the person's queue. */
export function queueSlot(alias: "q" | "e") {
  return `coalesce(json_extract(${alias}.context_json, '$.queueSlot'), ${alias}.message)`;
}
