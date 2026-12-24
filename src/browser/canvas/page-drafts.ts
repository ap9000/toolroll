// Keep the account/project key inside the lifetime of this tab's sign-in.
const prefix = "toolroll.page.";
const lifetime = 86_400_000;
const capacity = 8;
let session = "";
let channel: BroadcastChannel | undefined;

export const draftsEnded = "toolroll:page-drafts-ended";

function sweep(now: number, writing?: string) {
  const kept: [string, number][] = [];
  for (const key of Object.keys(sessionStorage)) {
    if (!key.startsWith(prefix) || key === writing) continue;
    let at: unknown;
    if (session && key.startsWith(session)) {
      try { at = JSON.parse(sessionStorage.getItem(key) ?? "null")?.at; } catch { /* Remove unreadable entries. */ }
    }
    if (typeof at === "number" && at <= now && at > now - lifetime) kept.push([key, at]);
    else sessionStorage.removeItem(key);
  }
  for (const [key] of kept.sort((a,b) => b[1] - a[1]).slice(capacity - (writing ? 1 : 0))) sessionStorage.removeItem(key);
}

export function startPageDrafts(tag: string, now = Date.now()) {
  session = tag ? prefix + tag + "." : "";
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith(prefix)) localStorage.removeItem(key);
  } catch { /* Earlier builds used persistent storage. */ }
  try { sweep(now); } catch { /* Storage disabled. */ }
  channel?.close();
  channel = undefined;
  try {
    if (session && typeof window.BroadcastChannel === "function") {
      channel = new window.BroadcastChannel(session);
      channel.onmessage = () => clearPageDrafts();
    }
  } catch { /* A restricted tab still clears its own drafts. */ }
}

export function clearPageDrafts(signOut = false) {
  if (signOut) channel?.postMessage("logout");
  channel?.close();
  channel = undefined;
  session = "";
  try { sweep(Date.now()); } catch { /* Storage disabled. */ }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(draftsEnded));
}

export async function pageRequest(path: string, init: RequestInit) {
  const response = await fetch(path, {...init, redirect:"manual"});
  if (response.status === 403) {
    // Route policy can return HTML when an approver becomes a viewer. Only an explicit session
    // refusal ends the draft here. Signed-out requests also get a 401 or a redirect to login.
    const reason = await response.clone().json().then(body => body?.error, () => null);
    if (reason === "session") clearPageDrafts();
  } else if (response.status === 401 || response.type === "opaqueredirect") clearPageDrafts();
  return response;
}

export function draftKey(owner: string, project: string, slug = "") {
  return session + [owner, project, slug].join(".");
}

export function readPageDraft(key: string, now = Date.now()) {
  if (!session || !key.startsWith(session)) return null;
  sweep(now);
  return JSON.parse(sessionStorage.getItem(key) ?? "null");
}

export function storePageDraft(key: string, draft: object | null, now = Date.now()) {
  if (!session || !key.startsWith(session)) throw Error();
  if (!draft) return sessionStorage.removeItem(key);
  if (sessionStorage.getItem(key) === null) sweep(now, key);
  sessionStorage.setItem(key, JSON.stringify({...draft, at:now}));
}
