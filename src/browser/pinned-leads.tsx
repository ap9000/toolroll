import { pinHref, useLeadPins } from "./lead-pins.js";
import { AgentFace } from "./ui/agent-face.js";
import type { BrowserWorkspace } from "../browser-workspace.js";
import { KButton } from "./ui/kit/index.js";

export default function PinnedLeads({ workspace }: { workspace: BrowserWorkspace }) {
  const { pins, error, reload } = useLeadPins(workspace.csrf);
  if (error) return <KButton variant="ghost" label="Retry loading pinned Leads" onClick={() => void reload()} />;
  if (!pins?.length) return null;
  const active = workspace.team?.selected?.leadId ?? new URL(workspace.path, "http://local").searchParams.get("lead");
  return <section aria-label="Pinned Leads" className="so-rail-projects" style={{ overflowY: "auto", maxHeight: "36vh", minHeight: 68 }}>
    <p className="so-rail-h">Pinned Leads</p>
    {pins.map(row => <a className="so-nav so-nav-sub" key={row.leadId} href={pinHref(row)}
      aria-current={active === row.leadId ? "page" : undefined} title={[row.name, row.domain_summary].filter(Boolean).join(" · ")}>
      <AgentFace shape={row.avatar_shape} color={row.avatar_color} accessory={row.avatar_accessory}
        size={26} status={row.status === "paused" ? "waiting" : "unknown"} />
      <span className="so-nav-l">{row.name}</span>{row.status === "paused" && <span className="so-nav-n">Paused</span>}
    </a>)}
  </section>;
}
