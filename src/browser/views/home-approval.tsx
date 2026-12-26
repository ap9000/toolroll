/** A live Home never collects credentials. Confirm here reloads the selected card in a sensitive Home
 * document with no live rooms. Both paths pin the displayed terms and mint only on an explicit press. */
import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { BrowserHomeRow, BrowserWorkspace } from "../../browser-workspace.js";
import { approvalAsk } from "../../design/kit.js";
import { searchOf, usePagePath } from "../render-env.js";
import { postConfirmedPlan, mintedNonce, mintRead, offersApprove, postInPlace, REDRAW_HOLD_MS, selectionRead, sentence, snapshotOf, taskViewOf, type ApprovalSnapshot } from "../act.js";
import { KApprove, KButton, KLinkButton, pressedByPerson } from "../ui/kit/index.js";
import { FormToken, LocalStepUpContext, PlanSheet, StepUpContext } from "../ui/index.js";

/** A selection read waits this long after the last move, so arrowing down a long list reads only where it stops. */
export const SELECTION_SETTLE_MS = 150;

/** The task's chat, where changes to a plan are asked for. */
const taskChatHref = (taskId: string): string => `/chat?task=${encodeURIComponent(taskId)}`;

type Shown = { phase: "reading" } | { phase: "shown"; snapshot: ApprovalSnapshot | null; sensitive: boolean } | { phase: "unread" };
type Said = { tone: "refused" | "words" | "checking"; text: string } | null;

