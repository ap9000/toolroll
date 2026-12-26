import { lazy, Suspense, useState } from "react";
import { KDisclose } from "./ui/kit/index.js";

type Target = { task: string; run: number };

const Evidence = lazy<(target: Target) => React.ReactNode>(() => import("./result-evidence.js")
  .catch(() => ({ default: () => <p role="status">Couldn’t load this result. Reload the page.</p> })));

export function ResultProof({ task, run }: Target) {
  const [open, setOpen] = useState(false);
  return <div data-result-proof={run} className="min-w-0 [overflow-wrap:anywhere]">
    <KDisclose summary="Checks and screenshots" onToggle={setOpen}>
      {open && <Suspense fallback={<p role="status">Loading…</p>}><Evidence key={run} task={task} run={run} /></Suspense>}
    </KDisclose>
  </div>;
}
