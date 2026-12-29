import { useEffect } from "react";
import type { ComponentType } from "react";
import type { RightPanelKind } from "../rightPanel";
import type { RightPanelValue } from "./RightPanel";
import { FilesTab } from "./FilesTab";
import { PreviewPane, useLargePreview } from "./PreviewPane";
import { SetsTab } from "./AssetSetPanel";

/** `floating`: the panel floats over the page as a movable window (narrow window) instead of a column. */
export type RightPanelRenderer = ComponentType<{ panel: RightPanelValue; floating: boolean }>;

function PreviewTab({ panel }: { panel: RightPanelValue }) {
  const item = panel.preview?.item ?? null;
  const preview = useLargePreview(item, item != null);
  useEffect(() => {
    if (!item) return;
    document.getElementById("right-panel-body")?.scrollTo({ top: 0 });
  }, [item]);
  return (
    <PreviewPane
      item={item}
      largePath={preview.largePath}
      phase={preview.phase}
      onOpenFiles={panel.openFilesAt}
      details={panel.preview?.details}
      emptyText={
        panel.preview
          ? "商品を選ぶと、ここに画像を表示します。"
          : "アバター詳細・アセット・ワールド・検索・プロジェクト詳細で商品を選ぶと、ここに画像を表示します。"
      }
    />
  );
}

/**
 * One renderer per tab kind. Kinds without a renderer stay hidden (`available: false` in
 * `src/rightPanel.ts`).
 */
export const RIGHT_PANEL_RENDERERS: Partial<Record<RightPanelKind, RightPanelRenderer>> = {
  preview: PreviewTab,
  files: FilesTab,
  sets: SetsTab,
};
