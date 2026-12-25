import {
  ATTENTION_STATES,
  CRASH_TEXT,
  NO_LAUNCH,
  blockedLockDetail,
  isLockLostStatus,
  liveStatusLock,
  localTimesInText,
  pausedText,
  peerLockDetail,
  stateLabel,
  type ProjectSyncLiveStatus,
  type ProjectSyncRow,
} from "../../projectSyncProjects";
import { progressTrackProps, type ProjectSyncProgressEvent } from "../../projectSyncProgress";
import { ProgressTrack } from "../../ui";

/** 「同期してから Unity を開く」が相手のロックで止まったときに見たロック（`LaunchOutcome` の欄）。 */
export interface BlockedPeerLock {
  lock_owner: string;
  lock_heartbeat_at: string | null;
  lock_stale: boolean;
  lock_oid: string | null;
}

export interface ProjectSyncRowActions {
  onSwitch: (row: ProjectSyncRow, on: boolean) => void;
  onOnboard: (row: ProjectSyncRow, inPlace: boolean) => void;
  onAbandon: (row: ProjectSyncRow) => void;
  onRelocate: (row: ProjectSyncRow) => void;
  onRemove: (row: ProjectSyncRow) => void;
  onOpenFolder: (row: ProjectSyncRow) => void;
  onLaunch: (row: ProjectSyncRow) => void;
  onWaitLaunch: (row: ProjectSyncRow) => void;
  onCancelWaitLaunch: (row: ProjectSyncRow) => void;
  onTakeoverLock: (row: ProjectSyncRow, observedOid: string, owner: string, heartbeatAt: string | null) => void;
  onAcknowledgeLockLost: (row: ProjectSyncRow) => void;
  onConflict: (row: ProjectSyncRow) => void;
  onRecover: (row: ProjectSyncRow) => void;
  onHistory: (row: ProjectSyncRow) => void;
  onNameRepair: (row: ProjectSyncRow) => void;
}

/**
 * 一覧の 1 行。スイッチ・取り込み・移動・外す・フォルダを開く・同期してから Unity を開く・
 * 起動待ち・ロック引き継ぎ・ロック喪失の再開・競合を解決する・復帰の操作を選ぶ・名前の重複を直す・履歴（過去の状態に戻す）。
 * 何をできるかはエンジンの行（`switch_enabled` / `can_disable` / `onboard` / `can_relocate` / `can_remove`）に従う。
 */
