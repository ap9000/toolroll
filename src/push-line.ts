/** The words and link a push says (web push and APNs both use these), kept in a leaf module so src/push.ts and
 * src/companion/push.ts share them without importing each other. */

import { alertPlace } from "./alert-place.js";
import type { Notification } from "./store.js";
import { isCheckProgressLine } from "./check-progress.js";
import { RELEASE_PUSH_WORDS } from "./release-approval.js";
import { privateValue } from "./outbound-privacy.js";

/** A push's class: a stored class, or `release`, which is never stored: it is derived at send time from the plane's own
 * state (release-approval.ts releasePushOf), never from a title, a task id or a link. */
export type PushClass = NonNullable<Notification["pushClass"]> | "release";

/** Fixed words, except for one validated machine-only suite/count line. */
export const PUSH_WORDS: Record<PushClass, { title: string; body: string }> = {
  decision: { title: "Toolroll", body: "a decision needs you" },
  pick: { title: "Toolroll", body: "agents finished — pick a winner" },
  merge: { title: "Toolroll", body: "a pull request needs a person" },
  attention: { title: "Toolroll", body: "Toolroll needs your attention" },
  progress: { title: "Toolroll", body: "checks in progress" },
  release: { title: "Toolroll", body: RELEASE_PUSH_WORDS },
};

// `/approve/<n>`: a release's opaque locator (a task ref number: no version, commit or branch), resolved by the console.
const RELEASE_LINK = /^\/approve\/[0-9]{1,15}$/;
/** A Direct Chat thread's page, by its machine-minted 32-hex id (the web app's and the iPhone app's route); it opens
 * behind the console's normal password gate like every other push link. */
const DIRECT_CHAT_LINK = /^\/direct-chats\/[a-f0-9]{32}$/;
/** The relative links a push may carry (docs/plans/plain-toolroll.md P1.4): every shape an older worker took, kept for
 * good (/next and /review now redirect to Work; the rest keep their pages), then Work, its Ready and Board views, and a
 * task by its stored number (/n/<n>, resolved under the viewer's own access), and a budget alert's month on Spend. Pushes
 * keep saying `/tasks?view=…` (it redirects to Work with the same view): a phone's installed worker only knows those
 * shapes, and server/pages-assets.ts PWA_WORKER carries the same list. */
const ALERT_LINK = /^\/\?alert=[1-9][0-9]{0,14}$/;
export const LINK_SHAPES: readonly RegExp[] = [ALERT_LINK, /^\/next$/, /^\/review$/, /^\/system$/, /^\/routines$/, /^\/routines\/[0-9]{1,15}$/, /^\/d\/[0-9]{1,15}$/, /^\/r\/[0-9]{1,15}$/, RELEASE_LINK,
  /^\/$/, /^\/tasks\?view=ready$/, /^\/tasks\?view=board$/, /^\/n\/[1-9][0-9]{0,14}$/, /^\/spend\?month=[0-9]{4}-(0[1-9]|1[0-2])$/, DIRECT_CHAT_LINK];
/** The fixed words a Direct Chat's own ping says, by notification kind: never the chat's title, prompt or reply. */
const DIRECT_CHAT_WORDS: Readonly<Record<string, string>> = { "direct-chat-step": "a Direct Chat needs your permission", "direct-chat-finished": "a Direct Chat finished", "direct-chat-failed": "a Direct Chat failed" };
const CLASS_FALLBACK: Record<PushClass, string> = {
  decision: "/",
  pick: "/",
  merge: "/tasks?view=ready",
  attention: "/",
  progress: "/",
  release: "/",
};

/** Static words and machine-minted numbers only — re-proved at send time. */
export function safePushLink(pushClass: PushClass, link: string | null): string {
  if (link && ALERT_LINK.test(link)) return CLASS_FALLBACK[pushClass];
  // The release locator rides only the derived `release` class: a stored link of that shape on any other row is not one.
  if (link !== null && RELEASE_LINK.test(link)) return pushClass === "release" ? link : CLASS_FALLBACK[pushClass];
  if (link !== null && LINK_SHAPES.some(shape => shape.test(link))) return link;
  return CLASS_FALLBACK[pushClass];
}

/** One line per ping (docs/plans/plain-toolroll.md P1.5), built only from the task's stored number and fixed words: no
 * title, no free text. A fact about a task opens that task (/n/<n>); anything else keeps its class's fixed words and
 * its own allow-listed link. Rows are tried in order; the first that matches says the line. */
const PUSH_LINES: readonly { when: (notification: Pick<Notification, "kind" | "pushClass">) => boolean; say: (number: number) => string }[] = [
  { when: one => one.kind === "plan-ready", say: number => `#${number}: plan ready` },
  { when: one => one.pushClass === "decision" || one.kind === "task-ask" || one.kind === "decision", say: number => `#${number} has a question` },
  { when: one => one.pushClass === "merge" || one.pushClass === "pick" || one.kind === "pull-request-ready" || one.kind === "acceptance-ready", say: number => `#${number} is ready to review` },
  { when: () => true, say: number => `#${number} needs you` },
];

/** The one line a ping says, and where its tap lands. */
export function pushLineOf(notification: Pick<Notification, "kind" | "pushClass" | "body" | "link" | "taskRef" | "id" | "scope">): { body: string; url: string } {
  const pushClass = notification.pushClass as NonNullable<Notification["pushClass"]>;
  if (pushClass === "progress" && isCheckProgressLine(notification.body)) return { body: notification.body, url: safePushLink(pushClass, notification.link) };
  const direct = Object.hasOwn(DIRECT_CHAT_WORDS, notification.kind) ? DIRECT_CHAT_WORDS[notification.kind] : undefined;
  if (direct !== undefined && notification.taskRef === null) {
    const link = notification.link;
    return { body: direct, url: link !== null && DIRECT_CHAT_LINK.test(link) ? link : CLASS_FALLBACK[pushClass] };
  }
  const number = notification.taskRef;
  if (typeof number === "number" && Number.isSafeInteger(number) && number > 0) {
    const row = PUSH_LINES.find(one => one.when(notification))!;
    return { body: row.say(number), url: `/n/${number}` };
  }
  const place = alertPlace(notification.kind);
  const locator = `/?alert=${notification.id}`;
  const scoped = notification.scope === "project" || notification.scope === "installation";
  const url = place && scoped && ALERT_LINK.test(locator) ? locator : safePushLink(pushClass, notification.link);
  return { body: PUSH_WORDS[pushClass].body, url };
}

/** The last check on a ping, the one rule every outbound message shares (outbound-privacy.ts): a line or link that
 * names a key or a folder on this computer is never sent; its class's fixed words and link go instead. */
export function privacySafeLine(line: { body: string; url: string }, pushClass: PushClass): { body: string; url: string } {
  return privateValue(line) ? { body: PUSH_WORDS[pushClass].body, url: CLASS_FALLBACK[pushClass] } : line;
}

/** The line a ping says, and where its tap lands: a release's fixed words and own link when the plane derived one for
 * this row (release-approval.ts releasePushOf), otherwise the row's own line; the privacy check runs last. */
export function alertLineOf(notification: Notification, release: { link: string } | null): { body: string; url: string } {
  return privacySafeLine(release !== null ? { body: PUSH_WORDS.release.body, url: safePushLink("release", release.link) } : pushLineOf(notification),
    release !== null ? "release" : notification.pushClass ?? "attention");
}
