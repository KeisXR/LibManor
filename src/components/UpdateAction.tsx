import { useRef } from "react";
import { appUpdater, inSettingsOrder } from "../api";
import { confirmAction } from "../confirm";
import { formatBytes } from "../media";
import { useAppUpdater } from "../useAppUpdater";

export function UpdateAction({ workInProgress, disabled = false }: {
  workInProgress: boolean;
  disabled?: boolean;
}) {
  const { status, pending, run, beforeInstallRef } = useAppUpdater();
  const blocked = useRef(false);
  blocked.current = workInProgress || disabled;
  if (status?.phase !== "available" && status?.phase !== "ready") return null;

  const ready = status.phase === "ready";
  return (
    <button
      type="button"
      className="button primary"
      disabled={pending || workInProgress || disabled}
      onClick={() => void run(async () => {
        if (!ready) return appUpdater.download();
        const confirmed = await confirmAction(
          `v${status.version} に更新して再起動します。作業を終えてから実行してください。ライブラリと設定は引き継がれます。`,
        );
        if (!confirmed) return status;
        await beforeInstallRef.current?.();
        // 設定画面を離れた直後の保存も待ち、確認中に始まった作業を再確認する。
        return inSettingsOrder(async () => {
          if (blocked.current) throw new Error("実行中の作業が終わってから更新してください。");
          return appUpdater.install();
        });
      })}
    >
      {ready ? "再起動して更新" : "更新をダウンロード"}
    </button>
  );
}

export function UpdateProgress() {
  const { status } = useAppUpdater();
  if (status?.phase !== "downloading") return null;
  const { downloaded, total } = status;
  const percent = total ? Math.min(100, Math.floor(downloaded / total * 100)) : undefined;
  return (
    <>
      <p role="status">ダウンロード中 {formatBytes(downloaded)}{total ? ` / ${formatBytes(total)}` : ""}</p>
      <progress aria-label="更新のダウンロード" max={100} value={percent} />
    </>
  );
}

export function UpdateFeedback({ workInProgress }: { workInProgress: boolean }) {
  const { status, error } = useAppUpdater();
  return (
    <>
      {workInProgress && (status?.phase === "available" || status?.phase === "ready") && (
        <p className="meta">実行中の作業が終わると更新できます。</p>
      )}
      {(error || status?.error) && (
        <p className="error-text" role="alert">{error || status?.error}</p>
      )}
    </>
  );
}
