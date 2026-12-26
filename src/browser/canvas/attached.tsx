import { useContext, useEffect, useState } from "react";
import { pageRequest } from "./page-drafts.js";
import { PagePath, whenHydrated } from "../render-env.js";
import type { PageList as Listing } from "../../contracts/canvas-page.js";
import type { Cards, Place } from "./canvas.js";

export async function loadCanvas() {
  const module = await import("./canvas.js");
  await module.ensureStyles();
  return module;
}

export function AttachedPages(props: Place & { running: boolean }) {
  const { kind, id, running } = props;
  const path = useContext(PagePath);
  const [loaded, set] = useState<{ Cards: typeof Cards; list: Listing }>();
  useEffect(() => {
    if (path === null) return;
    let stopped = false, turn = 0;
    const read = async () => {
      const mine = ++turn;
      try {
        const res = await pageRequest("/engine/canvas/pages?" + new URLSearchParams({[kind]:id}), {cache:"no-store"});
        if (!res.ok || stopped) return;
        const list: Listing = await res.json();
        if (!list.ok || mine !== turn || stopped) return;
        const module = list.pages.length ? await loadCanvas() : null;
        if (!stopped && mine === turn) set(old => module ? { Cards: module.Cards, list } : old && { ...old, list });
      } catch { /* An unavailable list leaves the last cards in place. */ }
    };
    const refresh = () => { void read(); };
    whenHydrated(() => {
      const start = () => {
        if (stopped) return;
        window.addEventListener("focus", refresh);
        refresh();
      };
      if (window.requestIdleCallback) window.requestIdleCallback(start);
      else requestAnimationFrame(start);
    });
    return () => { stopped = true; window.removeEventListener("focus", refresh); };
  }, [kind, id, running, path]);
  return loaded ? <loaded.Cards list={loaded.list} place={props} /> : null;
}
