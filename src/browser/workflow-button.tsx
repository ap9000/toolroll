import { loadCanvas } from "./canvas/attached.js";
import { useEffect, useState } from "react";
import { VOCABULARY } from "../design/vocabulary.js";
import type Picker from "./workflow-picker.js";
import { KButton } from "./ui/kit/index.js";
import { ReplyLabel } from "./reply-label.js";

export function WorkflowButton({ project, proposal, label, changed }: { project?: string | null; proposal?: number; label?: string; changed?: () => void }) {
  const [open, set] = useState<{ Picker: typeof Picker; trigger: HTMLElement }>();
  const [failed, fail] = useState(false);
  useEffect(() => {
    if (proposal) void loadCanvas().catch(() => fail(true));
  }, [proposal]);
  async function show(trigger: HTMLElement) {
    fail(false);
    try {
      const { default: Picker, move } = await import("./workflow-picker.js");
      if (trigger.isConnected) move(trigger, true, () => set({ Picker, trigger }), "#workflow-review");
    } catch { fail(true); }
  }
  return <>{proposal ? <ReplyLabel data-workflow={proposal} onClick={event => void show(event.currentTarget)}><strong>{label}</strong><small>Review · Lead</small></ReplyLabel>
    : <KButton variant="ghost" sm label={VOCABULARY.verbs.workflow} onClick={event => void show(event.currentTarget)} />}
    {failed && <span role="alert">Couldn’t load workflows. Try again.</span>}
    {open && <open.Picker trigger={open.trigger} {...(proposal ? { proposal } : {})} project={project ?? null} {...(changed ? { changed } : {})} close={() => set(undefined)} />}
  </>;
}