export function ProjectSyncRowItem({
  row,
  status,
  blockedLock,
  index,
  busy,
  busyText,
  liveProgress = null,
  bgProgress = null,
  focused,
  actions,
}: {
  row: ProjectSyncRow;
  status: ProjectSyncLiveStatus | undefined;
  blockedLock?: BlockedPeerLock;
  index: number;
  /** ほかの操作が動いている間は、どの行の操作も押せない。 */
  busy: boolean;
  /** この行で動いている操作の説明。 */
  busyText: string | null;
  liveProgress?: ProjectSyncProgressEvent | null;
  bgProgress?: ProjectSyncProgressEvent | null;
  focused: boolean;
  actions: ProjectSyncRowActions;
}) {
  const state = status?.state ?? "";
  const isWaitingLaunch = state === "waiting-launch" || Boolean(status?.waiting_launch);
  const isLockLost = isLockLostStatus(status);
  const badgeState = isWaitingLaunch ? "waiting-launch" : isLockLost ? "lock-lost" : state;
  const attention = ATTENTION_STATES.has(badgeState);
  const listLabel = row.list_label === "一時停止（フォルダなし）" ? stateLabel("paused-missing") : row.list_label;
  const showSwitch = row.switch_enabled || row.can_disable || row.enabled;
  const switchLocked = busy || (row.enabled ? !row.can_disable : !row.switch_enabled);
  const paused = pausedText(badgeState);
  const canLaunch = Boolean(status) && !NO_LAUNCH.has(badgeState);
  // いまのロック（状態が読み直しているとき）を先に使い、無ければ起動が止まったときに見たロックを使う。
  const liveLock = liveStatusLock(status);
  const peerLock = isLockLost ? null : (liveLock ?? blockedLock ?? null);
  const peerLockOwner = peerLock?.lock_owner ?? null;
  const peerLockHeartbeat = peerLock?.lock_heartbeat_at ?? null;
  const peerLockStale = Boolean(peerLock?.lock_stale);
  const peerLockOid = peerLock?.lock_oid ?? null;
  const lockDetail = peerLock ? (liveLock ? peerLockDetail(peerLock) : blockedLockDetail(peerLock)) : null;
  const titleId = `project-sync-row-${index}-name`;

  return (
    <li
      className={[
        "project-sync-row",
        focused ? "is-focused" : "",
        busyText ? "is-busy" : "",
      ].filter(Boolean).join(" ")}
      id={`project-sync-row-${index}`}
      data-path={row.path}
      aria-labelledby={titleId}
      aria-current={focused ? "true" : undefined}
      tabIndex={focused ? -1 : undefined}
    >
      <div className="project-sync-row-head">
        <div className="project-sync-row-title">
          <strong id={titleId}>{row.name}</strong>
          {listLabel && (!status || listLabel !== stateLabel(badgeState)) && <span className="badge">{listLabel}</span>}
          {status && (
            <span className={attention ? "badge attention project-sync-state" : "badge project-sync-state"} data-state={badgeState}>
              {stateLabel(badgeState)}
            </span>
          )}
        </div>
        {showSwitch && (
          <label className="switch-label">
            <input
              className="project-sync-switch"
              type="checkbox"
              role="switch"
              aria-label={`${row.name} の同期`}
              checked={row.enabled}
              disabled={switchLocked}
              onChange={(event) => actions.onSwitch(row, event.target.checked)}
            />
          </label>
        )}
      </div>
      <p className="meta project-sync-path">
        {row.source_label && <span>{row.source_label}　</span>}
        <span>{row.path}</span>
      </p>
      {row.switch_reason && <p className="meta">{row.switch_reason}</p>}
      {status?.message && <p className="note-strong project-sync-status-text">{localTimesInText(status.message)}</p>}
      {lockDetail && <p className="meta project-sync-lock-detail">{lockDetail}</p>}
      {status?.unity_process_check === "unavailable" && <p className="meta">プロセス確認は使えません（lockfile で判定中）</p>}
      {paused && <p className="note-strong project-sync-paused-text">{paused}</p>}
      {state === "unity-crash-suspected" && <p className="note-strong">{CRASH_TEXT}</p>}
      {!row.enabled && row.unpushed > 0 && (
        <p className="meta">この PC に未送信の変更が {row.unpushed} 件残っています（オフにしたときの記録）。</p>
      )}
      {busyText && (
        <div className="project-sync-row-busy" role="status" aria-live="polite">
          <p className="note-strong">{busyText}</p>
          <ProgressTrack {...progressTrackProps(liveProgress, busyText)} />
          {liveProgress?.detail && (
            <p className="meta project-sync-progress-detail">{liveProgress.detail}</p>
          )}
        </div>
      )}
      {!busyText && bgProgress && (
        <div className="project-sync-row-bg-progress" role="status" aria-live="polite">
          <ProgressTrack {...progressTrackProps(bgProgress, bgProgress.label)} />
          <p className="meta project-sync-progress-detail">{bgProgress.detail || bgProgress.label}</p>
        </div>
      )}
      <div className="row-actions">
        {row.onboard === "onboard" && (
          <button className="button primary" type="button" data-action="onboard" disabled={busy} onClick={() => actions.onOnboard(row, false)}>
            取り込む…
          </button>
        )}
        {row.onboard === "copy" && row.in_place && (
          <button className="button primary" type="button" data-action="in-place" disabled={busy} onClick={() => actions.onOnboard(row, true)}>
            この場所で同期を始める…
          </button>
        )}
        {row.onboard === "copy" && (
          <button className={row.in_place ? "button secondary" : "button primary"} type="button" data-action="copy" disabled={busy} onClick={() => actions.onOnboard(row, false)}>
            コピーを作って取り込む…
          </button>
        )}
        {row.onboard === "retry" && (
          <>
            <button className="button primary" type="button" data-action="retry" disabled={busy} onClick={() => actions.onOnboard(row, false)}>
              続きから取り込む…
            </button>
            <button className="button secondary" type="button" data-action="abandon" disabled={busy} onClick={() => actions.onAbandon(row)}>
              取り込みをやめる
            </button>
          </>
        )}
        {state === "paused-conflict" && (
          <button className="button primary" type="button" data-action="conflict" disabled={busy} onClick={() => actions.onConflict(row)}>
            競合を解決する…
          </button>
        )}
        {state === "paused-open-unsynced" && (
          <button className="button primary" type="button" data-action="recover" disabled={busy} onClick={() => actions.onRecover(row)}>
            復帰の操作を選ぶ…
          </button>
        )}
        {status?.repair === "names" && (
          <button className="button primary" type="button" data-action="name-repair" disabled={busy} onClick={() => actions.onNameRepair(row)}>
            名前の重複を直す…
          </button>
        )}
        {isLockLost && (
          <button className="button primary" type="button" data-action="acknowledge-lock-lost" disabled={busy} onClick={() => actions.onAcknowledgeLockLost(row)}>
            確認して同期を再開…
          </button>
        )}
        {isWaitingLaunch && (
          <button className="button secondary" type="button" data-action="cancel-wait-launch" disabled={busy} onClick={() => actions.onCancelWaitLaunch(row)}>
            起動待ちをやめる
          </button>
        )}
        {/* この行の操作が動いている間は出さない（押しても始まらないボタンを見せない）。 */}
        {!isWaitingLaunch && !isLockLost && !busyText && peerLockOwner && (canLaunch || state === "locked") && (
          <>
            <button className="button primary" type="button" data-action="wait-launch" disabled={busy} onClick={() => actions.onWaitLaunch(row)}>
              相手の終了を待って自動で開く
            </button>
            {peerLockStale && peerLockOid && (
              <button
                className="button secondary"
                type="button"
                data-action="takeover-lock"
                disabled={busy}
                onClick={() => actions.onTakeoverLock(row, peerLockOid, peerLockOwner, peerLockHeartbeat)}
              >
                ロックを引き継ぐ…
              </button>
            )}
          </>
        )}
        {canLaunch && (
          <button className="button secondary" type="button" data-action="launch" disabled={busy} onClick={() => actions.onLaunch(row)}>
            同期してから Unity を開く
          </button>
        )}
        {status && row.folder_exists && (
          <button className="button secondary" type="button" data-action="history" disabled={busy} onClick={() => actions.onHistory(row)}>
            履歴・過去に戻す…
          </button>
        )}
        {row.folder_exists && (
          <button className="button secondary" type="button" data-action="open" disabled={busy} onClick={() => actions.onOpenFolder(row)}>
            フォルダを開く
          </button>
        )}
        {row.can_relocate && (
          <button className="button secondary" type="button" data-action="relocate" disabled={busy} onClick={() => actions.onRelocate(row)}>
            新しい場所を指定…
          </button>
        )}
        {row.can_remove && (
          <button className="button secondary" type="button" data-action="remove" disabled={busy} onClick={() => actions.onRemove(row)}>
            設定から外す
          </button>
        )}
      </div>
    </li>
  );
}
