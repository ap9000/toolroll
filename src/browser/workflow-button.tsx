import { loadCanvas } from "./canvas/attached.js";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { VOCABULARY } from "../design/vocabulary.js";
import { KButton } from "./ui/kit/index.js";
import { ReplyLabel } from "./reply-label.js";

const PresentReview = createContext<((sheet: ReactNode) => void) | null>(null);

// A confirmed card replaces the button. Keep the review mounted with its conversation.
export function WorkflowReviews({ children }: { children: ReactNode }) {
  const [sheet, present] = useState<ReactNode>();
  return <PresentReview.Provider value={present}>{children}{sheet}</PresentReview.Provider>;
}

export function WorkflowButton({ project, proposal, label, changed }: { project?: string | null; proposal?: number; label?: string; changed?: () => void }) {
  const [sheet, present] = useState<ReactNode>();
  const chat = useContext(PresentReview);
  const set = proposal && chat ? chat : present;
  const [failed, fail] = useState(false);
  useEffect(() => {
    if (proposal) void loadCanvas().catch(() => fail(true));
  }, [proposal]);
  async function show(trigger: HTMLElement) {
    fail(false);
    try {
      const { default: Picker, move } = await import("./workflow-picker.js");
      if (trigger.isConnected) move(trigger, true, () => set(
        <Picker trigger={trigger} {...(proposal ? { proposal } : {})} project={project ?? null}
          {...(changed ? { changed } : {})} close={() => set(null)} />
      ), "#workflow-review");
    } catch { fail(true); }
  }
  return <>{proposal ? <ReplyLabel data-workflow={proposal} onClick={event => void show(event.currentTarget)}><strong>{label}</strong><small>Review · Lead</small></ReplyLabel>
    : <KButton variant="ghost" sm label={VOCABULARY.verbs.workflow} onClick={event => void show(event.currentTarget)} />}
    {failed && <span role="alert">Couldn’t load workflows. Try again.</span>}
    {sheet}
  </>;
}
