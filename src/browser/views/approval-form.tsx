/**
 * Shared approval post mechanics for `ApprovalBox` (task-view.tsx) and `DecisionCard` (decision-card.tsx).
 * Both surfaces pin the rendered approval snapshot (`approve.fields["digest"]`), mint a one-click nonce in place
 * before posting, or submit the native `<PostForm>` when a password is required. The server re-proves the person,
 * the nonce and the exact digest on every post.
 */
import { useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { BrowserTaskView } from "../../browser-workspace.js";
import { approvalAsk, type ApprovalFacts } from "../../design/kit.js";
import { mintedNonce, mintRead, postInPlace, sentence, snapshotOf } from "../act.js";
import { WORKSPACE_NUDGE } from "../live-task.js";
import { FormToken } from "../ui/index.js";

export type TaskApproveData = NonNullable<BrowserTaskView["approve"]>;
/** `refused`: the server refused this press and approved nothing; a surface that keeps its own input (the decision card's
 * note) may offer the press again instead of only a reload. */
export type ApprovalAnswer = { words: string; done: boolean; refused?: boolean };

export type ApprovalController = {
  formRef: RefObject<HTMLFormElement | null>;
  csrf: string;
  answered: ApprovalAnswer | null;
  changed: boolean;
  rememberedNow: boolean;
  facts: ApprovalFacts;
  terms: ReactNode;
  taskPage: string;
  approveNow: (password: string | null) => Promise<string | null>;
};

export function useApprovalPost({
  approve,
  latest,
  facts,
  submitForm,
  beforeApprove,
  noteFor,
}: {
  approve: TaskApproveData;
  latest: BrowserTaskView["approve"];
  facts: ApprovalFacts;
  submitForm: (form: HTMLFormElement | null, password: string | null) => Promise<string | null>;
  beforeApprove?: () => string | null;
  /** The decision card's "Anything to add?", read at press time: the one-click post carries it, so the server files it
   * in the approval's own transaction (a native password submit carries the form's named field instead). */
  noteFor?: () => string;
}) {
  const formRef = useRef<HTMLFormElement>(null);
  const csrf = useContext(FormToken);
  const [answered, setAnswered] = useState<ApprovalAnswer | null>(null);
  const changed = latest == null || latest.fields["digest"] !== approve.fields["digest"];
  const taskPage = approve.action.replace(/\/approve$/, "");
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);

  const approveInPlace = async (): Promise<string | null> => {
    const digest = approve.fields["digest"] ?? "";
    const rebuild = approve.fields["rebuild"] ?? null;
    if (digest === "") return "This form can’t approve: reload the page to read the plan again. Nothing changed.";
    const at = window.location.pathname.startsWith("/t/") ? `${window.location.pathname}${window.location.search}` : taskPage;
    const minted = await mintRead(at);
    if (!here.current) return new Promise(() => {});
    const current = snapshotOf(minted);
    const nonce = mintedNonce(minted);
    if (current === null || nonce === null) return "Couldn’t read the plan just now. Nothing changed.";
    if (current.action !== approve.action || current.digest !== digest || current.rebuild !== rebuild || approvalAsk(current.kind, current.facts) !== "click") {
      setAnswered({ words: "The plan changed since this page loaded. Nothing was approved: reload to read the version you would approve.", done: false });
      return null;
    }
    const answer = await postInPlace({ action: approve.action, digest, rebuild, note: noteFor?.() ?? "" }, csrf, nonce);
    if (!here.current) return new Promise(() => {});
    if (answer.kind === "elsewhere") { window.location.assign(taskPage); return new Promise(() => {}); }
    if (answer.kind === "lost") {
      setAnswered({ words: "Checking…", done: true });
      window.location.reload();
      return null;
    }
    if (answer.outcome === "approved") {
      setAnswered({ words: "Approved.", done: true });
    } else if (answer.outcome === "refused") {
      setAnswered({ words: `${sentence(answer.words)} Nothing changed.`, done: false, refused: true });
    } else {
      setAnswered({ words: sentence(answer.words), done: false });
    }
    window.dispatchEvent(new CustomEvent(WORKSPACE_NUDGE));
    return null;
  };

  const approveNow = (password: string | null): Promise<string | null> => {
    const blocked = beforeApprove?.() ?? null;
    if (blocked !== null) return Promise.resolve(blocked);
    return password === null && approvalAsk(approve.kind, facts) === "click"
      ? approveInPlace()
      : submitForm(formRef.current, password);
  };

  return { formRef, csrf, answered, changed, taskPage, approveNow };
}
