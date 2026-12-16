/** An agent's face while it asks: its own shape and color, one brow up, and the question badge (AgentFace.swift). */
const SPIKES: Readonly<Record<string, { points: number; inner: number }>> = {
  codex: { points: 6, inner: 21 }, claude: { points: 20, inner: 17 }, gemini: { points: 8, inner: 11 },
};

function outline(agent: string): string | null {
  const shape = SPIKES[agent];
  if (shape === undefined) return null;
  return Array.from({ length: shape.points }, (_, at) => {
    const angle = 2 * Math.PI * at / shape.points - Math.PI / 2;
    const radius = shape.points === 6 ? 21 : at % 2 === 0 ? 22 : shape.inner;
    return `${(23 + radius * Math.cos(angle)).toFixed(2)},${(23 + radius * Math.sin(angle)).toFixed(2)}`;
  }).join(" ");
}

export function AskingFace({ agent }: { agent: string | null }) {
  const key = agent?.toLowerCase() ?? "";
  const points = outline(key);
  return <svg className="so-asking-face" viewBox="0 0 50 50" data-agent={points === null ? undefined : key} aria-hidden="true">
    {points === null ? <rect className="so-face" x="4" y="4" width="38" height="38" rx="12" /> : <polygon className="so-face" points={points} />}
    <g className="so-face-look" fill="none" strokeWidth="2.3" strokeLinecap="round">
      <circle cx="18" cy="20.2" r="1.2" /><circle cx="28" cy="20.2" r="1.2" />
      <path d="M25 15.5Q28 12 31 14.5M15.5 16.5H20" /><circle cx="24.6" cy="28.1" r="1.6" />
    </g>
    <circle className="so-face-badge" cx="39" cy="39" r="9.5" />
    <path className="so-face-ask" d="M36.2 36.6a2.9 2.9 0 1 1 4.3 2.6c-1 .5-1.5 1-1.5 2M39 43.6v.1" fill="none" strokeWidth="2" strokeLinecap="round" />
  </svg>;
}
