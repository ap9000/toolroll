import { WorkflowButton } from "../workflow-button.js";
import { useContext, useRef, useState } from "react";
import type { BrowserWorkView } from "../../browser-workspace.js";
import { useBrowserState } from "../render-env.js";
import { KComposer, KSelect } from "../ui/kit/index.js";
import { FormToken } from "../ui/post-form.js";
import { askDraft, editDraft, emptyDraft, keepAskDraft, readPage, readWorkspace, restoreDraft, sameConversation, saveDraft, sendMessage, submitDraft } from "../workspace-client.js";

const transferFailed = "This tab couldn’t save your draft. Copy it into New task.";

/** One draft in this tab for this sign-in and project. New task owns filing, including project
 * selection, permissions and retry. Chat owns the receipt after a message leaves this box. */
export function HomeComposer({ view, user, phone }: { view: BrowserWorkView; user: string; phone: boolean }) {
  const csrf = useContext(FormToken);
  const project = view.project;
  const [text, setText] = useBrowserState(() => "", () => askDraft(csrf, project));
  const [interactive] = useBrowserState(() => false, () => true);
  const [ask, setAsk] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const href = project === null ? "/chat" : `/chat?project=${encodeURIComponent(project)}`;
  const edit = (value: string) => {
    setText(value);
    setError(null);
    keepAskDraft(csrf, project, value);
  };
  const send = async () => {
    if (!text.trim() || sending.current) return;
    if (!ask) {
      if (text.length > 200) return setError("Shorten the task to 200 characters or ask the lead.");
      if (askDraft(csrf, project) !== text) return setError(transferFailed);
      window.location.assign(view.list.newTask.href + "#home");
      return;
    }
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      const page = await readPage(href, "navigate");
      const chat = page?.conversation;
      if (!box.current?.isConnected) return;
      if (!page || page.sensitive || !chat || page.user !== user || page.csrf !== csrf || chat.user !== user ||
          chat.taskId !== null || chat.resultRunId !== null || (chat.project ?? null) !== project) {
        return setError("Couldn't open this conversation. Nothing was sent.");
      }
      if (text.length > chat.maxChars) return setError(`Shorten your message to ${chat.maxChars} characters.`);
      const scope = { user, session: chat.sessionId, task: project === null ? null : `project:${project}` };
      const storage = window.sessionStorage;
      const saved = restoreDraft(storage, scope, chat.requestId, chat.maxChars);
      if (saved.pending || saved.text || saved.attachments?.length) {
        // Reading a reconnect draft consumes its carry. Leave it available in the conversation.
        saveDraft(storage, scope, saved);
        return setError("Finish your earlier message in Chat first.");
      }
      const draft = submitDraft(editDraft(emptyDraft(chat.requestId), text));
      if (!draft.pending || !saveDraft(storage, scope, draft)) return setError("Couldn't save this message. Nothing was sent.");
      // Chat owns the pending request from here. Never POST a second time on a lost reply.
      keepAskDraft(csrf, project, "");
      const result = await sendMessage(page, draft.pending).catch(() => null);
      if (result?.refused) {
        saveDraft(storage, scope, saved);
        keepAskDraft(csrf, project, text);
        return setError(result.message ?? "Message not sent.");
      }
      if (result?.queued) saveDraft(storage, scope, saved);
      else if (scope.session === 0) {
        // The first message can create the chat. Only its acknowledgement or its receipt can
        // move this draft from session zero. Ordinary chat reads reconcile later sends.
        if (result?.session) {
          if (saveDraft(storage, { ...scope, session: result.session }, draft)) saveDraft(storage, scope, saved);
        } else {
          const check = await readWorkspace(page, draft.pending.request).catch(() => null);
          const next = check?.kind === "changed" ? check.workspace : null;
          if (next?.receipt?.received && next.receipt.request === draft.pending.request &&
              next.csrf === csrf && sameConversation(page, next, next.conversation?.sessionId)) {
            saveDraft(storage, scope, saved);
          }
        }
      }
      if (box.current?.isConnected) {
        setText("");
        window.location.assign(href);
      }
    } catch {
      setError("Couldn't open Chat. Your draft is still here.");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  // A plain link still opens the task form if the workspace script never loads.
  if (!interactive) return <a className="k-link" href={view.list.newTask.href}>New task</a>;
  return <div className="so-home-ask">
    <KComposer id="home" line label="Plan, ask, build" placeholder={phone ? "Write…" : "Plan, ask, build…"} value={text} textareaRef={box}
      onChange={edit} onSend={() => void send()} maxRows={phone ? 5 : 4} disabled={busy} sendDisabled={busy}
      sendLabel={ask ? "Ask the lead" : "Review new task"} error={error}
      note={error === transferFailed ? <a className="k-link" href={view.list.newTask.href} target="_blank" rel="noopener">Open New task</a>
        : error && ask ? <a className="k-link" href={href}>Open Chat</a> : null}
      before={<><KSelect id="home-mode" aria-label="Send to" sm disabled={busy} value={ask ? "ask" : "task"}
        onChange={event => { setAsk(event.target.value === "ask"); setError(null); }}
        items={[["task", "New task"], ["ask", "Ask lead"]]} /><WorkflowButton project={project} /></>} />
  </div>;
}
