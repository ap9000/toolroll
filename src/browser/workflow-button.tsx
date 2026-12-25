import { loadCanvas } from "./canvas/attached.js";
import { useEffect, useState, type ReactNode } from "react";
import { VOCABULARY } from "../design/vocabulary.js";
import { KButton } from "./ui/kit/index.js";

type Present = (sheet: ReactNode) => void;

/** Opens the workflow picker. Keeps no shared state: Home's file and the chats' file each carry a copy (browser-build.mjs).
 * `trigger` draws a different control, and `present` puts the sheet somewhere that outlives this button. */
export function WorkflowButton({ project, proposal, changed, present, trigger }: { project?: string | null; proposal?: number; changed?: () => void; present?: Present | null; trigger?: (open: (from: HTMLElement) => void) => ReactNode }) {
  const [sheet, presentHere] = useState<ReactNode>();
  const set = present ?? presentHere;
  const [failed, fail] = useState(false);
  useEffect(() => {
    if (proposal) void loadCanvas().catch(() => fail(true));
  }, [proposal]);
  async function show(from: HTMLElement) {
    fail(false);
    try {
      const { default: Picker, move, ensureStyles } = await import("./workflow-picker.js");
      await ensureStyles();
      if (from.isConnected) move(from, true, () => set(
        <Picker trigger={from} {...(proposal ? { proposal } : {})} project={project ?? null}
          {...(changed ? { changed } : {})} close={() => set(null)} />
      ), "#workflow-review");
    } catch { fail(true); }
  }
  return <>{trigger ? trigger(from => void show(from))
    : <KButton variant="ghost" sm label={VOCABULARY.verbs.workflow} onClick={event => void show(event.currentTarget)} />}
    {failed && <span role="alert">Couldn’t load workflows. Try again.</span>}
    {sheet}
  </>;
}
