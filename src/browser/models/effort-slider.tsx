import { useRef, useState, type PointerEvent } from "react";
import { effortWords } from "../direct-chat/helpers.js";

const clamp = (position: number) => Math.min(1, Math.max(0, position));

/** Positions are fractions of the distance between the first and last stop. */
export function positionForLevel(level: number, count: number): number {
  return count < 2 ? 0 : clamp(level / (count - 1));
}

export function levelAtPosition(position: number, count: number): number {
  return Math.round(clamp(position) * Math.max(0, count - 1));
}

type Drag = { pointer: number; start: number; width: number };

export function EffortSlider({ efforts, value, onChange }: {
  efforts: string[];
  value: string;
  onChange: (effort: string) => void;
}) {
  const rail = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLSpanElement>(null);
  const drag = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const count = efforts.length;
  if (count < 2) return null;

  const selected = Math.max(0, efforts.indexOf(value));
  const position = preview ?? positionForLevel(selected, count);
  const level = levelAtPosition(position, count);
  const words = effortWords(efforts[level]!);

  function begin(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || drag.current || !rail.current || !thumb.current) return;
    const { left, width } = rail.current.getBoundingClientRect();
    if (width <= 0) return;
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    // Preserve the grab offset on the thumb. Elsewhere the track jumps under the pointer.
    const knob = thumb.current.getBoundingClientRect();
    const grabbed = Math.abs(event.clientX - (knob.left + knob.width / 2)) <= knob.width / 2;
    const start = grabbed ? event.clientX - position * width : left;
    drag.current = { pointer: event.pointerId, start, width };
    setPreview(clamp((event.clientX - start) / width));
  }

  function end() {
    drag.current = null;
    setPreview(null);
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (current?.pointer !== event.pointerId) return;
    const next = clamp((event.clientX - current.start) / current.width);
    if (event.type === "pointerup") {
      end();
      onChange(efforts[levelAtPosition(next, count)]!);
    } else setPreview(next);
  }

  return (
    <div className="effort-slider">
      <div className="effort-word" aria-hidden="true">{words}</div>
      <div className="effort-control" role="slider" tabIndex={0} aria-label="Effort"
        aria-valuemin={0} aria-valuemax={count - 1} aria-valuenow={level} aria-valuetext={words}
        onPointerDown={begin} onPointerMove={move} onPointerUp={move}
        onLostPointerCapture={event => { if (drag.current?.pointer === event.pointerId) end(); }}
        onPointerCancel={event => { if (drag.current?.pointer === event.pointerId) end(); }}
        onKeyDown={event => {
          let next: number;
          switch (event.key) {
            case "ArrowLeft": case "ArrowDown": next = level - 1; break;
            case "ArrowRight": case "ArrowUp": next = level + 1; break;
            case "Home": next = 0; break;
            case "End": next = count - 1; break;
            default: return;
          }
          event.preventDefault();
          end();
          onChange(efforts[Math.min(count - 1, Math.max(0, next))]!);
        }}>
        <div ref={rail} className="effort-rail" style={{ marginInline: `${50 / count}%` }}>
          <span className="effort-fill" style={{ width: `${position * 100}%` }} />
          {efforts.map((effort, index) => (
            <span key={effort} className="effort-tick" style={{ left: `${positionForLevel(index, count) * 100}%` }} />
          ))}
          <span ref={thumb} className="effort-thumb" style={{ left: `${position * 100}%` }} />
        </div>
        <div className="effort-labels" aria-hidden="true">
          {efforts.map((effort, index) => (
            <span key={effort} className={level === index ? "current" : undefined}>{effortWords(effort)}</span>
          ))}
        </div>
      </div>
    </div>
  );
}
