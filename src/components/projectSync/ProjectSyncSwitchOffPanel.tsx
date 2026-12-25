import { SWITCH_OFF_NOTE, switchOffText, type ProjectSyncSwitchOff } from "../../projectSyncProjects";
import { progressTrackProps, type ProjectSyncProgressEvent } from "../../projectSyncProgress";
import { ProgressTrack } from "../../ui";
import { ProjectSyncDialog } from "./ProjectSyncDialog";

/**
 * オフにしようとして、このPCに未送信の変更があったときの問い（同期エンジンの画面の「同期をオフにする」）。
 * 「やめる」はオンのまま。競合で止まっている間は送れないので「送信してから止める」は押せない。
 */
export function ProjectSyncSwitchOffPanel({
  result,
  name,
  busyText,
  disabled = false,
  liveProgress = null,
  onPush,
  onKeep,
  onCancel,
}: {
  result: ProjectSyncSwitchOff;
  name: string;
  busyText: string;
  /** ほかの操作が動いている間は押せない。 */
  disabled?: boolean;
  liveProgress?: ProjectSyncProgressEvent | null;
  onPush: () => void;
  onKeep: () => void;
  onCancel: () => void;
}) {
  const busy = Boolean(busyText) || disabled;
  const lines = [switchOffText(result)];
  if (result.conflict) lines.push("競合で一時停止中のため、送信はできません。バックアップ用ブランチと競合の情報は残ります。");
  const failed = result.state === "failed";
  return (
    <ProjectSyncDialog
      id="project-sync-switch-off"
      titleId="project-sync-switch-off-title"
      title={`同期をオフにする：${name}`}
      size="compact"
      busy={Boolean(busyText)}
      canClose={!busy}
      onClose={onCancel}
      footer={(
        <div className="project-sync-dialog-foot-stack">
          <div className="project-sync-dialog-progress">
            <p className="note-strong" role="status" aria-live="polite">{busyText}</p>
            {busyText && <ProgressTrack {...progressTrackProps(liveProgress, busyText)} />}
            {busyText && liveProgress?.detail && (
              <p className="meta project-sync-progress-detail">{liveProgress.detail}</p>
            )}
          </div>
          <div className="row-actions">
            <button className="button primary" type="button" id="project-sync-switch-off-push" disabled={busy || result.conflict} onClick={onPush}>
              送信してから止める <span className="label-detail">推奨</span>
            </button>
            <button className="button secondary" type="button" id="project-sync-switch-off-keep" disabled={busy} onClick={onKeep}>
              未送信のまま止める
            </button>
            <button className="button secondary" type="button" id="project-sync-switch-off-cancel" disabled={busy} onClick={onCancel}>
              やめる
            </button>
          </div>
        </div>
      )}
    >
      <div id="project-sync-switch-off-text">
        {lines.filter(Boolean).map((line) => (
          <p key={line} className={failed ? "note-strong error-text" : "note-strong"}>{line}</p>
        ))}
      </div>
      <p className="meta">{SWITCH_OFF_NOTE}</p>
    </ProjectSyncDialog>
  );
}
