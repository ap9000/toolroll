/** A preview of a single existing form. Only the task page can offer Accept or Retry. */
export type BatchItem = {
  id: string; title: string; task: string; kind: "accept" | "retry" | "archive";
  action: string; fields: Record<string, string>; summary: string; revision: string;
};

/** Re-read the whole selection before the first write. The individual routes still check the
 * pinned terms at each write. A later refusal leaves the confirmed prefix intact. */
export async function applyBatch(shown: readonly BatchItem[], read: (item: BatchItem) => Promise<BatchItem | null>,
  send: (item: BatchItem) => Promise<string | null>) {
  const done: string[] = [];
  const tasks = new Set<string>();
  for (const item of shown) {
    if (tasks.has(item.task) || item.kind !== shown[0]?.kind || JSON.stringify(await read(item)) !== JSON.stringify(item))
      return { done, stopped: item.id, error: "This task changed or couldn’t be read. Review it again." };
    tasks.add(item.task);
  }
  for (const item of shown) {
    const error = await send(item);
    if (error !== null) return { done, stopped: item.id, error };
    done.push(item.id);
  }
  return { done, stopped: null, error: null };
}
