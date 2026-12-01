/**
 * Interactive Before / After visual comparison for Review & Result cards.
 * Default view: Side-by-Side (stacks cleanly on narrow screens), with a 1-click
 * Side-by-Side / Wipe pill toggle (CSS clip-path slider) and a click-to-open
 * zoomable lightbox that preserves zoom while flipping Before <-> After via
 * Left / Right arrow keys.
 *
 * Uses only Toolroll's customizable CSS tokens (zero hardcoded blues, zero warning hues).
 */
import { useEffect, useState } from "react";
import { cn } from "./utils.js";

export type BeforeAfterImage = {
  src: string;
  href?: string;
  alt?: string;
  caption?: string;
  commentPayload?: string;
};

type CompareMode = "side-by-side" | "wipe";
type LightboxSide = "before" | "after";

const ZOOM_STEPS = [1, 1.5, 2, 3] as const;

export function BeforeAfterProof({
  label,
  before,
  after,
  className,
}: {
  label?: string;
  before: BeforeAfterImage;
  after: BeforeAfterImage;
  className?: string;
}) {
  const [mode, setMode] = useState<CompareMode>("side-by-side");
  const [wipe, setWipe] = useState(50);
  const [lightbox, setLightbox] = useState<LightboxSide | null>(null);
  const [zoomIndex, setZoomIndex] = useState(0);

  useEffect(() => {
    if (lightbox === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setLightbox(null);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        setLightbox("before");
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        setLightbox("after");
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        setZoomIndex(current => Math.min(ZOOM_STEPS.length - 1, current + 1));
      } else if (event.key === "-") {
        event.preventDefault();
        setZoomIndex(current => Math.max(0, current - 1));
      } else if (event.key === "0") {
        event.preventDefault();
        setZoomIndex(0);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightbox]);

  const title = label && label.trim() !== "" ? label.trim() : "Before and after";
  const beforeAlt = before.alt ?? before.caption ?? `${title} — before`;
  const afterAlt = after.alt ?? after.caption ?? `${title} — after`;
  const zoom = ZOOM_STEPS[zoomIndex] ?? 1;
  const activeImage = lightbox === "before" ? before : after;
  const activeAlt = lightbox === "before" ? beforeAlt : afterAlt;

  const openLightbox = (side: LightboxSide) => {
    setZoomIndex(0);
    setLightbox(side);
  };

  return (
    <section
      className={cn("so-ba", className)}
      data-before-after=""
      data-ba-mode={mode}
      aria-label={title}
    >
      <header className="so-ba-head">
        <span className="so-ba-title">{title}</span>
        <div className="so-ba-controls">
          <div className="so-ba-toggle" role="group" aria-label="Comparison view">
            <button
              type="button"
              className="so-ba-pill"
              data-ba-view="side-by-side"
              aria-pressed={mode === "side-by-side"}
              onClick={() => setMode("side-by-side")}
            >
              Side-by-Side
            </button>
            <button
              type="button"
              className="so-ba-pill"
              data-ba-view="wipe"
              aria-pressed={mode === "wipe"}
              onClick={() => setMode("wipe")}
            >
              Wipe
            </button>
          </div>
          <button
            type="button"
            className="so-ba-expand"
            data-ba-expand=""
            onClick={() => openLightbox("after")}
          >
            Zoom
          </button>
        </div>
      </header>

      {mode === "side-by-side" ? (
        <div className="so-ba-grid" data-ba-side-by-side="">
          <figure className="so-ba-pane" data-ba-side="before">
            <button
              type="button"
              className="so-ba-frame"
              onClick={() => openLightbox("before")}
              aria-label={`Open ${beforeAlt} in zoom view`}
            >
              <span className="so-ba-tag">Before</span>
              <img src={before.src} alt={beforeAlt} loading="lazy" />
            </button>
            {(before.caption || before.commentPayload) && (
              <figcaption className="so-ba-cap">
                {before.caption && <span>{before.caption}</span>}
                {before.commentPayload && (
                  <button
                    type="button"
                    className="quiet"
                    data-comment-image={before.commentPayload}
                    data-image-caption={before.caption ?? beforeAlt}
                  >
                    Comment
                  </button>
                )}
              </figcaption>
            )}
          </figure>
          <figure className="so-ba-pane" data-ba-side="after">
            <button
              type="button"
              className="so-ba-frame"
              onClick={() => openLightbox("after")}
              aria-label={`Open ${afterAlt} in zoom view`}
            >
              <span className="so-ba-tag so-ba-tag--after">After</span>
              <img src={after.src} alt={afterAlt} loading="lazy" />
            </button>
            {(after.caption || after.commentPayload) && (
              <figcaption className="so-ba-cap">
                {after.caption && <span>{after.caption}</span>}
                {after.commentPayload && (
                  <button
                    type="button"
                    className="quiet"
                    data-comment-image={after.commentPayload}
                    data-image-caption={after.caption ?? afterAlt}
                  >
                    Comment
                  </button>
                )}
              </figcaption>
            )}
          </figure>
        </div>
      ) : (
        <div className="so-ba-wipe" data-ba-wipe="">
          <div className="so-ba-wipe-stage">
            <img className="so-ba-wipe-after" src={after.src} alt={afterAlt} />
            <div
              className="so-ba-wipe-before"
              data-ba-wipe-clip=""
              style={{ clipPath: `inset(0 ${100 - wipe}% 0 0)` }}
            >
              <img src={before.src} alt={beforeAlt} />
            </div>
            <span className="so-ba-tag so-ba-wipe-label-before">Before</span>
            <span className="so-ba-tag so-ba-tag--after so-ba-wipe-label-after">After</span>
            <div
              className="so-ba-wipe-divider"
              aria-hidden="true"
              style={{ left: `${wipe}%` }}
            >
              <span className="so-ba-wipe-handle">↔</span>
            </div>
            <input
              type="range"
              min={0}
              max={100}
              value={wipe}
              aria-label="Before and after wipe position"
              className="so-ba-wipe-range"
              data-ba-wipe-slider=""
              onChange={event => setWipe(Number(event.currentTarget.value))}
            />
          </div>
          <p className="so-ba-wipe-hint">
            Drag to compare ·{" "}
            <button type="button" className="so-ba-inline-link" onClick={() => openLightbox("after")}>
              Open zoom view
            </button>
          </p>
        </div>
      )}

      {lightbox !== null && (
        <div
          className="so-ba-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={`${title} zoom comparison`}
          data-ba-lightbox={lightbox}
          onClick={event => {
            if (event.target === event.currentTarget) setLightbox(null);
          }}
        >
          <div className="so-ba-lightbox-panel">
            <header className="so-ba-lightbox-bar">
              <div className="so-ba-toggle" role="group" aria-label="Switch image">
                <button
                  type="button"
                  className="so-ba-pill"
                  data-ba-lightbox-side="before"
                  aria-pressed={lightbox === "before"}
                  onClick={() => setLightbox("before")}
                >
                  Before
                </button>
                <button
                  type="button"
                  className="so-ba-pill"
                  data-ba-lightbox-side="after"
                  aria-pressed={lightbox === "after"}
                  onClick={() => setLightbox("after")}
                >
                  After
                </button>
              </div>
              <span className="so-ba-lightbox-hint" aria-hidden="true">← / → to flip</span>
              <div className="so-ba-zoom-controls" role="group" aria-label="Zoom">
                <button
                  type="button"
                  className="so-ba-icon-btn"
                  aria-label="Zoom out"
                  disabled={zoomIndex === 0}
                  onClick={() => setZoomIndex(current => Math.max(0, current - 1))}
                >
                  −
                </button>
                <span className="so-ba-zoom-readout" data-ba-zoom-level="">{Math.round(zoom * 100)}%</span>
                <button
                  type="button"
                  className="so-ba-icon-btn"
                  aria-label="Zoom in"
                  disabled={zoomIndex === ZOOM_STEPS.length - 1}
                  onClick={() => setZoomIndex(current => Math.min(ZOOM_STEPS.length - 1, current + 1))}
                >
                  +
                </button>
              </div>
              <a
                className="so-ba-open-link"
                href={activeImage.href ?? activeImage.src}
                target="_blank"
                rel="noreferrer"
              >
                Open file
              </a>
              <button
                type="button"
                className="so-ba-close"
                data-ba-lightbox-close=""
                aria-label="Close"
                onClick={() => setLightbox(null)}
              >
                Close
              </button>
            </header>
            <div className="so-ba-lightbox-canvas">
              <img
                src={activeImage.src}
                alt={activeAlt}
                style={{ transform: `scale(${zoom})` }}
              />
            </div>
            {activeImage.caption && (
              <p className="so-ba-lightbox-caption">{activeImage.caption}</p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
