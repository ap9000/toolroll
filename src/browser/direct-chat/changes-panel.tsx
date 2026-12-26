/**
 * Collapsible "Changes" side panel for Direct Chat: changed files, unified diff (preserving data-direct-chat-diff and
 * quote-selection support), Ship and Keep branch review actions, and saved branch commands.
 * Always rendered in the tree (hidden visually when closed) so SSR HTML keeps every data-direct-chat-* attribute and
 * contract text, and clicking a file link in an answer opens the panel and jumps to that file in the diff.
 */
import { useEffect, useRef, useState, type RefObject } from "react";
import type { BrowserDirectChatDetailView } from "../views/extra-types.js";
import { KButton, KNote } from "../ui/kit/index.js";
import type { CommentSender } from "./diff-comments.js";
import { directDraftKey, makeHex32RequestId } from "./helpers.js";
import { PostForm } from "../ui/index.js";

export function ChangesPanel({
  threadId,
  open,
  running,
  diff,
  ships,
  reviewAgain,
  paths,
  diffRef,
  sendComments,
  blocked,
  onClose,
  onJumpToFile,
}: {
  threadId: string;
  open: boolean;
  running: boolean;
  diff: BrowserDirectChatDetailView["diff"];
  ships: BrowserDirectChatDetailView["ships"];
  reviewAgain: boolean;
  paths: Map<string, number>;
  sendComments: CommentSender | null;
  blocked: boolean;
  diffRef: RefObject<HTMLPreElement | null>;
  onClose: () => void;
  onJumpToFile: (path: string, offset: number) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [patch, setPatch] = useState<HTMLDivElement | null>(null);
  // The diff reads without them: comments load when the panel first opens, around the same diff, so its scroll stays.
  const [Comments, setComments] = useState<typeof import("./diff-comments.js").default | null>(null);
  useEffect(() => {
    if (!open || Comments !== null) return;
    let gone = false;
    void import("./diff-comments.js").then(module => { if (!gone) setComments(() => module.default); }).catch(() => { /* The next opening asks again. */ });
    return () => { gone = true; };
  }, [open, Comments]);
  return (
    <aside
      className="dc-panel"
      aria-label="Changes"
      data-direct-chat-changes-panel=""
      data-open={open ? "1" : "0"}
      aria-hidden={!open || undefined}
    >
      <header className="dc-panel-head">
        <h2>Changes</h2>
        <KButton variant="ghost" sm iconOnly="x" label="Close changes" onClick={onClose} />
      </header>
      <div className="dc-panel-body">
        <section className="dc-panel-section">
          {diff.unread && (
            <p className="k-note" data-direct-chat-diff-unread="">
              Toolroll couldn't read its copy of the project after its last turn{diff.changedFiles.length === 0 ? "" : ", so these are the changes it saw before"}.
            </p>
          )}
          {diff.changedFiles.length === 0 ? (
            !diff.unread && <KNote>No changes in its copy of the project.</KNote>
          ) : (
            <>
              {running && <KNote>The agent is still working. These changes may be out of date.</KNote>}
              <ul className="dc-changed-files">
                {diff.changedFiles.map(file => {
                  const offset = paths.get(file);
                  return (
                    <li key={file}>
                      {offset !== undefined ? (
                        <button type="button" className="dc-changed-file-btn k-mono" onClick={() => onJumpToFile(file, offset)}>
                          {file}
                        </button>
                      ) : (
                        <span className="k-mono">{file}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          <div ref={host} className="dc-comments">
            {diff.diffText !== "" && (
              <details className="dc-diff-fold" open>
                <summary>Diff</summary>
                <div ref={setPatch} className="dc-patch">
                  <pre ref={diffRef} className="k-mono dc-diff-pre" data-direct-chat-diff="" tabIndex={0} aria-label="Current diff">
                    {diff.diffText}{diff.truncated ? "\n… (shortened)" : ""}
                  </pre>
                </div>
              </details>
            )}
            {Comments !== null && <Comments key={threadId} draft={directDraftKey(threadId) + ":comments"} newRequest={makeHex32RequestId}
              diff={diff} host={host} patch={patch} pre={diffRef} open={open} send={sendComments} blocked={blocked} />}
          </div>
        </section>

        <section className="dc-panel-section dc-panel-ship">
          <h3>Ship</h3>
          {reviewAgain && (
            <p className="k-note" data-direct-chat-review-again="">
              That Ship review isn't kept after you leave it. Press Review Ship to see it again.
            </p>
          )}
          {ships.length > 0 && (
            <ul className="dc-ships-list">
              {ships.map((s, i) => (
                <li key={`${s.branch}-${i}`}>
                  <span>
                    {s.mode === "keep-branch" ? "Saved as branch" : "Shipped"} <span className="k-mono">{s.branch}</span> · {s.state}
                    {s.taskId !== null && <> · <a className="k-link" href={`/t/${encodeURIComponent(s.taskId)}`}>Open task</a></>}
                  </span>
                  {s.mergeCommand !== null ? (
                    <span className="dc-merge-line">
                      To bring it in: <code className="k-mono" data-direct-chat-merge="">{s.mergeCommand}</code>
                    </span>
                  ) : s.unsafeFolderNote !== null && (
                    <span className="k-note">{s.unsafeFolderNote}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {!running && diff.changedFiles.length > 0 ? (
            <div className="dc-ship-actions">
              <PostForm action={`/direct-chats/${encodeURIComponent(threadId)}/ship-review`} className="inline">
                <KButton variant="tinted" sm type="submit" label="Review Ship" />
              </PostForm>
              <PostForm action={`/direct-chats/${encodeURIComponent(threadId)}/ship-review`} className="inline">
                <input type="hidden" name="mode" value="keep-branch" />
                <KButton variant="ghost" sm type="submit" label="Keep branch" />
              </PostForm>
            </div>
          ) : ships.length === 0 && (
            <KNote>{running ? "Ship opens when it finishes." : "Nothing to ship yet."}</KNote>
          )}
        </section>
      </div>
    </aside>
  );
}
