import type { StatusState } from "../../design/kit.js";
import { RowStatusGlyph } from "./kit/index.js";

const GLYPH_STATE: Record<GlyphKind, StatusState> = {
  decide: "needs",
  review: "done",
  building: "working",
  unblock: "error",
  failed: "error",
  done: "done",
  idle: "idle",
};

export type GlyphKind = "decide" | "review" | "building" | "unblock" | "failed" | "done" | "idle";

export function StatusGlyph({ kind, className = "" }: { kind: GlyphKind; className?: string }) {
  const cls = `so-glyph so-glyph-${kind}${className ? ` ${className}` : ""}`;
  return <RowStatusGlyph tone="" state={GLYPH_STATE[kind]} small className={cls} />;
}