export function HomeApproval({ row, secure, header, preview, facts, onDone, onChanged, onSettled }: {
  row: BrowserHomeRow;
  secure: boolean;
  header: (showTaskLink: boolean) => ReactNode;
  preview: string | null;
  facts: ReactNode;
  /** Home shows the outcome above the list and moves to the next card. */
  onDone: (id: string, words: string, version?: string) => void;
  /** Something changed that Home's own list should show (a vote, a refusal's re-read): Home reads itself again. */
  onChanged: () => void;
  /** The selection moved while this approval's answer was on its way: what became of it, for this row (never drawn in
   * the pane, which is another task's now). Work says it above its list. */
  onSettled?: (row: BrowserHomeRow, words: string) => void;
}) {
  const csrf = useContext(FormToken);
  const [shown, setShown] = useState<Shown>({ phase: "reading" });
  const [changed, setChanged] = useState(false);
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState<null | "sending" | "checking">(null);
  const [said, setSaid] = useState<Said>(null);
  const pane = useRef<HTMLDivElement>(null);
  const generation = useRef(0);
  const pinned = useRef<{ snapshot: ApprovalSnapshot | null; sensitive: boolean }>({ snapshot: null, sensitive: true });
  const pressing = useRef(false);
  const armedRef = useRef(false);
  const holdTimer = useRef<number | undefined>(undefined);
  const href = row.href;
  const stepUp = useContext(StepUpContext);
  const localStepUp = useContext(LocalStepUpContext);
  const params = searchOf(usePagePath());
  const expected = params.get("task") === row.id ? params.get("planVersion") : null;
  params.set("task", row.id);
  params.set("confirm", "plan");
  const canConfirm = (one: ApprovalSnapshot | null) => stepUp === undefined && localStepUp === undefined && one !== null && one.sheet?.digest === one.digest &&
    one.sheet.release === null && one.kind === "standard" && approvalAsk(one.kind, one.facts) !== "automatic";
  const allowed = (one: ApprovalSnapshot | null, sensitive: boolean) =>
    offersApprove(one, sensitive) || (secure && canConfirm(one));

  /** Any redraw of the plan holds Approve for REDRAW_HOLD_MS. */
  const redraw = () => {
    armedRef.current = false; setArmed(false);
    window.clearTimeout(holdTimer.current);
    holdTimer.current = window.setTimeout(() => { armedRef.current = true; setArmed(true); }, REDRAW_HOLD_MS);
  };

  /** Take a read of this task as the snapshot on screen (the caller has proved it is the newest for this selection). */
  const accept = (workspace: BrowserWorkspace | null, forceChanged = false) => {
    if (workspace === null) { pinned.current = { snapshot: null, sensitive: true }; setShown({ phase: "unread" }); return; }
    const snapshot = snapshotOf(workspace);
    const before = pinned.current.snapshot;
    const task = taskViewOf(workspace);
    if (secure && task?.id === (before?.taskId ?? row.id) && task.approve == null) {
      onDone(row.id, task.approved != null ? "This plan was already approved." : "It no longer waits for an approval here.");
      return;
    }
    if (forceChanged || (secure && expected && snapshot && expected !== snapshot.digest) || (before !== null && snapshot !== null && before.taskId === snapshot.taskId && before.digest !== snapshot.digest)) setChanged(true);
    pinned.current = { snapshot, sensitive: workspace.sensitive };
    setShown({ phase: "shown", snapshot, sensitive: workspace.sensitive });
    redraw();
  };

  /** Read the selected task again (a prefetch read: never minted). Resolves once it landed or was dropped. */
  const readAgain = async (): Promise<BrowserWorkspace | null | undefined> => {
    const mine = ++generation.current;
    if (shown.phase === "unread") setShown({ phase: "reading" });
    const workspace = await selectionRead(href);
    if (mine !== generation.current) return undefined;
    accept(workspace);
    return workspace;
  };

  // A new selection: a new snapshot, read once the selection settles. A read for an earlier selection is dropped.
  useEffect(() => {
    const mine = ++generation.current;
    pinned.current = { snapshot: null, sensitive: true };
    pressing.current = false;
    setShown({ phase: "reading" }); setChanged(false); setSaid(null); setBusy(null);
    armedRef.current = false; setArmed(false);
    const timer = window.setTimeout(() => {
      void selectionRead(href).then(workspace => { if (mine === generation.current) accept(workspace); });
    }, SELECTION_SETTLE_MS);
    return () => { window.clearTimeout(timer); generation.current++; };
  }, [href]);
  useEffect(() => () => window.clearTimeout(holdTimer.current), []);

  // A live document must never show a password field, even after a redraw.
  useLayoutEffect(() => {
    if (!secure && pane.current?.querySelector('input[type="password"]') && pinned.current.snapshot !== null) {
      pinned.current = { snapshot: null, sensitive: true };
      setShown({ phase: "shown", snapshot: null, sensitive: true });
    }
  });

  const press = async (token: string | null = null) => {
    const shownNow = pinned.current;
    if (pressing.current || !armedRef.current || !allowed(shownNow.snapshot, shownNow.sensitive)) return;
    const snapshot = shownNow.snapshot!;
    if ((approvalAsk(snapshot.kind, snapshot.facts) === "password") !== (token !== null) || (token !== null && !secure)) return;
    pressing.current = true;
    setBusy("sending"); setSaid(null);
    const finish = () => { pressing.current = false; setBusy(null); };
    const mine = ++generation.current;
    // 1. Mint for exactly what is shown.
    const minted = await mintRead(href);
    // The selection moved on: its own effect reset the latch, and a press there may hold it now. Nothing is touched.
    if (mine !== generation.current) return;
    const latest = snapshotOf(minted);
    const nonce = mintedNonce(minted);
    if (minted === null) { finish(); setSaid({ tone: "refused", text: "Couldn’t read the plan just now. Nothing changed." }); void readAgain(); return; }
    if (!secure && latest === null && taskViewOf(minted)?.id === snapshot.taskId && taskViewOf(minted)?.approved != null) {
      onDone(row.id, "This plan was already approved.");
      return;
    }
    if (latest === null || nonce === null || latest.taskId !== snapshot.taskId || latest.action !== snapshot.action || latest.digest !== snapshot.digest
      || latest.rebuild !== snapshot.rebuild || !allowed(latest, minted.sensitive)
      || latest.kind !== snapshot.kind || approvalAsk(latest.kind, latest.facts) !== approvalAsk(snapshot.kind, snapshot.facts)) {
      // A newer plan is never approved by the press that found it: nothing is posted, the plan is drawn again.
      finish();
      accept(minted, true);
      return;
    }
    const answer = token === null ? await postInPlace(snapshot, csrf, nonce) : await postConfirmedPlan(snapshot, csrf, nonce, token);
    const refused = answer.kind === "answer" && answer.outcome === "refused";
    // Live Home can refresh its list after a move. The password document must still settle the original press.
    if (mine !== generation.current && !secure) {
      onSettled?.(row, answer.kind === "answer" ? (refused ? `${sentence(answer.words)} Nothing changed.` : sentence(answer.words))
        : answer.kind === "lost" ? "No answer came back. Open the task to see where it stands." : "Open the task to see where it stands.");
      onChanged(); return;
    }
    if (answer.kind === "elsewhere" && !secure) { window.location.assign(href); return; }
    if (answer.kind === "answer" && answer.outcome === "approved") { onDone(row.id, "Approved.", snapshot.digest); return; }
    if (refused && !secure) {
      setSaid({ tone: "refused", text: `${sentence(answer.words)} Nothing changed.` });
      setBusy("checking");
      // The button takes a press again only once the task was read again (a dropped read means a new selection).
      if (await readAgain() !== undefined) finish();
      return;
    }
    if (answer.kind === "answer" && !refused) {
      if (secure) { onDone(row.id, sentence(answer.words)); return; }
      setSaid({ tone: "words", text: sentence(answer.words) });
      finish();
      onChanged();
      void readAgain();
      return;
    }
    // A lost reply or a refused confirmation can still settle this press after the card unmounts.
    if (mine === generation.current) {
      setBusy("checking");
      setSaid({ tone: "checking", text: "Checking…" });
    }
    const after = await selectionRead(href);
    const task = taskViewOf(after);
    const moved = mine !== generation.current;
    if (moved && !secure) return;
    const checked = task?.id === snapshot.taskId;
    const words = !checked ? "Couldn’t check yet. Open the task to see where it stands."
      : task.approve != null ? "Not approved yet: it still waits for your approval."
      : task.approved != null ? (refused ? "This plan was already approved." : "Approved.") : "It no longer waits for an approval here.";
    if (checked && task.approve == null && (secure || task.approved != null)) { onDone(row.id, words); return; }
    if (moved) { onSettled?.(row, words); return; }
    accept(checked ? after : null);
    finish();
    if (refused) { setSaid({ tone: "refused", text: `${sentence(answer.words)} Nothing changed.` }); return; }
    setSaid({ tone: checked ? "words" : "checking", text: words });
    if (checked) onChanged();
  };

  const snapshot = shown.phase === "shown" ? shown.snapshot : null;
  if (snapshot) params.set("planVersion", snapshot.digest);
  const offer = shown.phase === "shown" && allowed(snapshot, shown.sensitive);
  const label = snapshot?.rebuild ? "Approve and retry" : snapshot?.sheet?.deliverable === "report" ? "Approve investigation" : "Approve and build";
  return <>{header(offer || shown.phase === "reading")}
  <div ref={pane} className="so-home-approval" data-home-ready={armed && !busy ? "" : undefined} data-home-approval={shown.phase === "shown" ? (offer ? "approve" : "review") : shown.phase}>
    {snapshot && snapshot.heading !== "Plan ready" && <p className="so-open-chip">{snapshot.heading}</p>}
    {changed && <p className="so-home-changed" role="status" data-home-changed>The plan changed. Read it again.</p>}
    {shown.phase === "reading" && <p className="so-open-x">{preview || "Reading the plan…"}</p>}
    {shown.phase === "unread" && <p className="so-open-x">Couldn’t load the plan here.</p>}
    {snapshot?.sheet != null && <PlanSheet key={snapshot.digest} sheet={snapshot.sheet} className="so-home-plan" preview />}
    {snapshot?.sheet && <details className="k-note" data-home-version=""><summary>Approval version {snapshot.digest.slice(0, 12)}</summary>
      <code style={{ overflowWrap: "anywhere" }}>{snapshot.digest}</code></details>}
    {offer && snapshot !== null ? <div className="so-home-do">
      <p className="so-home-terms" data-home-terms>{[snapshot.text, snapshot.termsWords].filter(Boolean).join(" ")}</p>
      {facts}
      <div className="k-acts">
        {secure && approvalAsk(snapshot.kind, snapshot.facts) === "password"
          ? <KApprove key={snapshot.digest} kind={snapshot.kind} facts={snapshot.facts} label={label} text={row.title}
              terms={`Approval version ${snapshot.digest.slice(0, 12)} · ${snapshot.text}`} check={() => armedRef.current && !pressing.current}
              onApprove={async token => { await press(token); return null; }} />
          : <KButton variant="primary" label={label} busy={busy === "sending" ? "Approving…" : busy === "checking" ? "Checking…" : false}
          aria-disabled={!armed || busy !== null ? true : undefined} data-home-approve="" onClick={event => { if (pressedByPerson(event)) void press(); }} />}
        <KLinkButton href={taskChatHref(snapshot.taskId)} data-home-changes="" label="Request changes" />
      </div>
    </div> : <>{facts}{shown.phase !== "reading" && <div className="k-acts">
      {shown.phase === "unread" && <KButton label="Retry" onClick={() => void readAgain()} />}
      {!secure && canConfirm(snapshot) && <KLinkButton variant="primary" label="Confirm here" href={`/?${params}`} data-full-load="" data-home-confirm="" />}
      <KLinkButton label="Review the plan" href={href} data-full-load="" data-home-review="" />
    </div>}</>}
    {said && <p className={`so-home-said${said.tone === "refused" ? " is-refused" : ""}`} role="status" data-home-said={said.tone}>{said.text}</p>}
  </div></>;
}
