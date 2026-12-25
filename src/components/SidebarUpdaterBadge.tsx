import { useEffect, useState } from "react";
import { api } from "../api";
import { formatBytes } from "../media";
import { useAppUpdater } from "../useAppUpdater";
import { useBridgePlatform } from "../useBridgePlatform";
import { UpdateIcon } from "./navIcons";
import { UpdateNotesDialog } from "./UpdateNotesDialog";

export function SidebarUpdaterBadge({ onOpenSettings, compact = false, workInProgress }: {
  onOpenSettings: () => void;
  compact?: boolean;
  workInProgress: boolean;
}) {
  const { status, pending } = useAppUpdater();
  const bridge = useBridgePlatform();
  const [dismissedVersion, setDismissedVersion] = useState("");
  const [showNotes, setShowNotes] = useState(false);
  const phase = status?.phase;
  const version = status?.version;
  const hidden =
    phase === "available" && version != null && version !== "" && dismissedVersion === version;

  useEffect(() => {
    void api.settings().then((settings) => setDismissedVersion(settings.uiUpdateDismissedVersion));
  }, []);

  if (!status || (!bridge && (status.phase === "unavailable" || hidden))) return null;

  const total = status.total;
  const percent =
    total && status.phase === "downloading"
      ? Math.min(100, Math.floor((status.downloaded / total) * 100))
      : null;
  const faint = phase === "checking" || (phase === "idle" && status.error);

  let label = "";
  if (phase === "checking") label = "更新を確認中…";
  else if (phase === "idle" && status.error) label = "更新を確認できませんでした";
  else if (phase === "available" && version && !hidden) label = `v${version} に更新できます`;
  else if (phase === "downloading")
    label = `ダウンロード中 ${formatBytes(status.downloaded)}${total ? ` / ${formatBytes(total)}` : ""}`;
  else if (phase === "ready" && version) label = `v${version} 更新準備完了`;
  else if (phase === "installing" && version) label = "更新を適用中…";
  else if (bridge && phase !== "installing") label = "LibManor への移行";
  else return null;

  async function dismiss() {
    if (!version) return;
    const next = await api.updateSettings({ uiUpdateDismissedVersion: version });
    setDismissedVersion(next.uiUpdateDismissedVersion);
  }

  const hasNotesDialog = !!version && !hidden &&
    (phase === "available" || phase === "downloading" || phase === "ready" || phase === "installing");
  const action = hasNotesDialog ? "変更点を表示します" : "設定の「アプリの更新」を開きます";
  const trigger = {
    onClick: hasNotesDialog ? () => setShowNotes(true) : onOpenSettings,
    disabled: pending && phase !== "downloading",
    "aria-haspopup": hasNotesDialog ? ("dialog" as const) : undefined,
  };

  const badge = compact ? (
    <button
      type="button"
      className={`rail-icon-button${faint ? " faint" : " attention"}`}
      {...trigger}
      aria-label={`${label}。${action}`}
      title={`${label}。${action}`}
    >
      <UpdateIcon />
    </button>
  ) : (
    <div className={`sidebar-updater${faint ? " faint" : ""}`}>
      <div className="sidebar-updater-row">
        <button
          type="button"
          className="sidebar-updater-main"
          {...trigger}
          title={action}
        >
          {label}
        </button>
        {phase === "available" && !hidden && (
          <button
            type="button"
            className="sidebar-updater-dismiss"
            onClick={() => void dismiss()}
            aria-label="このバージョンは通知しない"
            title="このバージョンは通知しない"
          >
            ×
          </button>
        )}
      </div>
      {phase === "downloading" && (
        <progress className="sidebar-updater-progress" aria-label="更新のダウンロード" max={100} value={percent ?? undefined} />
      )}
    </div>
  );

  return (
    <>
      {badge}
      {showNotes && hasNotesDialog && (
        <UpdateNotesDialog
          onClose={() => setShowNotes(false)}
          workInProgress={workInProgress}
        />
      )}
    </>
  );
}
