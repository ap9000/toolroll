import { VOCABULARY } from "../../design/vocabulary.js";
import { KIcon } from "./kit/index.js";

const { status } = VOCABULARY;
const marks = {
  decide: status.needsYou, review: status.ready, building: status.building,
  unblock: status.failed, failed: status.failed, done: status.complete, idle: status.waiting,
};
export type GlyphKind = keyof typeof marks;

export function StatusGlyph({ kind, className = "" }: { kind: GlyphKind; className?: string }) {
  return <KIcon small mark={marks[kind]} className={className} />;
}
