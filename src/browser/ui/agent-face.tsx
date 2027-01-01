import type { LeadProfile } from "../../team-contract.js";
import { faceGeometry as art } from "./agent-face.generated.js";

type FaceStatus = keyof typeof art.expressions;
type Props = {
  shape?: LeadProfile["avatar_shape"] | undefined;
  color?: LeadProfile["avatar_color"] | undefined;
  accessory?: LeadProfile["avatar_accessory"] | undefined;
  status: FaceStatus;
  size?: number;
  badge?: boolean;
  label?: string;
  className?: string;
};

const marks = {
  asking: ["status-needs", "needs"], fine: ["status-done", "done"], working: ["status-working", "working"],
  stuck: ["status-error", "failed"], waiting: ["clock", "neutral"],
} as const;

export function AgentFace({ shape = "arch", color = "lead", accessory = "none", status, size = 46, badge = true, label, className }: Props) {
  const symbol = badge && size >= art.minBadgeSize && status !== "unknown" ? marks[status] : null;
  return <svg className={className} width={size} height={size} viewBox={art.viewBox.join(" ")} fill="none"
    strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}
    role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true} focusable="false"
    data-agent-face={shape} data-expression={status}>
    <path d={art.shapes[shape]} fill={art.colors[color]} />
    <path d={art.expressions[status]} stroke="var(--tr-status-on-fill)" strokeWidth={art.strokeWidth} />
    {size >= art.minAccessorySize && accessory !== "none" && <>
      <path d={art.accessories[accessory]} fill={art.outlined.some(key => key === accessory) ? "none" : art.detail}
        stroke={art.ink} strokeWidth={art.outlineWidth} />
      <path d={art.accessories[accessory]} stroke={art.detail} strokeWidth={art.detailWidth} />
    </>}
    {symbol && <g>
      <circle cx="37" cy="37" r="9" fill="var(--tr-surface-cell)" />
      <use href={"#ki-" + symbol[0]} x="28" y="28" width="18" height="18"
        color={status === "waiting" ? "var(--tr-text-secondary)" : "var(--tr-status-" + symbol[1] + ")"} stroke="currentColor" strokeWidth="2" />
    </g>}
  </svg>;
}

export function AskingFace({ agent }: { agent: string | null }) {
  const key = agent?.toLowerCase();
  const color = key === "codex" || key === "claude" || key === "gemini" ? key : "lead";
  const shape = { codex: "hex", claude: "starburst", gemini: "sparkle", lead: "arch" } as const;
  return <AgentFace className="so-asking-face" shape={shape[color]} color={color} status="asking" />;
}
