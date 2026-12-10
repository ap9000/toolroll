import type { BrowserRoadmapItemView, BrowserRoadmapView } from "../../browser-workspace.js";
import { KEmpty, KPageHeader } from "../ui/kit/index.js";

export function RoadmapView({ view }: { view: BrowserRoadmapView; csrf: string }) {
  return (
    <div className="w-full" data-roadmap-board={view.board.board.id} data-roadmap-layout={view.layout}>
      <KPageHeader title={view.board.board.name} />
      {view.board.totalCount === 0 ? (
        <KEmpty title="No items yet" text="Create an item to plan work across your projects." />
      ) : null}
    </div>
  );
}

export function RoadmapItemView({ view }: { view: BrowserRoadmapItemView; csrf: string }) {
  return (
    <div className="w-full" data-roadmap-item={view.detail.item.id}>
      <KPageHeader title={`${view.detail.item.id} · ${view.detail.item.title}`} />
    </div>
  );
}
