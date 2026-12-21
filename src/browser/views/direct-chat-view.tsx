/** Direct Chat's list and chat, one split part (lazy-views.tsx "direct-chat") with its own stylesheet (direct-chat.css):
 * the page links it from the server (browser-shell.ts), and an in-place open attaches it before the first render. */
import { DirectChatDetail } from "../direct-chat/detail-view.js";
import { DirectChatsList } from "../direct-chat/list-view.js";
import { createLazyStyleLoader } from "../lazy-style.js";
import type { BrowserDirectChatDetailView, BrowserDirectChatsListView } from "./extra-types.js";

/** Injected by scripts/browser-build.mjs (`LAZY_STYLES["direct-chat"]`); empty in SSR and tests. */
declare const __SO_DIRECT_CHAT_CSS__: string | undefined;

export const ensureStyles = createLazyStyleLoader(
  () => (typeof __SO_DIRECT_CHAT_CSS__ === "string" ? __SO_DIRECT_CHAT_CSS__ : ""),
  3000,
);

export function DirectChatsListView({ view }: { view: BrowserDirectChatsListView }) {
  return <DirectChatsList view={view} />;
}

export function DirectChatDetailView({ view }: { view: BrowserDirectChatDetailView }) {
  return <DirectChatDetail view={view} />;
}
