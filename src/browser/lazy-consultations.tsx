import { useEffect, useState } from "react";
import { KButton } from "./ui/kit/index.js";

type Cards = typeof import("./consultation-cards.js").ConsultationCards;

/** Only chats that actually have requests need the review form. */
export function ConsultationCards(props: Parameters<Cards>[0]) {
  const [Loaded, setLoaded] = useState<Cards | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (failed) return;
    let active = true;
    void import("./consultation-cards.js").then(module => {
      if (active) setLoaded(() => module.ConsultationCards);
    }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [failed]);
  if (failed) return <KButton variant="ghost" label="Retry loading requests" onClick={() => setFailed(false)} />;
  return Loaded ? <Loaded {...props} /> : <p role="status">Loading requests…</p>;
}
