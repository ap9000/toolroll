/**
 * Send back and build for a signed-in approver (everyday 9 A6, Codex round 1 finding 3): whether the ordinary approval
 * could take this person's yes with an empty password field right now, by the very proofs the Approve button accepts
 * that way (server/tasks.ts, the task approve handler): their session standing in (Passwordless, or a solo install), an
 * identity-provider re-check waiting to be spent, or a password typed on this computer within its window. approve()
 * still decides at the press, inside the revision's transaction (freshlyApprovable keeps a remembered password to
 * everyday work); this only says whether to offer it, and whether to try.
 */
import { currentLocalOwner, withLocalAct } from "../local-owner.js";
import { agentChangeToolsUnchanged, approve, approvalOf, canonicalProfileJson, spendingOnlyOnSuccess, freshnessFor, passwordlessSessionFor, ssoNowAvailable, withFreshness } from "../scope.js";
import type { Store } from "../store.js";
import { asksAPerson } from "../task-source.js";
import { onlyBringsUpToDate } from "../revision-catch-up.js";
import { landsOn } from "../merge-checklist.js";

/** `preview`: asked from a page (a GET) about the act its form posts to: for whether to show the box, never to authorise. */
export function sessionYesPossible(store: Store, by: string, preview: boolean): boolean {
  return passwordlessSessionFor(store, by) || ssoNowAvailable(by) || withFreshness("approve-standard", () => freshnessFor(by, Date.now(), preview)) !== null;
}

/** The same Send back approval on every surface. Call inside the revision's transaction; a refused yes rolls back whole. */
export function revisionApproval(store: Store, by: string, now: Date): ((child: string) => boolean) | undefined {
  const local = currentLocalOwner();
  if (local !== null && local.account !== by) return undefined;
  if (local === null && !sessionYesPossible(store, by, false)) return undefined;
  return child => {
    const seal = () => {
      try {
        return store.savepoint(() => {
          const scope = store.getScope(child);
          const ref = store.lookupRef(child);
          const source = ref?.revisionOf == null ? null : store.getScope(ref.revisionOf);
          const sourceRef = ref?.revisionOf == null ? null : store.lookupRef(ref.revisionOf);
          // Work only brought up to date with main asks for nothing new (revision-catch-up.ts): its approved plan stands.
          const from = ref === null ? null : store.revisionSourceOf(ref.id)?.sourceRun ?? null;
          const unchanged = from !== null && onlyBringsUpToDate(store.allDiffComments(from).filter(one => one.consumedBy === child), ref?.repo == null ? null : landsOn(store, ref.repo));
          // Feedback can ask for more than a drafted plan allowed. Only the planner can compare that ask with the
          // filed contract and record an amendment; a same-terms shortcut must never skip that negotiation.
          // A plan anywhere in its history counts: an update in between carries that plan's terms without one of its own.
          const history = sourceRef === null ? null : store.revisionAncestryStatus(sourceRef.externalId);
          const planned = history === null || history.problem !== null || history.chain.length === 0 || history.chain.some(id => {
            const one = store.lookupRef(id);
            return one === null || one.plan !== null || store.latestPlanArtifact(one.id) !== null;
          });
          // Someone else's words are read first, unless this only brings approved work up to date.
          if (sourceRef === null || (planned || asksAPerson(store, child)) && !unchanged) throw REVISION_NOT_SEALED;
          // The child may resolve newer project defaults. A yes to the source terms never covers those.
          if (source === null || !approvalOf(source).approved || source.termsProblem != null || scope?.termsProblem != null
              || source.approvedProfile == null || scope?.profile == null
              || canonicalProfileJson(source.approvedProfile) !== canonicalProfileJson(scope.profile)
              || source.approvedRouteJson !== scope.proposedRouteJson || source.approvalKind === "chain"
              || source.budgetMicrousd !== scope.budgetMicrousd || source.qualityMode !== scope.qualityMode
              || source.riskLevel !== scope.riskLevel || source.candidate !== scope.candidate
              || source.releaseTerms != null || source.releaseCheck != null
              // A fallback chain or project tools added since the source's yes were never shown either.
              || scope.proposedChainJson != null || source.approvedDigest == null
              || !agentChangeToolsUnchanged(store, ref!.revisionOf!, source.approvedDigest)) throw REVISION_NOT_SEALED;
          if (scope === null || approvalOf(scope).approved) throw REVISION_NOT_SEALED;
          const yes = spendingOnlyOnSuccess(() => withFreshness("approve-standard", () => approve(store, child, by, now, scope.digest, "")), result => !result.ok);
          if (!yes.ok) throw REVISION_NOT_SEALED;
          return true;
        });
      } catch (error) {
        if (error === REVISION_NOT_SEALED) return false;
        throw error;
      }
    };
    return local === null ? seal() : withLocalAct("approve-plan", seal);
  };
}
const REVISION_NOT_SEALED = new Error("Revision not sealed");
