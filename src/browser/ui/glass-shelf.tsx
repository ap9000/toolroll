import type { ReactNode } from "react";

/** Keep every preview in normal reading order, including on narrow screens. */
export function GlassShelf({ children }: { children: ReactNode }) {
  return <div className="k-glass-shelf">{children}</div>;
}

export function GlassPreview({ title, children }: { title?: ReactNode; children: ReactNode }) {
  return <section className="k-glass-preview">
    {title && <h3>{title}</h3>}
    {children}
  </section>;
}
